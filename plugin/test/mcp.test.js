import assert from "node:assert/strict";
import test from "node:test";
import descriptor from "../dist/index.mjs";
import plugin from "../dist/plugin.mjs";
import { reviewer } from "./approval.js";

const editor = { role: 40, id: "editor" };
const admin = { role: 50, id: "admin" };
const denied = { ok: false, error: "Not authorized" };
const ref = (id, revision = "pin") => ({ v: 1, storeId: "site", owner: "canvas", kind: "design", id, revision });
const project = { projectId: "issue" };
const fixture = resources => ({
  projects: [{ id: project.projectId, name: "Sensitive name", resources }],
  archived: [{ id: "archived", name: "Sensitive archive", resources }],
  receipts: [{ key: "sensitive-key", digest: "sensitive", projectId: "archived" }],
});

// Count actual sandbox calls at the built backend boundary. Snapshot isolation
// also catches writes that accidentally succeed by mutating a read result.
function host(initial) {
  const rows = new Map();
  if (initial) rows.set("site", initial);
  let version = initial ? 1 : 0;
  const revision = () => version ? `v${version}` : null;
  const calls = [];
  const storage = {
    async get(key) { calls.push(`get:${key}`); return structuredClone(rows.get(key) ?? null); },
    async getVersioned(key) {
      calls.push(`read:${key}`);
      return rows.has(key) ? { revision: revision(), value: structuredClone(rows.get(key)) } : null;
    },
    async compareAndSet(key, expected, value) {
      calls.push(`write:${key}`);
      if ((rows.has(key) ? revision() : null) !== expected) return { applied: false };
      if (key === "site") version++;
      rows.set(key, structuredClone(value));
      return { applied: true, revision: revision() };
    },
  };
  const content = {
    async get(type, id) {
      calls.push(`entry:${id}`);
      if (id === "denied") throw new Error("Sensitive owner error");
      if (id === "missing") return null;
      return { type, id, locale: "en", status: id === "offline" ? "draft" : "published",
        liveRevisionId: id === "offline" ? null : "live", draftRevisionId: "sensitive-draft",
        data: { title: "Sensitive title" }, authorId: "sensitive-author" };
    },
    async getRevision(collection, entryId, id) {
      calls.push(`revision:${id}`);
      if (entryId === "pruned" || (entryId === "unknown" && id === "live")) return null;
      return { id, collection, entryId: entryId === "mismatch" ? "other" : entryId, data: { title: "Sensitive version" } };
    },
  };
  const ctx = { plugin: descriptor, storage: { projects: storage }, content };
  async function call(name, input, user = editor) {
    const tool = descriptor.mcp.tools.find(t => t.name === `workspace_${name}`);
    const route = plugin.routes[tool.route];
    assert.equal(route.permission, tool.permission);
    const start = calls.length;
    const result = await route.handler({ user, input }, ctx);
    assert.ok(calls.length - start <= 30, "sandbox subrequest limit exceeded");
    return result;
  }
  return { rows, calls, storage, call, ctx };
}

test("each built route checks the host actor and role before validation or bridge access", async () => {
  const { call, calls } = host();
  for (const { name, destructive } of descriptor.mcp.tools) {
    const users = [null, { role: 50 }, { id: "user", role: 30 }, { id: "user", role: "50" }];
    if (destructive) users.push(editor);
    for (const user of users) assert.deepEqual(await call(name.slice(10), { user: admin }, user), denied);
  }
  assert.deepEqual(calls, []);
});

test("READ projects and links use an exact allowlist; unsupported and restricted records are opaque", async () => {
  const { call, calls, rows } = host(fixture([
    ref("entry"), ref("same", "live"), ref("offline"), ref("missing"), ref("denied"), ref("pruned"),
    ref("mismatch"), ref("unknown"), ref("locale"), ref("draft", "sensitive-draft"),
    { ...ref("foreign"), storeId: "other" }, { ...ref("invalid"), extra: true },
    { ...ref("private"), owner: "pi", kind: "conversation" },
  ]));
  rows.set("collections", { map: { "entry:pin": "notes" } });
  rows.set("locales", { map: { "locale:pin": "fr" } });
  const before = structuredClone(rows);
  assert.deepEqual(await call("projects_list", {}), { ok: true, revision: "v1", projects: [project], nextOffset: null });
  assert.deepEqual((await call("projects_list", { name: "Sensitive name" }, admin)).projects, [project]);
  const page = await call("project_show", project);
  const missing = { state: "unavailable" };
  assert.deepEqual(page, { ok: true, ...project, revision: "v1", nextOffset: 8, resources: [
    { collection: "notes", entryId: "entry", pinnedRevision: "pin", publishedRevision: "live", state: "different" },
    { collection: "pages", entryId: "same", pinnedRevision: "live", publishedRevision: "live", state: "match" },
    { collection: "pages", entryId: "offline", pinnedRevision: "pin", state: "unpublished" },
    missing, missing, missing, missing, missing,
  ] });
  const next = await call("project_show", { ...project, offset: page.nextOffset });
  assert.deepEqual(next.resources, Array(5).fill(missing));
  assert.equal(next.nextOffset, null);
  assert.deepEqual(await call("project_show", { projectId: "archived" }), await call("project_show", { projectId: "absent" }));
  assert.doesNotMatch(calls.join(), /write:|foreign|private|invalid|sensitive/);
  assert.deepEqual(rows, before);
});

test("worst-case show paginates at 27 calls including both tag maps and both revision lookups", async () => {
  const { call, calls } = host(fixture(Array.from({ length: 100 }, (_, i) => ref(String(i)))));
  const result = await call("project_show", project);
  assert.equal(calls.length, 27);
  assert.equal(result.nextOffset, 8);
  assert.equal((await call("project_show", { ...project, offset: 8 })).resources[0].entryId, "8");
  assert.equal((await call("project_show", { ...project, offset: -1 })).ok, false);
});

test("SUGGEST requires an intentional audience and exact live revision; only the pending proposal is written", async () => {
  const { call, calls, rows } = host(fixture([]));
  const draft = { ...project, entryId: "entry", collection: "notes", revision: "live", finding: "review", audience: "site-editors" };
  for (const patch of [{ projectId: "archived" }, { entryId: "denied" }, { entryId: "mismatch" },
    { revision: "pin" }, { revision: "sensitive-draft" }, { audience: "public" }, { audience: undefined },
    { chat: "private" }, { finding: "private" }, { approved: true }, { storeId: "other" }]) {
    const result = await call("share_finding", { ...draft, ...patch });
    assert.equal(result.ok, false);
    assert.doesNotMatch(JSON.stringify(result), /private|sensitive/i);
  }
  assert.ok(!calls.some(c => c.startsWith("write:")));
  const result = await call("share_finding", draft);
  assert.match(result.audiencePreview, /all site editors and administrators/);
  const { proposalId } = result.proposal;
  assert.deepEqual(result.proposal, { ...draft, proposalId, projectRevision: "v1", status: "pending" });
  assert.deepEqual(rows, new Map([["site", fixture([])], [`proposal:${proposalId}`, result.proposal]]));
});

const request = { name: "Issue", idempotencyKey: "request", expectedRevision: null };

test("ADMIN authenticates before expiry guidance; rejects missing keys, altered bindings and invalid windows", async () => {
  const { call, rows, calls } = host();
  const { approve, config } = reviewer();
  const now = Date.now();
  const expired = approve(admin.id, request, now - 90_000, now - 1);
  const submit = (input, actor = admin) => call("project_create", input, actor);
  assert.deepEqual(await submit(expired), denied);
  rows.set("approval", config);
  assert.deepEqual(await submit(expired, editor), denied);
  assert.deepEqual(await submit(expired), { ok: false, error: "Approval expired; review and reapprove." });
  const signed = approve(admin.id, request);
  for (const invalid of [request, { ...expired, name: "Other" }, { ...signed, expectedRevision: "v2" },
    { ...signed, idempotencyKey: "different" }, { ...signed, approved: true }, reviewer().approve(admin.id, request),
    approve(admin.id, request, now + 60_000), approve(admin.id, request, now, now + 300_001)]) {
    assert.deepEqual(await submit(invalid), denied);
  }
  assert.deepEqual(await submit(signed, { ...admin, id: "another" }), denied);
  const { name, ...rest } = signed;
  assert.deepEqual(await call("project_archive", { ...rest, projectId: name }, admin), denied);
  rows.set("approval", { ...config, storeId: "another" });
  assert.deepEqual(await submit(signed), denied);
  assert.ok(calls.every(c => c === "get:approval"));
});

test("ADMIN CAS commits receipt with membership; concurrent retry, stale snapshot and conflicting key never duplicate", async () => {
  const { config, approve } = reviewer();
  const { rows, call, storage } = host();
  rows.set("approval", config);
  const signed = approve(admin.id, request);
  const submit = input => call("project_create", input, admin);
  const cas = storage.compareAndSet;
  storage.compareAndSet = async (...args) => {
    // Simulate the other identical request winning between read and CAS.
    await cas(...args);
    return cas(...args);
  };
  const created = await submit(signed);
  assert.equal(created.ok, true);
  const committed = structuredClone(rows);
  assert.deepEqual(await submit(signed), created);
  assert.match((await submit(approve(admin.id, { ...request, name: "Other" }))).error, /changed/);
  assert.match((await submit(approve(admin.id, { ...request, idempotencyKey: "stale" }))).error, /changed/);
  assert.deepEqual(rows, committed);
  assert.equal(rows.get("site").projects.length, 1);
  assert.equal(rows.get("site").receipts.length, 1);
  storage.compareAndSet = async () => ({ applied: false });
  const fresh = approve(admin.id, { ...request, expectedRevision: "v1", idempotencyKey: "fresh" });
  assert.match((await submit(fresh)).error, /changed/);
  assert.deepEqual(rows, committed);
});

test("a lost CAS reply and later reapproval recover the same receipt without reapplying", async t => {
  let now = 1_800_000_000_000;
  t.mock.method(Date, "now", () => now);
  const { config, approve } = reviewer();
  const { rows, calls, call, storage } = host();
  rows.set("approval", config);
  const cas = storage.compareAndSet;
  storage.compareAndSet = async (...args) => {
    await cas(...args);
    throw new Error("Sensitive bridge error");
  };
  const signed = approve(admin.id, request);
  const submit = input => call("project_create", input, admin);
  assert.match((await submit(signed)).error, /Retry the identical request/);
  const confirmed = { ok: true, projectId: rows.get("site").projects[0].id };
  assert.deepEqual(await submit(signed), confirmed);
  now += 120_000;
  assert.equal((await submit(signed)).error, "Approval expired; review and reapprove.");
  assert.deepEqual(await submit(approve(admin.id, request)), confirmed);
  assert.equal(calls.filter(c => c === "write:site").length, 1);
});

test("archive retains links and receipts across UI changes and restart", async () => {
  const initial = fixture([ref("entry")]);
  const { config, approve } = reviewer();
  const { rows, call, ctx } = host(initial);
  rows.set("approval", config);
  const signed = approve(admin.id, { ...project, expectedRevision: "v1", idempotencyKey: "archive" });
  const result = await call("project_archive", signed, admin);
  assert.deepEqual(result, { ok: true, ...project });
  assert.deepEqual((await call("projects_list", {})).projects, []);
  const ui = await plugin.routes.admin.handler({ input: { type: "form_submit", action_id: "create", values: { name: "Next" } } }, ctx);
  assert.equal(ui.toast.type, "success");
  const state = rows.get("site");
  assert.deepEqual(state.archived[1], initial.projects[0]);
  assert.equal(state.receipts.length, 2);
  const restart = host(structuredClone(state));
  restart.rows.set("approval", config);
  assert.deepEqual(await restart.call("project_archive", signed, admin), result);
  assert.deepEqual(restart.calls, ["get:approval", "read:site"]);
});
