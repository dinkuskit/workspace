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

test("cover comparison requires explicit selection when two media fields exist and never reads drafts", async () => {
  const rows = new Map();
  const coverV1 = { id: "m-cover-1", src: "/_emdash/api/media/file/cover-v1.png", filename: "cover-v1.png", alt: "Gallery V1" };
  const coverV2 = { id: "m-cover-2", src: "/_emdash/api/media/file/cover-v2.png", filename: "cover-v2.png", alt: "Gallery V2" };
  const posterV1 = { id: "m-poster-1", src: "/_emdash/api/media/file/poster-v1.png", filename: "poster-v1.png", alt: "Poster V1" };
  const revisions = new Map([
    ["rev-1", {
      id: "rev-1", collection: "exhibitions", entryId: "ex-1", createdAt: "2026-12-23T10:00:00Z",
      data: { title: "Spring Show (Pinned)", poster: posterV1, gallery_cover: coverV1, note: "" },
    }],
    ["rev-2", {
      id: "rev-2", collection: "exhibitions", entryId: "ex-1", createdAt: "2026-12-24T10:00:00Z",
      data: { title: "Spring Show (Live)", poster: posterV1, gallery_cover: coverV2 },
    }],
    ["rev-draft", {
      id: "rev-draft", collection: "exhibitions", entryId: "ex-1", createdAt: "2026-12-25T10:00:00Z",
      data: { title: "SECRET PRIVATE DRAFT", gallery_cover: { id: "m-secret", src: "/_emdash/api/media/file/secret.png" } },
    }],
  ]);
  const requestedRevisions = [];
  let current = {
    id: "ex-1",
    slug: "spring-feature",
    locale: "en",
    liveRevisionId: "rev-1",
    draftRevisionId: "rev-draft",
    data: { title: "SECRET CURRENT DATA" },
  };
  const ctx = {
    storage: { projects: {
      async get(key) { return structuredClone(rows.get(key) ?? null); },
      async getVersioned(key) { return rows.has(key) ? { value: await this.get(key), revision: "v1" } : null; },
      async compareAndSet(key, _, value) { rows.set(key, structuredClone(value)); return { applied: true }; },
    } },
    content: {
      async get() { return structuredClone(current); },
      async getRevision(collection, entryId, revisionId) {
        requestedRevisions.push({ collection, entryId, revisionId });
        if (revisionId === "rev-throw") throw new Error("Revision store error");
        return structuredClone(revisions.get(revisionId) ?? null);
      },
    },
    log: { warn() {} },
  };
  const panel = input => plugin.routes["editor/panel"].handler({
    ui: { surface: "content-editor-panel", entry: { collection: "exhibitions", id: "ex-1", locale: "en", version: 1 } },
    input,
  }, ctx);
  const overview = input => plugin.routes.admin.handler({ input }, ctx);

  // Pin rev-1 via creating a project in the editor panel.
  await panel({ type: "form_submit", action_id: "create", values: { name: "Spring issue" } });
  const project = rows.get("site").projects[0];
  assert.equal(project.resources.length, 1);
  assert.deepEqual(project.resources[0], {
    v: 1, storeId: "site", owner: "canvas", kind: "design", id: "ex-1", revision: "rev-1",
  });
  assert.equal(rows.get("locales").map["ex-1:rev-1"], "en");

  // Publish rev-2 while rev-draft stays private.
  current = { ...current, liveRevisionId: "rev-2" };

  // Inspect without selecting a cover field — neither gallery_cover nor poster is inferred!
  const initial = await overview({
    type: "block_action", action_id: "inspect",
    value: { project: project.id, id: "ex-1", revision: "rev-1" },
  });
  const initialJson = JSON.stringify(initial.blocks);
  assert.doesNotMatch(initialJson, /SECRET PRIVATE DRAFT|SECRET CURRENT DATA|secret\.png/);
  assert.ok(!requestedRevisions.some(call => call.revisionId === "rev-draft"));
  const initialFields = initial.blocks.find(b => b.type === "fields").fields;
  assert.equal(initialFields.find(f => f.label === "Site").value, "site");
  assert.equal(initialFields.find(f => f.label === "Collection").value, "exhibitions");
  assert.equal(initialFields.find(f => f.label === "Entry ID").value, "ex-1");
  assert.equal(initialFields.find(f => f.label === "Locale").value, "en");
  assert.equal(initialFields.find(f => f.label === "Linked revision").value, "rev-1");
  assert.equal(initialFields.find(f => f.label === "Current published revision").value, "rev-2");
  assert.equal(initialFields.find(f => f.label === "Linked published title").value, "Spring Show (Pinned)");
  assert.equal(initialFields.find(f => f.label === "Current published title").value, "Spring Show (Live)");
  assert.equal(initialFields.find(f => f.label === "Title status").value, "Changed");
  assert.equal(initialFields.find(f => f.label === "Editor draft").value, "Unpublished draft in editor");
  assert.equal(initialFields.find(f => f.label === "Cover comparison").value, "Select cover field (gallery_cover, poster)");
  assert.equal(initialFields.find(f => f.label === "Cover field"), undefined);
  assert.equal(initial.blocks.filter(b => b.type === "image").length, 0);
  const openEl = initial.blocks.flatMap(b => b.type === "actions" ? b.elements : []).find(e => e.type === "link");
  assert.deepEqual(openEl.target, { kind: "content", collection: "exhibitions", id: "ex-1", locale: "en" });

  // Editor selects gallery_cover -> Changed, both image previews, unverified media label.
  const coverView = await overview({
    type: "block_action", action_id: "inspect",
    value: { project: project.id, id: "ex-1", revision: "rev-1", coverField: "gallery_cover" },
  });
  const coverFields = coverView.blocks.find(b => b.type === "fields").fields;
  assert.equal(coverFields.find(f => f.label === "Cover field").value, "gallery_cover");
  assert.equal(coverFields.find(f => f.label === "Cover status").value, "Changed");
  assert.equal(coverFields.find(f => f.label === "Media availability").value, "Not verified (no media:read access)");
  assert.equal(coverView.blocks.filter(b => b.type === "image").length, 2);

  // Editor selects poster -> Unchanged, single shared preview.
  const posterView = await overview({
    type: "block_action", action_id: "inspect",
    value: { project: project.id, id: "ex-1", revision: "rev-1", coverField: "poster" },
  });
  const posterFields = posterView.blocks.find(b => b.type === "fields").fields;
  assert.equal(posterFields.find(f => f.label === "Cover field").value, "poster");
  assert.equal(posterFields.find(f => f.label === "Cover status").value, "Unchanged");
  assert.equal(posterView.blocks.filter(b => b.type === "image").length, 1);

  // Unknown/inaccessible current published revision is distinguished from missing field.
  current = { ...current, liveRevisionId: "rev-throw" };
  const unknownView = await overview({
    type: "block_action", action_id: "inspect",
    value: { project: project.id, id: "ex-1", revision: "rev-1", coverField: "gallery_cover" },
  });
  const unknownFields = unknownView.blocks.find(b => b.type === "fields").fields;
  assert.equal(unknownFields.find(f => f.label === "Cover status").value, "Unknown (current published revision unavailable)");
  assert.equal(unknownFields.find(f => f.label === "Current published gallery_cover").value, "Unavailable revision");

  // Locale mismatch fails closed: no open link, no substitution.
  current = { ...current, locale: "fr", liveRevisionId: "rev-2" };
  const mismatch = await overview({
    type: "block_action", action_id: "inspect",
    value: { project: project.id, id: "ex-1", revision: "rev-1" },
  });
  const mismatchFields = mismatch.blocks.find(b => b.type === "fields").fields;
  assert.match(mismatchFields.find(f => f.label === "Locale").value, /mismatch/);
  assert.doesNotMatch(JSON.stringify(mismatch.blocks), /Open current entry|Spring Show \(Live\)/);

  // Mismatched revision payload returned by host fails closed.
  current = { ...current, locale: "en", liveRevisionId: "rev-2" };
  revisions.set("rev-1", { ...revisions.get("rev-1"), entryId: "other-entry" });
  const badRev = await overview({
    type: "block_action", action_id: "inspect",
    value: { project: project.id, id: "ex-1", revision: "rev-1" },
  });
  assert.match(JSON.stringify(badRev.blocks), /Linked version unavailable/);
  assert.doesNotMatch(JSON.stringify(badRev.blocks), /Spring Show/);
  assert.ok(!requestedRevisions.some(call => call.revisionId === "rev-draft"));

  // EmDash strips `src` from local media objects saved in revisions; preview uses
  // the authorized /_emdash/api/media/asset/<id>/<filename> endpoint.
  revisions.set("rev-1", {
    id: "rev-1", collection: "exhibitions", entryId: "ex-1", createdAt: "2026-12-23T10:00:00Z",
    data: {
      title: "Spring Show (Pinned)",
      gallery_cover: { id: "m1", filename: "cover-v1.png", mimeType: "image/png" },
      poster: { id: "m2", filename: "poster.pdf", mimeType: "application/pdf" },
    },
  });
  revisions.set("rev-2", {
    id: "rev-2", collection: "exhibitions", entryId: "ex-1", createdAt: "2026-12-24T10:00:00Z",
    data: {
      title: "Spring Show (Live)",
      gallery_cover: { id: "m3", filename: "cover-v2.png", mimeType: "image/png" },
      poster: { id: "m2", filename: "poster.pdf", mimeType: "application/pdf" },
    },
  });
  const localImg = await overview({
    type: "block_action", action_id: "inspect",
    value: { project: project.id, id: "ex-1", revision: "rev-1", coverField: "gallery_cover" },
  });
  assert.deepEqual(localImg.blocks.filter(b => b.type === "image").map(b => b.url), [
    "/_emdash/api/media/asset/m1/cover-v1.png",
    "/_emdash/api/media/asset/m3/cover-v2.png",
  ]);
  const nonImg = await overview({
    type: "block_action", action_id: "inspect",
    value: { project: project.id, id: "ex-1", revision: "rev-1", coverField: "poster" },
  });
  assert.equal(nonImg.blocks.filter(b => b.type === "image").length, 0);
});
