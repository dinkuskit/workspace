// One EmDash plugin storage collection per store. No access to owner records.
const owners = new Map([
  ["design", "canvas"], ["coupon", "coupons"], ["product", "commerce"],
  ["conversation", "pi"], ["proposal", "pi"],
]);

function identifier(value) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) {
    throw new Error("Invalid identifier");
  }
  return value;
}

export function resource(store, input) {
  const { v, storeId, owner, kind, id, revision } = input;
  if (v !== 1 || identifier(storeId) !== store || !owners.has(kind) || owners.get(kind) !== owner ||
      Object.keys(input).some(k => !["v", "storeId", "owner", "kind", "id", "revision"].includes(k))) {
    throw new Error("Invalid Resource");
  }
  const ref = { v, storeId, owner, kind, id: identifier(id) };
  if (kind === "design" || revision !== undefined) ref.revision = identifier(revision);
  return Object.freeze(ref);
}

function same(a, b) {
  return a.kind === b.kind && a.id === b.id && a.revision === b.revision;
}

// Bind the actor and store in trusted host code. The owner resolves each
// Resource under current permissions, including project-specific visibility.
export function workspace({ storeId, storage, authorize, resolve, resolveSaved }) {
  const key = identifier(storeId);
  async function check(action, projectId) {
    if (await authorize(action, projectId) !== true) throw new Error("Access denied");
  }

  async function read() {
    const row = await storage.getVersioned(key);
    return { revision: row?.revision ?? null, projects: row?.value.projects ?? [] };
  }

  async function write(state) {
    const result = await storage.compareAndSet(key, state.revision, { projects: state.projects });
    if (!result.applied) throw new Error("Projects changed. Reload and try again.");
  }

  async function project(id, action) {
    await check(action, identifier(id));
    const state = await read();
    const found = state.projects.find(p => p.id === id);
    if (!found) throw new Error("Project unavailable");
    return { state, refs: found.resources };
  }

  async function available(ref, id) {
    if (await resolve(ref, id) !== true) throw new Error("Resource unavailable");
  }

  async function link(id, ref, { state, refs }) {
    await available(ref, id);
    // Resolving an owner or a receipt can take time. Recheck even on replay.
    await check("edit", id);
    if (refs.some(r => same(r, ref))) return;
    refs.push(ref);
    await write(state);
  }

  return {
    async create(name) {
      await check("create");
      if (typeof name !== "string" || !name.trim() || name.length > 100) throw new Error("Invalid name");
      const state = await read();
      const id = crypto.randomUUID();
      state.projects.push({ id, name: name.trim(), resources: [] });
      await write(state);
      return id;
    },

    async list() {
      await check("list");
      const visible = [];
      for (const { id, name, resources } of (await read()).projects) {
        if (await authorize("view", id) !== true) continue;
        const refs = [];
        for (const stored of resources) {
          const ref = resource(key, stored);
          if (await resolve(ref, id) === true) refs.push(ref);
        }
        visible.push({ id, name, resources: refs });
      }
      return visible;
    },

    async add(id, input) {
      const target = await project(id, "edit");
      await link(id, resource(key, input), target);
    },

    async attachSaved(id, reviewId) {
      const target = await project(id, "edit");
      const saved = await resolveSaved?.(identifier(reviewId));
      if (saved?.kind !== "design" || Object.keys(saved).length !== 6) {
        throw new Error("Saved Design unavailable");
      }
      const ref = resource(key, saved);
      await link(id, ref, target);
      return ref;
    },

    async open(id, input) {
      const { refs } = await project(id, "view");
      const ref = resource(key, input);
      if (!refs.some(r => same(r, ref))) throw new Error("Resource unavailable");
      await available(ref, id);
      return ref;
    },

    async remove(id, input) {
      const { state, refs } = await project(id, "edit");
      const ref = resource(key, input);
      const index = refs.findIndex(r => same(r, ref));
      if (index < 0) return;
      refs.splice(index, 1);
      await write(state);
    },
  };
}
