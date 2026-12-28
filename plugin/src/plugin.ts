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

const COLLECTION = "pages";
// A plugin's storage already belongs to one EmDash site.
const STORE = "site";

const design = (id: string, revision: string): Design =>
  ({ v: 1, storeId: STORE, owner: "canvas", kind: "design", id, revision });

const revisionOf = (ctx: PluginContext, ref: Design) => ctx.content!.getRevision!(COLLECTION, ref.id, ref.revision);

function projects(ctx: PluginContext) {
  return workspace({
    storeId: STORE,
    storage: ctx.storage.projects!,
    // EmDash checked this person's content:edit_any permission before the route
    // ran. Every editor shares the site's projects.
    authorize: async () => true,
    resolve: async (ref: Design) => ref.kind === "design" && await revisionOf(ctx, ref) !== null,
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

function removeButton(project: string, ref: Design) {
  return {
    type: "button" as const, action_id: "remove", label: "Remove from project",
    value: { project, id: ref.id, revision: ref.revision },
  };
}

async function describe(ctx: PluginContext, ref: Design): Promise<string> {
  const revision = await revisionOf(ctx, ref);
  if (!revision) return "This version is no longer kept by EmDash";
  const title = typeof revision.data.title === "string" ? revision.data.title : "Untitled page";
  return `${title}, version from ${revision.createdAt.slice(0, 16).replace("T", " ")} UTC`;
}

const interactionInput = z.discriminatedUnion("type", [
  z.object({ type: z.enum(["page_load", "panel_load"]) }),
  z.object({ type: z.literal("block_action"), action_id: z.string(), value: z.unknown().optional() }),
  z.object({ type: z.literal("form_submit"), action_id: z.string(), values: z.record(z.string(), z.unknown()) }),
]);
type Interaction = z.infer<typeof interactionInput>;
type Outcome = { message: string; type: "success" | "error" } | undefined;

const done = (message: string): Outcome => ({ message, type: "success" });
const failed = (message: string): Outcome => ({ message, type: "error" });

const projectName = (value: unknown) =>
  typeof value === "string" && value.trim() && value.length <= 100 ? value.trim() : undefined;

/** Applies one interaction. `entryId` is set only by EmDash, from the open editor. */
async function act(ctx: PluginContext, input: Interaction | undefined, entryId?: string): Promise<Outcome> {
  const bound = projects(ctx);
  if (input?.type === "block_action" && input.action_id === "remove") {
    const link = linkValue.safeParse(input.value);
    if (!link.success) return undefined;
    await bound.remove(link.data.project, design(link.data.id, link.data.revision));
    return done("Removed from the project. The page has not changed.");
  }
  if (input?.type !== "form_submit") return undefined;

  const creating = input.action_id === "create";
  const name = projectName(input.values.name);
  if (creating && !name) return failed("Enter a project name of up to 100 characters.");
  if (!entryId) {
    if (!creating) return undefined;
    await bound.create(name!);
    return done("Project created.");
  }
  // Published revisions only. EmDash replaces an autosaved one on the next edit.
  const revision = (await ctx.content!.get(COLLECTION, entryId))?.liveRevisionId;
  if (!revision) return failed("Publish this page before adding it to a project.");
  await bound.add(creating ? await bound.create(name!) : String(input.values.project), design(entryId, revision));
  return done("Published version added to the project.");
}

async function attempt(ctx: PluginContext, input: Interaction | undefined, entryId?: string): Promise<Outcome> {
  try {
    return await act(ctx, input, entryId);
  } catch (error) {
    ctx.log.warn("Project change refused", { reason: error instanceof Error ? error.message : "unknown" });
    return failed("Projects changed or this version is unavailable. Check the list and try again.");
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
  if (entry?.collection !== COLLECTION) return { blocks: [context("Open Projects from a saved page.")] };
  const toast = await attempt(ctx, interactionInput.safeParse(route.input).data, entry.id);
  const all = await allProjects(ctx);
  const blocks: Block[] = [];
  for (const { id, name, resources } of all) {
    for (const ref of resources.filter(candidate => candidate.id === entry.id)) {
      blocks.push({ type: "section", text: name }, context(await describe(ctx, ref)),
        { type: "actions", elements: [removeButton(id, ref)] });
    }
  }
  if (!blocks.length) blocks.push(context("This page is not in a project."));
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
  blocks.push({ type: "divider" }, newProject("Create and add page", all.length));
  return { blocks, ...(toast && { toast }) };
}

async function overview(route: SandboxedRouteContext, ctx: PluginContext): Promise<BlockResponse> {
  const toast = await attempt(ctx, interactionInput.safeParse(route.input).data);
  const all = await allProjects(ctx);
  const blocks: Block[] = [{ type: "header", text: "Projects" }];
  if (!all.length) blocks.push(context("No projects yet. Create one here, or from the Projects panel on a page."));
  for (const { id, name, resources } of all) {
    blocks.push({ type: "header", text: name });
    if (!resources.length) blocks.push(context("No pages. Add one from its editor."));
    for (const ref of resources) {
      blocks.push({
        type: "section", text: await describe(ctx, ref),
        accessory: { type: "link", label: "Open page", target: { kind: "content", collection: COLLECTION, id: ref.id } },
      }, { type: "actions", elements: [removeButton(id, ref)] });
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
