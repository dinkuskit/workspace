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
type LocaleMap = Record<string, string>;
type Version = Pick<Design, "id" | "revision">;
type EditorEntry = { id: string; collection: string; locale?: string | null };
type CurrentEntry = Awaited<ReturnType<NonNullable<PluginContext["content"]>["get"]>>;

const DEFAULT_COLLECTION = "pages";
const COLLECTION_SLUG = /^[a-zA-Z0-9_-]{1,64}$/;
const FIELD_KEY_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const LOCALE_TAG = /^[a-zA-Z0-9_-]{1,35}$/;
const COVER_KEY_RE = /(?:^|_|-)(?:cover|poster|image|photo|thumbnail|thumb|hero|banner|plate|artwork|media)(?:$|_|-)/i;
const IMAGE_PATH_RE = /\.(?:avif|gif|jpe?g|png|svg|webp)(?:[?#].*)?$/i;
const MEDIA_SHAPE_KEYS = ["src", "previewUrl", "filename", "mimeType", "width", "height", "alt", "darkVariant"];
// A plugin's storage already belongs to one EmDash site.
const STORE = "site";
// Separate keys outside the v1 Resource record so existing projects keep their
// exact six-field Design shape and missing keys safely default to "pages" / unrecorded locale.
const COLLECTIONS_KEY = "collections";
const LOCALES_KEY = "locales";
const MAX_INSPECT_FIELDS = 20;
const MAX_COVER_CANDIDATES = 12;
const MAX_FIELD_CHARS = 240;

const design = (id: string, revision: string): Design =>
  ({ v: 1, storeId: STORE, owner: "canvas", kind: "design", id, revision });

const isCollectionSlug = (value: unknown): value is string =>
  typeof value === "string" && COLLECTION_SLUG.test(value);
const isLocaleTag = (value: unknown): value is string =>
  typeof value === "string" && LOCALE_TAG.test(value);

// Entry IDs are local to a collection. Each published revision has its own
// EmDash ID and neither part of the Resource identity can contain a colon.
const versionKey = (ref: Version) => `${ref.id}:${ref.revision}`;
const collectionOf = (map: CollectionMap, ref: Version) => map[versionKey(ref)] ?? DEFAULT_COLLECTION;
const localeOf = (locales: LocaleMap, ref: Version): string | null => locales[versionKey(ref)] ?? null;
const matchesEntry = (map: CollectionMap, locales: LocaleMap, ref: Version, entry: EditorEntry) => {
  if (ref.id !== entry.id || collectionOf(map, ref) !== entry.collection) return false;
  const pinnedLocale = localeOf(locales, ref);
  return !pinnedLocale || !entry.locale || pinnedLocale === entry.locale;
};

const nounOf = (collection: string) => collection === DEFAULT_COLLECTION ? "page" : "entry";
const openLink = (collection: string, id: string, locale?: string | null) => ({
  type: "link" as const, label: `Open current ${nounOf(collection)}`,
  target: { kind: "content" as const, collection, id, ...(locale ? { locale } : {}) },
});

async function readTagMap(
  ctx: PluginContext,
  storageKey: string,
  valid: (value: unknown) => value is string,
): Promise<Record<string, string>> {
  const row = await ctx.storage.projects!.get(storageKey) as { map?: Record<string, string> } | null;
  const out: Record<string, string> = {};
  if (row?.map && typeof row.map === "object") {
    for (const [id, tag] of Object.entries(row.map)) {
      if (valid(tag)) out[id] = tag;
    }
  }
  return out;
}

const collectionMap = (ctx: PluginContext): Promise<CollectionMap> =>
  readTagMap(ctx, COLLECTIONS_KEY, isCollectionSlug);
const localeMap = (ctx: PluginContext): Promise<LocaleMap> =>
  readTagMap(ctx, LOCALES_KEY, isLocaleTag);

async function recordTag(
  ctx: PluginContext,
  storageKey: string,
  ref: Version,
  value: string,
  valid: (candidate: unknown) => candidate is string,
  options: { label: string; defaultValue?: string; conflict: string; retry: string },
): Promise<Record<string, string>> {
  const key = versionKey(ref);
  if (!valid(value)) throw new Error(`Invalid ${options.label}`);
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = await ctx.storage.projects!.getVersioned(storageKey) as
      { revision?: string | null; value?: { map?: Record<string, string> } } | null;
    const current: Record<string, string> = {};
    if (row?.value?.map && typeof row.value.map === "object") {
      for (const [id, tag] of Object.entries(row.value.map)) {
        if (valid(tag)) current[id] = tag;
      }
    }
    const existing = current[key];
    if (existing === value) return current;
    if (existing && existing !== value) throw new Error(options.conflict);
    if (options.defaultValue && value === options.defaultValue && !existing) return current;
    const next = { ...current, [key]: value };
    const result = await ctx.storage.projects!.compareAndSet(storageKey, row?.revision ?? null, { map: next });
    if (result.applied) return next;
  }
  throw new Error(options.retry);
}

const recordCollection = (ctx: PluginContext, ref: Version, collection: string): Promise<CollectionMap> =>
  recordTag(ctx, COLLECTIONS_KEY, ref, collection, isCollectionSlug, {
    label: "collection",
    defaultValue: DEFAULT_COLLECTION,
    conflict: "Version already belongs to another collection",
    retry: "Collections changed. Try again.",
  });

const recordLocale = (ctx: PluginContext, ref: Version, locale: string): Promise<LocaleMap> =>
  recordTag(ctx, LOCALES_KEY, ref, locale, isLocaleTag, {
    label: "locale",
    conflict: "Version already belongs to another locale",
    retry: "Locales changed. Try again.",
  });

// A removed collection can reject both calls. Leave its links removable
// without treating a failed lookup as evidence that a revision was pruned.
const currentEntry = (ctx: PluginContext, collection: string, id: string) =>
  ctx.content!.get(collection, id).catch(() => undefined);
const revisionOf = (ctx: PluginContext, collection: string, ref: Version) =>
  ctx.content!.getRevision!(collection, ref.id, ref.revision).then(
    rev => {
      if (!rev) return null;
      // Fail closed if EmDash ever returns a mismatched revision record.
      if (rev.id && rev.id !== ref.revision) return undefined;
      if (rev.collection && rev.collection !== collection) return undefined;
      if (rev.entryId && rev.entryId !== ref.id) return undefined;
      return rev;
    },
    () => undefined,
  );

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

const linkValue = z.object({
  project: z.string(),
  id: z.string(),
  revision: z.string(),
  coverField: z.string().regex(FIELD_KEY_RE).optional(),
});
type LinkRef = z.infer<typeof linkValue>;

function removeButton(project: string, ref: Design) {
  return {
    type: "button" as const, action_id: "remove", label: "Remove from project",
    value: { project, id: ref.id, revision: ref.revision },
  };
}

function inspectButton(project: string, ref: Design, label = "Inspect linked version", coverField?: string) {
  return {
    type: "button" as const, action_id: "inspect", label,
    value: { project, id: ref.id, revision: ref.revision, ...(coverField ? { coverField } : {}) },
  };
}

function clip(value: string): string {
  return value.length > MAX_FIELD_CHARS ? `${value.slice(0, MAX_FIELD_CHARS - 1)}…` : value;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const isSafePreviewPath = (value: string): boolean =>
  value.startsWith("/") && !value.startsWith("//") && !value.includes("\\");
const isSafePreviewUrl = (value: unknown): value is string =>
  typeof value === "string" && isSafePreviewPath(value);

const isMediaObject = (value: unknown): value is Record<string, unknown> =>
  isRecord(value) && typeof value.id === "string" && value.id.length > 0 &&
  MEDIA_SHAPE_KEYS.some(key => Object.hasOwn(value, key));

const isImageUrlString = (value: unknown): value is string => {
  if (typeof value !== "string") return false;
  return (
    value.startsWith("/_emdash/api/media/") ||
    value.startsWith("/media/") ||
    ((isSafePreviewPath(value) || value.startsWith("https://")) && IMAGE_PATH_RE.test(value))
  );
};

function previewUrlOf(value: unknown): string | undefined {
  if (isImageUrlString(value) && isSafePreviewUrl(value)) return value;
  if (!isMediaObject(value)) return undefined;
  if (isSafePreviewUrl(value.src)) return value.src;
  if (isSafePreviewUrl(value.previewUrl)) return value.previewUrl;
  // EmDash strips `src` from local media objects saved in revisions and serves
  // authorized editor previews at /_emdash/api/media/asset/<id>/<filename>.
  const id = typeof value.id === "string" ? value.id.trim() : "";
  const filename = typeof value.filename === "string" ? value.filename.trim() : "";
  const provider = value.provider;
  const mime = value.mimeType;
  const isLocal = provider === undefined || provider === null || provider === "local";
  const isImageMime = typeof mime !== "string" || mime.startsWith("image/");
  if (isLocal && isImageMime && /^[a-zA-Z0-9_-]{1,128}$/.test(id) &&
      filename && !filename.includes("/") && !filename.includes("\\") && filename !== "." && filename !== "..") {
    return `/_emdash/api/media/asset/${encodeURIComponent(id)}/${encodeURIComponent(filename)}`;
  }
  return undefined;
}

function summarizeMedia(value: Record<string, unknown>): string {
  const filename = typeof value.filename === "string" && value.filename.trim() ? value.filename.trim() : undefined;
  const id = String(value.id).trim();
  const src = typeof value.src === "string" && value.src.trim() ? value.src.trim() : undefined;
  const head = filename ? `${filename} (id: ${id})` : `id: ${id}`;
  return clip(src ? `${head} — ${src}` : head);
}

function comparableMedia(value: Record<string, unknown>): string {
  const dark = isMediaObject(value.darkVariant) ? String(value.darkVariant.id) : null;
  return JSON.stringify({
    id: value.id,
    src: typeof value.src === "string" ? value.src : null,
    previewUrl: typeof value.previewUrl === "string" ? value.previewUrl : null,
    filename: typeof value.filename === "string" ? value.filename : null,
    alt: typeof value.alt === "string" ? value.alt : null,
    caption: typeof value.caption === "string" ? value.caption : null,
    mimeType: typeof value.mimeType === "string" ? value.mimeType : null,
    width: typeof value.width === "number" ? value.width : null,
    height: typeof value.height === "number" ? value.height : null,
    darkVariant: dark,
  });
}

type FieldSnapshot = {
  kind: "missing" | "blank" | "value";
  summary: string;
  comparable: string;
  isMedia: boolean;
  previewUrl?: string;
  alt: string;
};

function inspectField(data: Record<string, unknown> | undefined, key: string): FieldSnapshot {
  if (!data || !Object.hasOwn(data, key) || data[key] === undefined) {
    return { kind: "missing", summary: "Missing field", comparable: "missing", isMedia: false, alt: key };
  }
  const value = data[key];
  if (value === null || (typeof value === "string" && !value.trim())) {
    return { kind: "blank", summary: "Blank (empty)", comparable: "blank", isMedia: false, alt: key };
  }
  if (isMediaObject(value)) {
    return {
      kind: "value",
      summary: summarizeMedia(value),
      comparable: comparableMedia(value),
      isMedia: true,
      previewUrl: previewUrlOf(value),
      alt: typeof value.alt === "string" && value.alt.trim() ? clip(value.alt.trim()) : key,
    };
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    const isMedia = isImageUrlString(trimmed);
    return {
      kind: "value",
      summary: clip(trimmed),
      comparable: JSON.stringify(trimmed),
      isMedia,
      previewUrl: isMedia && isSafePreviewUrl(trimmed) ? trimmed : undefined,
      alt: key,
    };
  }
  if (typeof value === "number" || typeof value === "boolean") {
    const text = String(value);
    return { kind: "value", summary: text, comparable: JSON.stringify(value), isMedia: false, alt: key };
  }
  const serialized = JSON.stringify(value);
  return { kind: "value", summary: clip(serialized), comparable: serialized, isMedia: false, alt: key };
}

function fieldState(data: Record<string, unknown> | undefined, key: string): string {
  return inspectField(data, key).summary;
}

function compareStatus(
  pinned: FieldSnapshot,
  live: FieldSnapshot | undefined,
  liveState: "match" | "different" | "unpublished" | "unavailable",
): string {
  if (liveState === "match") return "Unchanged";
  if (liveState === "unpublished") return "No current published revision";
  if (liveState === "unavailable" || !live) return "Unknown (current published revision unavailable)";
  if (pinned.kind === live.kind && pinned.comparable === live.comparable) return "Unchanged";
  if (pinned.kind === "value" && live.kind !== "value") return "Changed (cleared or missing in current published)";
  if (pinned.kind !== "value" && live.kind === "value") return "Changed (added in current published)";
  return "Changed";
}

function mediaCandidates(
  pinnedData: Record<string, unknown>,
  liveData: Record<string, unknown> | undefined,
): string[] {
  const keys = new Set<string>([
    ...Object.keys(pinnedData),
    ...(liveData ? Object.keys(liveData) : []),
  ]);
  const out: string[] = [];
  for (const key of keys) {
    if (key === "title" || !FIELD_KEY_RE.test(key)) continue;
    const pinnedVal = Object.hasOwn(pinnedData, key) ? pinnedData[key] : undefined;
    const liveVal = liveData && Object.hasOwn(liveData, key) ? liveData[key] : undefined;
    const hasMediaValue = isMediaObject(pinnedVal) || isMediaObject(liveVal) ||
      isImageUrlString(pinnedVal) || isImageUrlString(liveVal);
    const matchesName = COVER_KEY_RE.test(key) && !Array.isArray(pinnedVal) && !Array.isArray(liveVal);
    if (hasMediaValue || matchesName) out.push(key);
  }
  return out.sort().slice(0, MAX_COVER_CANDIDATES);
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
  pinnedLocale: string | null,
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
  if (pinnedLocale && current.locale && current.locale !== pinnedLocale) {
    return `${prefix} Locale mismatch in EmDash (pinned ${pinnedLocale}, current ${current.locale}). No substitute was shown.`;
  }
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
  locales: LocaleMap,
  target: LinkRef,
): Promise<Block[]> {
  const project = all.find(candidate => candidate.id === target.project);
  const ref = project?.resources.find(candidate => candidate.id === target.id && candidate.revision === target.revision);
  const closeButton = { type: "button" as const, action_id: "close_inspect", label: "Close version view" };
  if (!project || !ref) {
    return [
      { type: "header", text: "Linked version unavailable" },
      context("This link is no longer in the selected project. No newer version or draft was substituted."),
      { type: "actions", block_id: "inspect-unavailable-actions", elements: [closeButton] },
    ];
  }
  const collection = collectionOf(map, ref);
  const pinnedLocale = localeOf(locales, ref);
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
  const localeMismatch = Boolean(pinnedLocale && current?.locale && current.locale !== pinnedLocale);
  let liveState: "match" | "different" | "unpublished" | "unavailable";
  let liveRevision: typeof revision | null | undefined;
  let currentRevLabel: string;
  if (!current || localeMismatch) {
    liveState = "unavailable";
    currentRevLabel = localeMismatch
      ? `Unavailable (locale mismatch: pinned ${pinnedLocale}, current ${current!.locale})`
      : "Unavailable in EmDash";
  } else if (!current.liveRevisionId) {
    liveState = "unpublished";
    currentRevLabel = "Currently unpublished";
  } else if (current.liveRevisionId === ref.revision) {
    liveState = "match";
    liveRevision = revision;
    currentRevLabel = `${current.liveRevisionId} (matches linked version)`;
  } else {
    liveRevision = await revisionOf(ctx, collection, { id: ref.id, revision: current.liveRevisionId });
    if (liveRevision) {
      liveState = "different";
      currentRevLabel = current.liveRevisionId;
    } else {
      liveState = "unavailable";
      currentRevLabel = liveRevision === undefined
        ? `${current.liveRevisionId} (lookup unavailable)`
        : `${current.liveRevisionId} (revision not kept)`;
    }
  }
  const pinnedTitle = inspectField(revision.data, "title");
  const liveTitleInfo = liveRevision ? inspectField(liveRevision.data, "title") : undefined;
  let liveTitle: string;
  if (!current || localeMismatch) {
    liveTitle = "Unavailable in EmDash";
  } else if (liveState === "unpublished") {
    liveTitle = "Currently unpublished";
  } else if (liveState === "match") {
    liveTitle = `${pinnedTitle.summary} (matches linked version)`;
  } else if (liveTitleInfo) {
    liveTitle = liveTitleInfo.summary;
  } else {
    liveTitle = "Unavailable revision";
  }
  const draftState = !current || localeMismatch ? "Unavailable in EmDash"
    : current.draftRevisionId ? "Unpublished draft in editor" : "No unpublished draft";
  const localeLabel = localeMismatch
    ? `${pinnedLocale} (mismatch: current is ${current!.locale})`
    : pinnedLocale ?? "Not recorded";
  const fields: Array<{ label: string; value: string }> = [
    { label: "Project", value: project.name },
    { label: "Site", value: STORE },
    { label: "Collection", value: collection },
    { label: "Entry ID", value: ref.id },
    { label: "Locale", value: localeLabel },
    { label: "Linked revision", value: ref.revision },
    { label: "Current published revision", value: currentRevLabel },
    { label: "Linked published title", value: pinnedTitle.summary },
    { label: "Current published title", value: liveTitle },
    { label: "Title status", value: compareStatus(pinnedTitle, liveTitleInfo, liveState) },
    { label: "Editor draft", value: draftState },
  ];

  const candidates = mediaCandidates(revision.data, liveRevision?.data);
  const selectedCover = candidates.length === 1
    ? candidates[0]
    : (target.coverField && candidates.includes(target.coverField) ? target.coverField : undefined);
  const coverBlocks: Block[] = [];
  const coverActions: Array<ReturnType<typeof inspectButton>> = [];

  if (!candidates.length) {
    fields.push({ label: "Cover comparison", value: "No media field recorded" });
  } else if (candidates.length > 1 && !selectedCover) {
    fields.push({
      label: "Cover comparison",
      value: `Select cover field (${candidates.join(", ")})`,
    });
    for (const candidate of candidates) {
      coverActions.push(inspectButton(project.id, ref, `Compare ${candidate}`, candidate));
    }
  } else if (selectedCover) {
    const pinnedCover = inspectField(revision.data, selectedCover);
    const liveCover = liveRevision ? inspectField(liveRevision.data, selectedCover) : undefined;
    const status = compareStatus(pinnedCover, liveCover, liveState);
    const currentCoverSummary = !current || localeMismatch ? "Unavailable in EmDash"
      : liveState === "unpublished" ? "Currently unpublished"
      : liveState === "match" ? `${pinnedCover.summary} (matches linked version)`
      : liveCover ? liveCover.summary
      : "Unavailable revision";
    fields.push(
      { label: "Cover field", value: selectedCover },
      { label: `Pinned published ${selectedCover}`, value: pinnedCover.summary },
      { label: `Current published ${selectedCover}`, value: currentCoverSummary },
      { label: "Cover status", value: status },
    );
    if (pinnedCover.isMedia || liveCover?.isMedia) {
      fields.push({ label: "Media availability", value: "Not verified (no media:read access)" });
    }
    if (pinnedCover.previewUrl && liveCover?.previewUrl && pinnedCover.previewUrl === liveCover.previewUrl) {
      coverBlocks.push({
        type: "image",
        url: pinnedCover.previewUrl,
        alt: pinnedCover.alt,
        title: `Pinned & current published ${selectedCover} (same reference; asset availability not verified)`,
      });
    } else {
      if (pinnedCover.previewUrl) {
        coverBlocks.push({
          type: "image",
          url: pinnedCover.previewUrl,
          alt: pinnedCover.alt,
          title: `Pinned published ${selectedCover} (asset availability not verified)`,
        });
      }
      if (liveCover?.previewUrl && liveState === "different") {
        coverBlocks.push({
          type: "image",
          url: liveCover.previewUrl,
          alt: liveCover.alt,
          title: `Current published ${selectedCover} (asset availability not verified)`,
        });
      }
    }
    if (candidates.length > 1) {
      for (const candidate of candidates) {
        if (candidate !== selectedCover) {
          coverActions.push(inspectButton(project.id, ref, `Compare ${candidate}`, candidate));
        }
      }
      coverActions.push(inspectButton(project.id, ref, "Clear cover selection"));
    }
  }

  const extraKeys = Object.keys(revision.data)
    .filter(key => key !== "title" && key !== selectedCover)
    .sort();
  for (const key of extraKeys.slice(0, MAX_INSPECT_FIELDS)) {
    fields.push({ label: key, value: fieldState(revision.data, key) });
  }
  const extraNote = extraKeys.length > MAX_INSPECT_FIELDS
    ? ` Showing first ${MAX_INSPECT_FIELDS} of ${extraKeys.length} other recorded fields.`
    : "";
  const link = current && !localeMismatch ? openLink(collection, ref.id, pinnedLocale ?? current.locale) : undefined;
  const editNote = link
    ? ` Use ${link.label} to edit today's version (opens current entry, not pinned revision; this link stays pinned).`
    : "";
  const blocks: Block[] = [
    { type: "header", text: "Linked version (read-only)" },
    context(
      `Recorded snapshot from ${formatUtc(revision.createdAt)}. Viewing this does not edit the ${noun}.${editNote}${extraNote}`
    ),
    { type: "fields", fields },
    ...coverBlocks,
  ];
  if (coverActions.length) blocks.push({ type: "actions", block_id: `cover-actions-${selectedCover ?? "choose"}`, elements: coverActions });
  blocks.push(
    { type: "actions", block_id: "inspect-actions", elements: link ? [link, closeButton] : [closeButton] },
    { type: "divider" },
  );
  return blocks;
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
  const [initialMap, locales] = await Promise.all([collectionMap(ctx), localeMap(ctx)]);
  let map = initialMap;
  if (input?.type === "block_action" && input.action_id === "remove") {
    const link = linkValue.safeParse(input.value);
    if (!link.success || (entry && !matchesEntry(map, locales, link.data, entry))) return {};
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
  const current = await ctx.content!.get(entry.collection, entry.id);
  const revision = current?.liveRevisionId;
  if (!revision) return { toast: failed(`Publish this ${noun} before adding it to a project.`) };
  const ref = design(entry.id, revision);
  map = await recordCollection(ctx, ref, entry.collection);
  const locale = entry.locale ?? current?.locale ?? null;
  if (locale && isLocaleTag(locale)) await recordLocale(ctx, ref, locale);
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
  const [all, map, locales, current] = await Promise.all([
    allProjects(ctx),
    collectionMap(ctx),
    localeMap(ctx),
    currentEntry(ctx, entry.collection, entry.id),
  ]);
  const blocks: Block[] = [];
  if (inspect && matchesEntry(map, locales, inspect, entry)) {
    blocks.push(...await inspectBlocks(ctx, all, map, locales, inspect));
  }
  let linkedCount = 0;
  for (const { id, name, resources } of all) {
    for (const ref of resources.filter(candidate => matchesEntry(map, locales, candidate, entry))) {
      linkedCount++;
      blocks.push(
        { type: "section", text: name },
        context(await describe(ctx, entry.collection, ref, localeOf(locales, ref), current)),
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
  const [all, map, locales] = await Promise.all([allProjects(ctx), collectionMap(ctx), localeMap(ctx)]);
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
    blocks.push(...await inspectBlocks(ctx, all, map, locales, inspect));
  }
  for (const { id, name, resources } of all) {
    blocks.push({ type: "header", text: name });
    if (!resources.length) {
      blocks.push(context("No linked entries yet. Open an entry editor and choose Projects to link its published version."));
    }
    for (const ref of resources) {
      const collection = collectionOf(map, ref);
      const pinnedLocale = localeOf(locales, ref);
      const current = await currentOf(collection, ref.id);
      const localeMismatch = Boolean(pinnedLocale && current?.locale && current.locale !== pinnedLocale);
      blocks.push({
        type: "section", text: await describe(ctx, collection, ref, pinnedLocale, current),
        accessory: current && !localeMismatch ? openLink(collection, ref.id, pinnedLocale ?? current.locale) : undefined,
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
