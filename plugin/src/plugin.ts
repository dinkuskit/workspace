import type { Block, BlockResponse } from "@emdash-cms/blocks/server";
import type { PluginContext, SandboxedPlugin, SandboxedRouteContext } from "emdash/plugin";
import { z } from "zod";
import { workspace } from "../../src/index.js";

interface Design {
  v: 1;
  storeId: string;
  owner: "canvas";
  kind: "design";
  id: string;
  revision: string;
}

interface Project {
  id: string;
  name: string;
  resources: Design[];
}

type CollectionMap = Record<string, string>;
type Version = Pick<Design, "id" | "revision">;
type EditorEntry = { id: string; collection: string };
type CurrentEntry = Awaited<ReturnType<NonNullable<PluginContext["content"]>["get"]>>;

const DEFAULT_COLLECTION = "pages";
const COLLECTION_SLUG = /^[a-zA-Z0-9_-]{1,64}$/;
// A plugin's storage already belongs to one EmDash site.
const STORE = "site";
// Separate key outside the v1 Resource record so existing projects keep their
// exact six-field Design shape and missing keys safely default to "pages".
const COLLECTIONS_KEY = "collections";
const MAX_INSPECT_FIELDS = 20;
const MAX_FIELD_CHARS = 240;

const design = (id: string, revision: string): Design =>
  ({ v: 1, storeId: STORE, owner: "canvas", kind: "design", id, revision });

const isCollectionSlug = (value: unknown): value is string =>
  typeof value === "string" && COLLECTION_SLUG.test(value);

// Entry IDs are local to a collection. Each published revision has its own
// EmDash ID and neither part of the Resource identity can contain a colon.
const versionKey = (ref: Version) => `${ref.id}:${ref.revision}`;
const collectionOf = (map: CollectionMap, ref: Version) => map[versionKey(ref)] ?? DEFAULT_COLLECTION;
const matchesEntry = (map: CollectionMap, ref: Version, entry: EditorEntry) =>
  ref.id === entry.id && collectionOf(map, ref) === entry.collection;

const nounOf = (collection: string) => collection === DEFAULT_COLLECTION ? "page" : "entry";
const openLink = (collection: string, id: string) => ({
  type: "link" as const, label: `Open current ${nounOf(collection)}`,
  target: { kind: "content" as const, collection, id },
});

async function collectionMap(ctx: PluginContext): Promise<CollectionMap> {
  const row = await ctx.storage.projects!.get(COLLECTIONS_KEY) as { map?: CollectionMap } | null;
  const out: CollectionMap = {};
  if (row?.map && typeof row.map === "object") {
    for (const [id, slug] of Object.entries(row.map)) {
      if (isCollectionSlug(slug)) out[id] = slug;
    }
  }
  return out;
}

async function recordCollection(ctx: PluginContext, ref: Version, collection: string): Promise<CollectionMap> {
  const key = versionKey(ref);
  if (!isCollectionSlug(collection)) throw new Error("Invalid collection");
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = await ctx.storage.projects!.getVersioned(COLLECTIONS_KEY) as
      { revision?: string | null; value?: { map?: CollectionMap } } | null;
    const current: CollectionMap = {};
    if (row?.value?.map && typeof row.value.map === "object") {
      for (const [id, slug] of Object.entries(row.value.map)) {
        if (isCollectionSlug(slug)) current[id] = slug;
      }
    }
    const existing = current[key];
    if (existing === collection) return current;
    if (existing && existing !== collection) {
      throw new Error("Version already belongs to another collection");
    }
    if (collection === DEFAULT_COLLECTION && !existing) return current;
    const next = { ...current, [key]: collection };
    const result = await ctx.storage.projects!.compareAndSet(COLLECTIONS_KEY, row?.revision ?? null, { map: next });
    if (result.applied) return next;
  }
  throw new Error("Collections changed. Try again.");
}

// A removed collection can reject both calls. Leave its links removable
// without treating a failed lookup as evidence that a revision was pruned.
const currentEntry = (ctx: PluginContext, collection: string, id: string) =>
  ctx.content!.get(collection, id).catch(() => undefined);
const revisionOf = (ctx: PluginContext, collection: string, ref: Version) =>
  ctx.content!.getRevision!(collection, ref.id, ref.revision).catch(() => undefined);

function projects(ctx: PluginContext, map: CollectionMap) {
  return workspace({
    storeId: STORE,
    storage: ctx.storage.projects!,
    // EmDash checked this person's content:edit_any permission before the route
    // ran. Every editor shares the site's projects.
    authorize: async () => true,
    resolve: async (ref: Design) =>
      ref.kind === "design" && Boolean(await revisionOf(ctx, collectionOf(map, ref), ref)),
    resolveSaved: undefined,
  });
}

/** Includes links whose revision EmDash no longer keeps, so they can still be removed. */
async function allProjects(ctx: PluginContext): Promise<Project[]> {
  const row = await ctx.storage.projects!.get(STORE) as { projects: Project[] } | null;
  return row?.projects ?? [];
}

const context = (text: string): Block => ({ type: "context", text });

const linkValue = z.object({ project: z.string(), id: z.string(), revision: z.string() });
type LinkRef = z.infer<typeof linkValue>;

function removeButton(project: string, ref: Design) {
  return {
    type: "button" as const, action_id: "remove", label: "Remove from project",
    value: { project, id: ref.id, revision: ref.revision },
  };
}

function inspectButton(project: string, ref: Design) {
  return {
    type: "button" as const, action_id: "inspect", label: "Inspect linked version",
    value: { project, id: ref.id, revision: ref.revision },
  };
}

function clip(value: string): string {
  return value.length > MAX_FIELD_CHARS ? `${value.slice(0, MAX_FIELD_CHARS - 1)}…` : value;
}

function fieldState(data: Record<string, unknown> | undefined, key: string): string {
  if (!data || !Object.hasOwn(data, key) || data[key] === undefined) return "Missing field";
  const value = data[key];
  if (value === null) return "Blank (empty)";
  if (typeof value === "string") return value.trim() ? clip(value.trim()) : "Blank (empty)";
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return clip(JSON.stringify(value));
}

function titleForList(data: Record<string, unknown> | undefined): string {
  if (!data || !Object.hasOwn(data, "title") || data.title === undefined) return "Missing title";
  if (typeof data.title === "string") return data.title.trim() ? data.title.trim() : "Blank title";
  return "Untitled entry";
}

function formatUtc(iso: string): string {
  return `${iso.slice(0, 16).replace("T", " ")} UTC`;
}

async function describe(
  ctx: PluginContext,
  collection: string,
  ref: Design,
  current: CurrentEntry | undefined,
): Promise<string> {
  const noun = nounOf(collection);
  const revision = await revisionOf(ctx, collection, ref);
  if (revision === undefined) return `Linked version unavailable (${collection}). Try again or remove the link.`;
  if (!revision) {
    return `This version is no longer kept by EmDash (${collection}). Removing this link leaves the ${noun} unchanged.`;
  }
  const linkedTitle = titleForList(revision.data);
  const prefix = `${linkedTitle} — linked published version from ${formatUtc(revision.createdAt)} (${collection}).`;
  if (!current) return `${prefix} The current ${noun} is unavailable in EmDash.`;
  const hasDraft = Boolean(current.draftRevisionId);
  if (current.liveRevisionId === ref.revision) {
    return hasDraft
      ? `${prefix} Still live; the editor has unpublished changes not in this link.`
      : `${prefix} Matches the live ${noun} in EmDash.`;
  }
  if (!current.liveRevisionId) {
    return `${prefix} Currently unpublished in EmDash; this link stays on the earlier version.`;
  }
  const liveRevision = await revisionOf(ctx, collection, { id: ref.id, revision: current.liveRevisionId });
  const liveTitle = liveRevision ? titleForList(liveRevision.data) : undefined;
  const draftNote = hasDraft ? " (with unpublished changes in the editor)" : "";
  if (liveTitle && liveTitle !== linkedTitle) {
    return `${prefix} Live ${noun} is now "${liveTitle}"${draftNote}; this link stays on the earlier version.`;
  }
  return `${prefix} A newer published version is now live${draftNote}; this link stays on the earlier version.`;
}

async function inspectBlocks(
  ctx: PluginContext,
  all: Project[],
  map: CollectionMap,
  target: LinkRef,
): Promise<Block[]> {
  const project = all.find(candidate => candidate.id === target.project);
  const ref = project?.resources.find(candidate => candidate.id === target.id && candidate.revision === target.revision);
  const closeButton = { type: "button" as const, action_id: "close_inspect", label: "Close version view" };
  if (!project || !ref) {
    return [
      { type: "header", text: "Linked version unavailable" },
      context("This link is no longer in the selected project. No newer version or draft was substituted."),
      { type: "actions", elements: [closeButton] },
    ];
  }
  const collection = collectionOf(map, ref);
  const noun = nounOf(collection);
  const [revision, current] = await Promise.all([
    revisionOf(ctx, collection, ref),
    currentEntry(ctx, collection, ref.id),
  ]);
  if (!revision) {
    return [
      { type: "header", text: "Linked version unavailable" },
      context(
        revision === undefined
          ? `Could not load this version from ${collection}. No newer version or draft was substituted.`
          : `Revision ${ref.revision} (${collection}, entry ${ref.id}) is no longer kept by EmDash. No newer version or draft was substituted.`
      ),
      { type: "actions", elements: [closeButton] },
    ];
  }
  const linkedTitle = fieldState(revision.data, "title");
  let liveTitle: string;
  if (!current) {
    liveTitle = `Unavailable in EmDash`;
  } else if (!current.liveRevisionId) {
    liveTitle = "Currently unpublished";
  } else if (current.liveRevisionId === ref.revision) {
    liveTitle = `${linkedTitle} (matches linked version)`;
  } else {
    const liveRevision = await revisionOf(ctx, collection, { id: ref.id, revision: current.liveRevisionId });
    liveTitle = liveRevision ? fieldState(liveRevision.data, "title") : "Unavailable revision";
  }
  const draftState = !current ? "Unavailable in EmDash"
    : current.draftRevisionId ? "Unpublished draft in editor" : "No unpublished draft";
  const fields: Array<{ label: string; value: string }> = [
    { label: "Project", value: project.name },
    { label: "Collection", value: collection },
    { label: "Entry ID", value: ref.id },
    { label: "Linked revision", value: ref.revision },
    { label: "Linked published title", value: linkedTitle },
    { label: "Current published title", value: liveTitle },
    { label: "Editor draft", value: draftState },
  ];
  const extraKeys = Object.keys(revision.data).filter(key => key !== "title").sort();
  for (const key of extraKeys.slice(0, MAX_INSPECT_FIELDS)) {
    fields.push({ label: key, value: fieldState(revision.data, key) });
  }
  const extraNote = extraKeys.length > MAX_INSPECT_FIELDS
    ? ` Showing first ${MAX_INSPECT_FIELDS} of ${extraKeys.length} recorded fields.`
    : "";
  const link = current ? openLink(collection, ref.id) : undefined;
  const editNote = link ? ` Use ${link.label} to edit today's version.` : "";
  return [
    { type: "header", text: "Linked version (read-only)" },
    context(
      `Recorded snapshot from ${formatUtc(revision.createdAt)}. Viewing this does not edit the ${noun}.${editNote}${extraNote}`
    ),
    { type: "fields", fields },
    { type: "actions", elements: link ? [link, closeButton] : [closeButton] },
    { type: "divider" },
  ];
}

const interactionInput = z.discriminatedUnion("type", [
  z.object({ type: z.enum(["page_load", "panel_load"]) }),
  z.object({ type: z.literal("block_action"), action_id: z.string(), value: z.unknown().optional() }),
  z.object({ type: z.literal("form_submit"), action_id: z.string(), values: z.record(z.string(), z.unknown()) }),
]);
type Interaction = z.infer<typeof interactionInput>;
type Outcome = { message: string; type: "success" | "error" } | undefined;
type ActionResult = { toast?: Outcome; inspect?: LinkRef };

const done = (message: string): Outcome => ({ message, type: "success" });
const failed = (message: string): Outcome => ({ message, type: "error" });

const projectName = (value: unknown) =>
  typeof value === "string" && value.trim() && value.length <= 100 ? value.trim() : undefined;

/** Applies one interaction. `entry` is set only by EmDash, from the open editor. */
async function act(
  ctx: PluginContext,
  input: Interaction | undefined,
  entry?: EditorEntry,
): Promise<ActionResult> {
  if (input?.type === "block_action" && input.action_id === "inspect") {
    const link = linkValue.safeParse(input.value);
    return link.success ? { inspect: link.data } : {};
  }
  if (input?.type === "block_action" && input.action_id === "close_inspect") {
    return {};
  }
  let map = await collectionMap(ctx);
  if (input?.type === "block_action" && input.action_id === "remove") {
    const link = linkValue.safeParse(input.value);
    if (!link.success || (entry && !matchesEntry(map, link.data, entry))) return {};
    const bound = projects(ctx, map);
    await bound.remove(link.data.project, design(link.data.id, link.data.revision));
    const noun = nounOf(collectionOf(map, link.data));
    return { toast: done(`Removed from the project. The ${noun} and its published version were not changed.`) };
  }
  if (input?.type !== "form_submit") return {};

  const creating = input.action_id === "create";
  const name = projectName(input.values.name);
  if (creating && !name) return { toast: failed("Enter a project name of up to 100 characters.") };
  if (!entry) {
    if (!creating) return {};
    await projects(ctx, map).create(name!);
    return { toast: done("Project created.") };
  }
  const noun = nounOf(entry.collection);
  // Published revisions only. EmDash replaces an autosaved one on the next edit.
  const revision = (await ctx.content!.get(entry.collection, entry.id))?.liveRevisionId;
  if (!revision) return { toast: failed(`Publish this ${noun} before adding it to a project.`) };
  const ref = design(entry.id, revision);
  map = await recordCollection(ctx, ref, entry.collection);
  const bound = projects(ctx, map);
  await bound.add(creating ? await bound.create(name!) : String(input.values.project), ref);
  return { toast: done("Linked the current published version. Later edits will not move this link.") };
}

async function attempt(
  ctx: PluginContext,
  input: Interaction | undefined,
  entry?: EditorEntry,
): Promise<ActionResult> {
  try {
    return await act(ctx, input, entry);
  } catch (error) {
    ctx.log.warn("Project change refused", { reason: error instanceof Error ? error.message : "unknown" });
    return { toast: failed("Projects changed or this version is unavailable. Check the list and try again.") };
  }
}

/** The count in the block id clears the field once a project is created. */
function newProject(label: string, count: number): Block {
  return {
    type: "form", block_id: `create-${count}`,
    fields: [{ type: "text_input", action_id: "name", label: "New project" }],
    submit: { action_id: "create", label },
  };
}

async function editorPanel(route: SandboxedRouteContext, ctx: PluginContext): Promise<BlockResponse> {
  const entry = route.ui?.surface === "content-editor-panel" ? route.ui.entry : undefined;
  if (!entry || !isCollectionSlug(entry.collection)) {
    return { blocks: [context("Open Projects from a saved entry.")] };
  }
  const noun = nounOf(entry.collection);
  const { toast, inspect } = await attempt(ctx, interactionInput.safeParse(route.input).data, entry);
  const [all, map, current] = await Promise.all([
    allProjects(ctx),
    collectionMap(ctx),
    currentEntry(ctx, entry.collection, entry.id),
  ]);
  const blocks: Block[] = [];
  if (inspect && matchesEntry(map, inspect, entry)) {
    blocks.push(...await inspectBlocks(ctx, all, map, inspect));
  }
  let linkedCount = 0;
  for (const { id, name, resources } of all) {
    for (const ref of resources.filter(candidate => matchesEntry(map, candidate, entry))) {
      linkedCount++;
      blocks.push(
        { type: "section", text: name },
        context(await describe(ctx, entry.collection, ref, current)),
        { type: "actions", elements: [inspectButton(id, ref), removeButton(id, ref)] },
      );
    }
  }
  if (!linkedCount) {
    blocks.push(context(
      `This ${noun} is not in a project. Adding links its published version only — draft edits are skipped, and later changes won't move the link.`
    ));
  }
  if (!current) {
    blocks.push(context(`The current ${noun} is unavailable in EmDash. Try again later.`));
    return { blocks, ...(toast && { toast }) };
  }
  if (!current.liveRevisionId) {
    blocks.push(context(`Publish this ${noun} first to link it. Only published versions can be added to a project.`));
  }
  if (all.length) {
    blocks.push({ type: "divider" }, {
      type: "form", block_id: "add",
      fields: [{
        type: "select", action_id: "project", label: "Project",
        options: all.map(({ id, name }) => ({ value: id, label: name })), initial_value: all[0]!.id,
      }],
      submit: { action_id: "add", label: "Add published version" },
    });
  }
  blocks.push({ type: "divider" }, newProject(`Create and add ${noun}`, all.length));
  return { blocks, ...(toast && { toast }) };
}

async function overview(route: SandboxedRouteContext, ctx: PluginContext): Promise<BlockResponse> {
  const { toast, inspect } = await attempt(ctx, interactionInput.safeParse(route.input).data);
  const [all, map] = await Promise.all([allProjects(ctx), collectionMap(ctx)]);
  const entries = new Map<string, Promise<CurrentEntry | undefined>>();
  const currentOf = (collection: string, id: string) => {
    const key = `${collection}:${id}`;
    let pending = entries.get(key);
    if (!pending) {
      pending = currentEntry(ctx, collection, id);
      entries.set(key, pending);
    }
    return pending;
  };
  const blocks: Block[] = [{ type: "header", text: "Projects" }];
  if (!all.length) {
    blocks.push(context(
      "No projects yet. Projects group links to published versions without copying or editing entries. Create one here, or from the Projects panel on an entry."
    ));
  } else {
    blocks.push(context(
      "Projects keep links to the published version from when each entry was added. Opening an entry opens its current editor state; inspecting shows the linked snapshot read-only; removing a link leaves the entry unchanged."
    ));
  }
  if (inspect) {
    blocks.push(...await inspectBlocks(ctx, all, map, inspect));
  }
  for (const { id, name, resources } of all) {
    blocks.push({ type: "header", text: name });
    if (!resources.length) {
      blocks.push(context("No linked entries yet. Open an entry editor and choose Projects to link its published version."));
    }
    for (const ref of resources) {
      const collection = collectionOf(map, ref);
      const current = await currentOf(collection, ref.id);
      blocks.push({
        type: "section", text: await describe(ctx, collection, ref, current),
        accessory: current ? openLink(collection, ref.id) : undefined,
      }, { type: "actions", elements: [inspectButton(id, ref), removeButton(id, ref)] });
    }
  }
  blocks.push({ type: "divider" }, newProject("Create project", all.length));
  return { blocks, ...(toast && { toast }) };
}

const plugin: SandboxedPlugin = {
  routes: {
    admin: { public: false, permission: "content:edit_any", methods: ["POST"], handler: overview },
    "editor/panel": { public: false, permission: "content:edit_any", methods: ["POST"], handler: editorPanel },
  },
};

export default plugin;
