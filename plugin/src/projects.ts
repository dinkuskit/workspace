import type { PluginContext } from "emdash/plugin";

export interface Design {
  v: 1;
  storeId: string;
  owner: "canvas";
  kind: "design";
  id: string;
  revision: string;
}

export interface Project {
  id: string;
  name: string;
  resources: Design[];
}

export type Version = Pick<Design, "id" | "revision">;

export const DEFAULT_COLLECTION = "pages";
export const COLLECTION_SLUG = /^[a-zA-Z0-9_-]{1,64}$/;
export const LOCALE_TAG = /^[a-zA-Z0-9_-]{1,35}$/;

// A plugin's storage already belongs to one EmDash site.
export const STORE = "site";
// Separate keys outside the v1 Resource record so existing projects keep their
// exact six-field Design shape and missing keys safely default to "pages" / unrecorded locale.
export const COLLECTIONS_KEY = "collections";
export const LOCALES_KEY = "locales";

export const design = (id: string, revision: string): Design =>
  ({ v: 1, storeId: STORE, owner: "canvas", kind: "design", id, revision });

// Entry IDs are local to a collection. Each published revision has its own
// EmDash ID and neither part of the Resource identity can contain a colon.
export const versionKey = (ref: Version) => `${ref.id}:${ref.revision}`;

interface Index {
  projects: Project[];
  archived?: Project[];
  receipts?: { key: string; digest: string; projectId: string }[];
}

export async function snapshot(ctx: PluginContext) {
  const row = await ctx.storage.projects!.getVersioned(STORE);
  const index: Index = row ? row.value as Index : { projects: [] };
  return { revision: row?.revision ?? null, index };
}

// The library writes only active membership. Carry archives and receipts
// through UI edits from the same CAS snapshot, never from a later read.
export function membershipStorage(ctx: PluginContext) {
  let state: Awaited<ReturnType<typeof snapshot>>;
  return {
    async getVersioned() {
      state = await snapshot(ctx);
      return { revision: state.revision, value: { projects: state.index.projects } };
    },
    compareAndSet(key: string, revision: string | null, value: { projects: Project[] }) {
      if (key !== STORE || state.revision !== revision) throw new Error("Projects changed");
      return ctx.storage.projects!.compareAndSet(STORE, revision, { ...state.index, ...value });
    },
  };
}
