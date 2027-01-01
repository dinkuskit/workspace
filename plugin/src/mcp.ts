import type { PluginContext, SandboxedRouteContext } from "emdash/plugin";
import { z } from "zod";
import { resource } from "../../src/index.js";
import {
  COLLECTIONS_KEY, COLLECTION_SLUG, DEFAULT_COLLECTION, LOCALES_KEY, LOCALE_TAG, STORE,
  snapshot, versionKey, type Design,
} from "./projects.ts";

// EmDash 1.8 roles. The host checks the private route permission first (also
// for direct POSTs); never take actor, site or authority from tool arguments.
const EDITOR = 40;
const ADMIN = 50;
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const collection = z.string().regex(COLLECTION_SLUG);
const offset = z.number().int().min(0).max(1_000_000).optional();
const name = z.string().min(1).max(100).regex(/^(?!.*[\x00-\x1f\x7f])\S(?:.*\S)?$/);
const list = z.strictObject({ offset, name: name.optional() });
const show = z.strictObject({ projectId: id, offset });
const share = z.strictObject({
  projectId: id, collection, entryId: id, revision: id,
  finding: z.enum(["review", "reference", "follow-up"]),
  audience: z.literal("site-editors"),
});
const admin = {
  expectedRevision: id.nullable(),
  idempotencyKey: id,
  approval: z.strictObject({
    issuedAt: z.number().int().positive(), expiresAt: z.number().int().positive(),
    signature: z.string().regex(/^[a-f0-9]{128}$/),
  }),
};
const create = z.strictObject({ ...admin, name });
const archive = z.strictObject({ ...admin, projectId: id });

const fail = (error: string) => ({ ok: false, error });
const denied = fail("Not authorized");
const unavailable = fail("Unavailable");
const conflict = fail("Projects changed. Reload and review again.");

async function projectsList(ctx: PluginContext, { offset = 0, name }: z.infer<typeof list>) {
  const { revision, index } = await snapshot(ctx);
  // All active projects are shared with site editors. Names are arbitrary
  // user text: support exact lookup without sending them to the model.
  const visible = index.projects.filter(p => name === undefined || p.name === name);
  const projects = visible.slice(offset, offset + 50).map(p => ({ projectId: id.parse(p.id) }));
  return { ok: true, revision, projects, nextOffset: offset + 50 < visible.length ? offset + 50 : null };
}

async function retained(ctx: PluginContext, type: string, entry: string, revision: string) {
  const record = await ctx.content!.getRevision!(type, entry, revision);
  return record?.id === revision && record.collection === type && record.entryId === entry;
}

type Tags = { map: Record<string, string> } | null;

async function describeLink(ctx: PluginContext, ref: Design, collections: Tags, locales: Tags) {
  const missing = { state: "unavailable" };
  try {
    if (resource(STORE, ref).kind !== "design") return missing;
    const key = versionKey(ref);
    const tag = collections?.map[key];
    const type = tag === undefined ? DEFAULT_COLLECTION : collection.parse(tag);
    const locale = locales?.map[key];
    if (locale !== undefined && (typeof locale !== "string" || !LOCALE_TAG.test(locale))) return missing;
    const current = await ctx.content!.get(type, ref.id);
    if (!current || current.id !== ref.id || current.type !== type ||
        (locale !== undefined && locale !== current.locale) || ref.revision === current.draftRevisionId ||
        !await retained(ctx, type, ref.id, ref.revision)) return missing;
    const live = current.liveRevisionId;
    const link = { collection: type, entryId: ref.id, pinnedRevision: ref.revision };
    if (live === null && current.status === "draft") return { ...link, state: "unpublished" };
    if (current.status !== "published" || !live || live === current.draftRevisionId || !id.safeParse(live).success ||
        (live !== ref.revision && !await retained(ctx, type, ref.id, live))) return missing;
    return { ...link, state: live === ref.revision ? "match" : "different", publishedRevision: live };
  } catch {
    // A denied lookup, a pruned revision and an unsupported owner are indistinguishable.
    return missing;
  }
}

async function projectShow(ctx: PluginContext, { projectId, offset = 0 }: z.infer<typeof show>) {
  const { revision, index } = await snapshot(ctx);
  const project = index.projects.find(p => p.id === projectId);
  if (!project) return unavailable;
  // One index + two maps + at most three content reads per link = 27/30.
  const storage = ctx.storage.projects!;
  const collections = await storage.get(COLLECTIONS_KEY) as Tags;
  const locales = await storage.get(LOCALES_KEY) as Tags;
  const resources = [];
  const end = offset + 8;
  for (const ref of project.resources.slice(offset, end)) {
    resources.push(await describeLink(ctx, ref, collections, locales));
  }
  return { ok: true, projectId, revision, resources, nextOffset: end < project.resources.length ? end : null };
}

async function shareFinding(ctx: PluginContext, input: z.infer<typeof share>) {
  const { projectId, collection, entryId, revision } = input;
  const { index, revision: projectRevision } = await snapshot(ctx);
  if (!index.projects.some(p => p.id === projectId)) return unavailable;
  const current = await ctx.content!.get(collection, entryId);
  if (current?.type !== collection || current.id !== entryId || current.status !== "published" ||
      current.liveRevisionId !== revision || current.draftRevisionId === revision ||
      !await retained(ctx, collection, entryId, revision)) return unavailable;
  // An unapproved, isolated proposal, not a project membership or a grant.
  // No chat/text field, owner writes, notifications or automatic application.
  const proposalId = crypto.randomUUID();
  const proposal = { ...input, projectRevision, proposalId, status: "pending" };
  const saved = await ctx.storage.projects!.compareAndSet(`proposal:${proposalId}`, null, proposal);
  return saved.applied ? {
    ok: true, proposal,
    audiencePreview: "If accepted, all site editors and administrators would see this link. Access does not change.",
  } : unavailable;
}

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const bytes = (hex: string) => Uint8Array.from(hex.match(/../g)!, pair => parseInt(pair, 16));

async function change(ctx: PluginContext, input: z.infer<typeof create> | z.infer<typeof archive>, actor: string) {
  const { approval, idempotencyKey, expectedRevision } = input;
  const { issuedAt, expiresAt, signature } = approval;
  const creating = "name" in input;
  const action = creating ? "workspace_project_create" : "workspace_project_archive";
  const target = creating ? input.name : input.projectId;
  const storage = ctx.storage.projects!;
  // Only a store-provisioned verifier. The independent human review service
  // holds the private key and signs this exact operation, never a blank grant.
  const config = await storage.get("approval") as { storeId: string; publicKey: string } | null;
  if (!config || !id.safeParse(config.storeId).success || !/^[a-f0-9]{64}$/.test(config.publicKey)) return denied;
  const operation = ["workspace/v1", ctx.plugin.id, config.storeId, actor, action, expectedRevision, idempotencyKey, target];
  const key = await crypto.subtle.importKey("raw", bytes(config.publicKey), "Ed25519", false, ["verify"]);
  if (!await crypto.subtle.verify("Ed25519", key, bytes(signature), encode([...operation, issuedAt, expiresAt])) ||
      issuedAt > Date.now() || expiresAt <= issuedAt || expiresAt - issuedAt > 300_000) return denied;
  const expired = fail("Approval expired; review and reapprove.");
  if (expiresAt <= Date.now()) return expired;

  // Reapproval can renew the time window, but cannot change the operation.
  const digest = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", encode(operation)))));
  const { revision, index } = await snapshot(ctx);
  function replay(state: typeof index) {
    const receipt = state.receipts?.find(r => r.key === idempotencyKey);
    if (!receipt) return;
    return receipt.digest === digest ? { ok: true, projectId: receipt.projectId } : conflict;
  }
  const existing = replay(index);
  if (existing) return existing;
  if (revision !== expectedRevision) return conflict;
  const projectId = creating ? crypto.randomUUID() : input.projectId;
  if (creating) {
    index.projects.push({ id: projectId, name: input.name, resources: [] });
  } else {
    const project = index.projects.find(p => p.id === projectId);
    if (!project) return unavailable;
    index.projects = index.projects.filter(p => p.id !== projectId);
    (index.archived ??= []).push(project);
  }
  (index.receipts ??= []).push({ key: idempotencyKey, digest, projectId });
  if (expiresAt <= Date.now()) return expired;
  try {
    const result = await storage.compareAndSet(STORE, expectedRevision, index);
    // A concurrent identical retry may have committed first. Never rebase a write.
    if (result.applied) return { ok: true, projectId };
    return replay((await snapshot(ctx)).index) ?? conflict;
  } catch {
    return fail("Could not confirm the change. Retry the identical request.");
  }
}

function route<T>(schema: z.ZodType<T>, run: (ctx: PluginContext, input: T, actor: string) => Promise<unknown>, adminOnly = false) {
  return {
    public: false, methods: ["POST" as const],
    permission: adminOnly ? "plugins:manage" as const : "content:edit_any" as const,
    async handler({ user, input }: SandboxedRouteContext, ctx: PluginContext) {
      if (!user?.id || (user.role !== ADMIN && (adminOnly || user.role !== EDITOR))) return denied;
      try {
        const parsed = schema.safeParse(input);
        if (!parsed.success) return adminOnly ? denied : fail("Invalid input");
        return await run(ctx, parsed.data, user.id);
      } catch {
        return adminOnly ? denied : unavailable;
      }
    },
  };
}

export const mcpRoutes = {
  "mcp/projects/list": route(list, projectsList),
  "mcp/project/show": route(show, projectShow),
  "mcp/share/finding": route(share, shareFinding),
  "mcp/project/create": route(create, change, true),
  "mcp/project/archive": route(archive, change, true),
};

export const mcp = { tools: {
  workspace_projects_list: {
    route: "mcp/projects/list", input: list,
    description: "List active project IDs and index revision, optionally matching an exact project name. Continue with nextOffset.",
  },
  workspace_project_show: {
    route: "mcp/project/show", input: show,
    description: "Compare linked and current published revisions. Unavailable links reveal no identity. Continue with nextOffset.",
  },
  workspace_share_finding: {
    route: "mcp/share/finding", input: share,
    description: "Stage a pending published link for review with audience preview. Never sends chat, shares or grants access.",
  },
  workspace_project_create: {
    route: "mcp/project/create", input: create, destructive: true,
    description: "Create a shared project. Requires administrator, signed human approval and index revision from list.",
  },
  workspace_project_archive: {
    route: "mcp/project/archive", input: archive, destructive: true,
    description: "Archive a project retaining links and entries. Requires administrator, signed human approval and index revision.",
  },
} };
