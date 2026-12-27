import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { workspace } from "../src/index.js";
import { projectHistory } from "../src/history.js";

const design = revision => ({ v: 1, storeId: "shop", owner: "canvas", kind: "design", id: "home", revision });
const [a, b, c] = ["r1", "r2", "r3"].map(design);
const template = "1".repeat(40);

async function fixture() {
  mkdirSync("runs", { recursive: true });
  const root = mkdtempSync(resolve("runs/history-"));
  const directory = root + "/private.git";
  const git = (...args) => execFileSync("git", ["--git-dir", directory, ...args], { encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "--bare", directory]);
  writeFileSync(root + "/unrelated.txt", "unrelated private data");
  const rows = new Map();
  const storage = {
    async getVersioned(key) { return structuredClone(rows.get(key)); },
    async compareAndSet(key, before, value) {
      if ((rows.get(key)?.revision ?? null) !== before) return { applied: false };
      rows.set(key, { revision: crypto.randomUUID(), value: structuredClone(value) });
      return { applied: true };
    },
  };
  const renders = new Map([["r1", "private-first"], ["r2", "private-second"], ["r3", "private-third"]]);
  const inputs = {
    storeId: "shop", directory, storage, authorize: () => true,
    resolve: ref => renders.has(ref.revision),
    inspect(ref, _, pinned) {
      return { template: pinned ?? template, digest: createHash("sha256").update(renders.get(ref.revision)).digest("hex"),
        extra: "never commit this", content: renders.get(ref.revision) };
    },
  };
  const ws = workspace(inputs);
  const projectId = await ws.create("Private launch name");
  for (const ref of [a, b, c]) await ws.add(projectId, ref);
  const bind = overrides => projectHistory({ ...inputs, projectId, ...overrides });
  return { git, ws, bind, inputs, renders, projectId, root };
}

test("real private Git preserves versions and only stores references and digests", async () => {
  const { bind, git, inputs, renders } = await fixture();
  assert.equal(await bind().open(), null);
  // Fast Git commands accepting no input must tolerate closing stdin immediately.
  const empty = await Promise.all(Array.from({ length: 8 }, () => bind().head()));
  assert.deepEqual(empty, Array(8).fill(null));
  const first = await bind().save(a, null);
  assert.deepEqual(await bind().save(a, null), first);
  assert.deepEqual(await bind().save(a, first.commit), first);
  const newer = "2".repeat(40);
  const current = bind({ inspect: (ref, id, pin) => inputs.inspect(ref, id, pin ?? newer) });
  const last = await current.save(b, first.commit);
  assert.equal(last.template, newer);
  assert.equal(first.previous, null);
  assert.equal(last.previous, first.commit);
  assert.deepEqual(await bind().open(), last);
  assert.deepEqual(await current.open(last.previous), first);
  assert.equal(git("rev-list", "--count", "--all"), "2");
  assert.equal(git("rev-parse", last.commit + "^"), first.commit);
  for (const { commit, previous, ...record } of [first, last]) {
    assert.equal(previous, commit === first.commit ? null : first.commit);
    assert.equal(git("ls-tree", "--name-only", commit), "project.json");
    assert.deepEqual(JSON.parse(git("show", commit + ":project.json")), record);
    assert.deepEqual(Object.keys(record), ["v", "projectId", "design", "template", "digest"]);
    assert.equal(git("show", "-s", "--format=%an %ae %cn %ce", commit),
      "Workspace workspace@example.invalid Workspace workspace@example.invalid");
  }
  assert.doesNotMatch(git("log", "--all", "-p"), /private|unrelated|never commit/i);
  const wrongSource = bind({ inspect: (ref, id) => inputs.inspect(ref, id, template) });
  await assert.rejects(wrongSource.open(), /Version unavailable/);
  renders.set("r2", "different bytes");
  await assert.rejects(bind().open(), /Version unavailable/);
  assert.deepEqual(await bind().open(first.commit), first);
  await assert.rejects(bind({ inspect: () => null }).open(first.commit));
  assert.equal(await bind().head(), last.commit);
});

test("stale editors cannot replace the winner even when both finish checking the old head", async () => {
  const { bind } = await fixture();
  const first = await bind().save(a, null);
  let ready = 0;
  const gate = Promise.withResolvers();
  // Hold both writers immediately before update-ref.
  function writer() {
    let edits = 0;
    return bind({ authorize: async action => {
      if (action === "edit" && ++edits === 2) {
        if (++ready === 2) gate.resolve();
        await gate.promise;
      }
      return true;
    } });
  }
  const results = await Promise.allSettled([writer().save(b, first.commit), writer().save(c, first.commit)]);
  assert.equal(ready, 2);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.match(results.find(r => r.status === "rejected").reason.message, /History changed/);
  const winner = results.find(r => r.status === "fulfilled").value;
  await assert.rejects(bind().save(a, first.commit), /History changed/);
  assert.deepEqual(await bind().open(), winner);
  assert.deepEqual(await bind().open(first.commit), first);
});

test("membership, project, revision and owner checks still apply to Git history", async () => {
  const { bind, projectId, ws, inputs, root } = await fixture();
  const first = await bind().save(a, null);
  const otherId = await ws.create("Other");
  await ws.add(otherId, a);
  const other = bind({ projectId: otherId });
  await other.save(a, null);
  await assert.rejects(other.open(first.commit));
  await assert.rejects(bind({ storeId: "other" }).open(first.commit));
  await assert.rejects(bind({ authorize: () => false }).head());
  await assert.rejects(bind({ authorize: action => action !== "edit" }).save(b, first.commit));
  await assert.rejects(bind({ resolve: () => false }).open());
  await assert.rejects(bind({ directory: root }).save(b, first.commit));
  await assert.rejects(bind().save({ ...b, headline: "private" }, first.commit));
  await assert.rejects(bind().save({ ...b, storeId: "elsewhere" }, first.commit));
  await assert.rejects(bind().open("HEAD"));
  await assert.rejects(bind().save(b, undefined));
  await assert.rejects(bind({ inspect: () => ({ template, digest: "invalid" }) }).save(b, first.commit));

  let edit = true;
  const revoked = bind({
    authorize: action => action !== "edit" || edit,
    inspect(...args) { edit = false; return inputs.inspect(...args); },
  });
  await assert.rejects(revoked.save(b, first.commit), /Access denied/);
  assert.equal(await bind().head(), first.commit);
  await ws.remove(projectId, a);
  await assert.rejects(bind().open());
  await assert.rejects(bind().save(a, first.commit));
  await ws.add(projectId, a);
  assert.deepEqual(await bind().open(), first);
});

test("an interrupted or unlinked capture preserves the previous Git version", async () => {
  const { bind, ws, inputs, projectId, git } = await fixture();
  const first = await bind().save(a, null);
  const disconnect = bind({ inspect: async (ref, id, pin) => {
    if (pin) throw new Error("Image missing during readback");
    return inputs.inspect(ref, id, pin);
  } });
  await assert.rejects(disconnect.save(b, first.commit), /Image missing/);
  const removed = bind({ inspect: async (ref, id, pin) => {
    if (pin) await ws.remove(projectId, ref);
    return inputs.inspect(ref, id, pin);
  } });
  await assert.rejects(removed.save(b, first.commit), /Resource unavailable/);
  assert.deepEqual(await bind().open(), first);
  assert.equal(git("rev-list", "--count", "--all"), "1");
});
