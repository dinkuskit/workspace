import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../src/plugin.ts";

// EmDash can seed the same entry ID into separate collections. Start with a
// page link from the original plugin, before the collection index existed.
test("identical entry IDs stay separate and a missing collection leaves links removable", async () => {
  const page = { v: 1, storeId: "site", owner: "canvas", kind: "design", id: "home", revision: "old" };
  const rows = new Map([["site", { projects: [{ id: "issue", name: "Issue", resources: [page] }] }]]);
  const entries = new Map([["pages", "old"], ["notes", "new"]]);
  const current = collection => {
    if (!entries.has(collection)) throw new Error("Collection unavailable");
    return entries.get(collection);
  };
  const ctx = {
    storage: { projects: {
      async get(key) { return structuredClone(rows.get(key)); },
      async getVersioned(key) { return { value: await this.get(key), revision: "v1" }; },
      async compareAndSet(key, _, value) { rows.set(key, structuredClone(value)); return { applied: true }; },
    } },
    content: {
      async get(collection) { return { liveRevisionId: current(collection) }; },
      async getRevision(collection, id, revision) {
        return current(collection) === revision
          ? { data: { title: collection === "pages" ? "Cover" : "Note" }, createdAt: "2026-12-23T00:00:00Z" }
          : null;
      },
    },
    log: { warn() {} },
  };
  const panel = (collection, input) => plugin.routes["editor/panel"].handler({
    ui: { surface: "content-editor-panel", entry: { collection, id: "home" } }, input,
  }, ctx);
  const overview = input => plugin.routes.admin.handler({ input }, ctx);
  const action = action_id => ({ type: "block_action", action_id, value: { project: "issue", id: "home", revision: "new" } });
  const linked = await panel("notes", { type: "form_submit", action_id: "add", values: { project: "issue" } });
  assert.equal(linked.toast.type, "success");
  assert.deepEqual(rows.get("site").projects[0].resources, [page, { ...page, revision: "new" }]);
  assert.match(JSON.stringify(linked.blocks), /Note — linked/);
  assert.doesNotMatch(JSON.stringify(linked.blocks), /Cover — linked|no longer kept/);
  const pages = await panel("pages", action("inspect"));
  assert.match(JSON.stringify(pages.blocks), /Cover — linked/);
  assert.doesNotMatch(JSON.stringify(pages.blocks), /Note|no longer kept/);
  await panel("pages", action("remove"));
  assert.equal(rows.get("site").projects[0].resources.length, 2);

  const get = ctx.content.get;
  ctx.content.get = async () => { throw new Error("Current entry unavailable"); };
  const partial = await overview(action("inspect"));
  const fields = partial.blocks.find(block => block.type === "fields").fields;
  assert.equal(fields.find(field => field.label === "Linked published title").value, "Note");
  assert.equal(fields.find(field => field.label === "Editor draft").value, "Unavailable in EmDash");
  assert.doesNotMatch(JSON.stringify(partial.blocks), /Open current entry/);
  ctx.content.get = get;

  entries.delete("notes");
  const unavailable = await overview(action("inspect"));
  assert.match(JSON.stringify(unavailable.blocks), /Linked version unavailable/);
  assert.match(JSON.stringify(unavailable.blocks), /Cover — linked/);
  assert.doesNotMatch(JSON.stringify(unavailable.blocks), /Open current entry/);
  assert.equal((await overview(action("remove"))).toast.type, "success");
  assert.deepEqual(rows.get("site").projects[0].resources, [page]);
});
