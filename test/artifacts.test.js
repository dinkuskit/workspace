import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { resolve } from "node:path";
import { simulator } from "./artifacts-host.js";

test("workerd saves through local Artifacts and reopens the same branch after restart", async t => {
  mkdirSync("runs", { recursive: true });
  const path = mkdtempSync(resolve("runs/artifacts-"));
  const [a, b, c] = ["a", "b", "c"].map(revision => ({
    v: 1, storeId: "shop", owner: "canvas", kind: "design", id: "home", revision,
  }));
  const project = { id: "spring", resources: [a, b, c] };
  const other = { id: "winter", resources: [a] };
  const owner = {
    storeId: "shop", projectId: project.id,
    storage: { getVersioned: () => ({ value: { projects: [project, other] } }) },
    authorize: () => true, resolve: () => true,
    inspect: ref => ({ template: "1".repeat(40), digest: ref.revision.repeat(64) }),
  };
  const start = await simulator(path);
  let first;
  try {
    await start.create();
    const initial = start.bind(owner);
    assert.equal(await initial.head(), null);
    first = await initial.save(a, null);
    assert.deepEqual(await initial.save(a, null), first);
    assert.deepEqual(await initial.open(), first);
  } finally {
    await start.close();
  }
  const resumed = await simulator(path);
  t.after(resumed.close);
  const port = resumed.bind(owner);
  assert.deepEqual(await port.open(), first);
  const second = await port.save(b, first.commit);
  assert.equal(second.previous, first.commit);
  assert.deepEqual(await port.open(first.commit), first);
  await assert.rejects(port.save(c, first.commit), /History changed/);
  const winter = resumed.bind({ ...owner, projectId: other.id });
  assert.equal(await winter.head(), null);
  await winter.save(a, null);
  await assert.rejects(winter.open(first.commit));
  await assert.rejects(resumed.bind({ ...owner, authorize: () => false }).open(), /Access denied/);
  await assert.rejects(resumed.bind({ ...owner, inspect: () => null }).open(), /Version unavailable/);

  let edits = 0;
  const revoked = resumed.bind({ ...owner, authorize: action => action !== "edit" || ++edits === 1 });
  await assert.rejects(revoked.save(c, second.commit), /Access denied/);
  assert.deepEqual(await port.open(), second);
  const changed = resumed.bind({ ...owner, inspect: () => ({ template: second.template, digest: "f".repeat(64) }) });
  await assert.rejects(changed.open(), /Version unavailable/);

  // Both writers have independently staged their commits before either pushes.
  const gate = Promise.withResolvers();
  let ready = 0;
  function writer() {
    let edits = 0;
    return resumed.bind({ ...owner, authorize: async action => {
      if (action === "edit" && ++edits === 2) {
        if (++ready === 2) gate.resolve();
        const timer = setTimeout(() => gate.reject(new Error("Second writer did not arrive")), 30000);
        try { await gate.promise; } finally { clearTimeout(timer); }
      }
      return true;
    } });
  }
  const race = await Promise.allSettled([writer().save(a, second.commit), writer().save(c, second.commit)]);
  assert.equal(ready, 2);
  assert.equal(race.filter(r => r.status === "fulfilled").length, 1);
  assert.match(race.find(r => r.status === "rejected").reason.message, /History changed/);
  const winner = race.find(r => r.status === "fulfilled").value;
  assert.deepEqual(await port.open(), winner);
  assert.deepEqual(await port.open(first.commit), first);
  project.resources = [];
  await assert.rejects(port.open(), /Resource unavailable/);
});
