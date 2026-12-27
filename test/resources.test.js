import test from "node:test";
import assert from "node:assert/strict";
import { workspace, resource } from "../src/index.js";

const storeId = "shop";
const design = { v: 1, storeId, owner: "canvas", kind: "design", id: "home", revision: "r1" };
const coupon = { v: 1, storeId, owner: "coupons", kind: "coupon", id: "summer" };

function fixture() {
  const rows = new Map();
  const storage = {
    async getVersioned(key) { return structuredClone(rows.get(key)); },
    async compareAndSet(key, rev, value) {
      if ((rows.get(key)?.revision ?? null) !== rev) return { applied: false };
      rows.set(key, { revision: crypto.randomUUID(), value: structuredClone(value) });
      return { applied: true };
    },
  };
  const records = new Map([["home", "draft"], ["summer", "10%"]]);
  const bind = (overrides = {}) => workspace({
    storeId, storage, authorize: () => true, resolve: ref => records.has(ref.id), ...overrides,
  });
  return { bind, records };
}

test("one store, optional projects, no cascading deletes or revision aliasing", async () => {
  const { bind, records } = fixture();
  const w = bind();
  assert.deepEqual(await w.list(), []);
  const a = await w.create("Summer");
  const b = await w.create("Launch");
  for (const ref of [design, coupon, design]) await w.add(a, ref);
  await w.add(b, design);
  await w.add(a, { ...design, revision: "r2" });
  await w.remove(a, design);
  await w.remove(a, coupon);
  await w.remove(a, coupon);
  assert.deepEqual((await bind().list())[0].resources, [{ ...design, revision: "r2" }]);
  assert.deepEqual(await w.open(b, design), design);
  await assert.rejects(w.open(a, design), /unavailable/);
  assert.deepEqual([...records.values()], ["draft", "10%"]);
  assert.deepEqual(await bind({ storeId: "other" }).list(), []);
});

test("optional Pi Resources carry identity only and recheck project and owner access", async () => {
  const { bind } = fixture();
  let visible = true;
  const project = await bind().create("Launch");
  const w = bind({ resolve: (ref, id) => visible && id === project && ref.owner === "pi" });
  for (const kind of ["conversation", "proposal"]) {
    const ref = { v: 1, storeId, owner: "pi", kind, id: "one" };
    await w.add(project, ref);
    assert.deepEqual(await w.open(project, ref), ref);
    await assert.rejects(w.add(project, { ...ref, history: [] }), /Invalid/);
    visible = false;
    await assert.rejects(w.open(project, ref), /unavailable/);
    assert.deepEqual((await w.list())[0].resources, []);
    visible = true;
  }
  assert.equal((await w.list())[0].resources.length, 2);
  const denied = bind({ authorize: action => action === "list" });
  assert.deepEqual(await denied.list(), []);
  await assert.rejects(denied.remove(project, design), /denied/);
  await assert.rejects(denied.open(project, design), /denied/);
});

test("reject cross-store links, confused owners, unknown versions and payloads", () => {
  for (const patch of [{ v: 2 }, { storeId: "other" }, { owner: "pi" }, { kind: "other" },
    { id: "../x" }, { revision: "" }, { revision: undefined }, { headline: "copy" }, { approved: true }]) {
    assert.throws(() => resource(storeId, { ...design, ...patch }), /Invalid/);
  }
});

test("concurrent project creation cannot silently replace a project", async () => {
  const w = fixture().bind();
  const results = await Promise.allSettled([w.create("First"), w.create("Second")]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.match(results.find(r => r.status === "rejected").reason.message, /changed/);
  assert.equal((await w.list()).length, 1);
});

test("attachSaved retries a lost acknowledgement without duplicating or advancing the saved revision", async () => {
  const { bind, records } = fixture();
  const reviewId = crypto.randomUUID();
  const port = bind({ resolveSaved: async id => id === reviewId ? design : null });
  const projectId = await port.create("Home");
  await port.attachSaved(projectId, reviewId);
  records.set("home", "newer draft");
  const ref = await port.attachSaved(projectId, reviewId);
  assert.deepEqual(ref, design);
  assert.deepEqual((await port.list())[0].resources, [design]);
  assert.deepEqual(await port.open(projectId, design), design);
  await assert.rejects(port.open(projectId, { ...design, revision: "r2" }));
});

test("attachSaved rejects unavailable or invalid saved designs without linking", async () => {
  const { bind } = fixture();
  const { revision, ...unversioned } = design;
  const saved = new Map([
    [crypto.randomUUID(), null],
    [crypto.randomUUID(), { ...design, storeId: "other" }],
    [crypto.randomUUID(), { ...coupon, revision: "r1" }],
    [crypto.randomUUID(), unversioned],
  ]);
  const port = bind({ resolveSaved: async id => saved.get(id) });
  const projectId = await port.create("Home");
  for (const reviewId of saved.keys()) {
    await assert.rejects(port.attachSaved(projectId, reviewId));
    assert.deepEqual((await port.list())[0].resources, []);
  }
});

test("attachSaved checks current edit access and owner visibility on first attach and retry", async () => {
  const { bind } = fixture();
  const reviewId = crypto.randomUUID();
  const projectId = await bind().create("Home");
  let editable = true;
  let visible = true;
  const port = bind({
    resolveSaved: async id => id === reviewId ? design : null,
    authorize: async (action, id) => action !== "edit" || (id === projectId && editable),
    resolve: async (ref, id) => id === projectId && ref.revision === design.revision && visible,
  });
  for (const expected of [[], [design]]) {
    editable = false;
    await assert.rejects(port.attachSaved(projectId, reviewId));
    editable = true;
    visible = false;
    await assert.rejects(port.attachSaved(projectId, reviewId));
    visible = true;
    assert.deepEqual((await bind().list())[0].resources, expected);
    assert.deepEqual(await port.attachSaved(projectId, reviewId), design);
  }
  assert.deepEqual((await port.list())[0].resources, [design]);
});

test("a receipt lookup cannot outlive project edit access or return a payload", async () => {
  const { bind } = fixture();
  const id = await bind().create("Home");
  const reviewId = crypto.randomUUID();
  let editable = true;
  let lookups = 0;
  const port = bind({
    authorize: action => action !== "edit" || editable,
    resolveSaved: () => {
      lookups++;
      editable = false;
      return design;
    },
  });
  for (const invalid of ["", "../path", null, design]) {
    await assert.rejects(port.attachSaved(id, invalid), /Invalid identifier/);
  }
  assert.equal(lookups, 0);
  await assert.rejects(port.attachSaved(id, reviewId), /Access denied/);
  await assert.rejects(port.attachSaved(id, reviewId), /Access denied/);
  assert.equal(lookups, 1);
  await assert.rejects(bind().attachSaved(id, reviewId), /unavailable/);
  await assert.rejects(bind({ resolveSaved: () => ({ ...design, title: "copy" }) })
    .attachSaved(id, reviewId), /unavailable/);
  assert.deepEqual((await bind().list())[0].resources, []);
});
