import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { fileURLToPath } from "node:url";

// Run the adapter in workerd. Only the authenticated owner callbacks run
// in Node. The Artifacts binding has no remote proxy or cloud credentials.
export async function simulator(path) {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL("./artifacts-worker.js", import.meta.url))],
    bundle: true, platform: "browser", external: ["node:*"], format: "esm", target: "es2022", write: false,
  });
  const requests = new Map();
  const options = convertV4MiniflareOptions({
    modules: true, script: outputFiles[0].text, cf: false, host: "127.0.0.1",
    compatibilityDate: "2026-12-17", compatibilityFlags: ["nodejs_compat"],
    artifacts: { REPOS: { namespace: "workspace-proof" } },
    serviceBindings: {
      OWNER: async request => {
        const { id, name, params } = await request.json();
        try {
          const owner = requests.get(id);
          const value = await (name === "getVersioned" ? owner.storage : owner)[name](...params);
          return Response.json(value ?? null);
        } catch {
          return new Response(null, { status: 403 });
        }
      },
    },
  });
  const mf = new Miniflare({ ...options, resourcePersistencePath: path });
  async function call(owner, op, ...args) {
    const id = crypto.randomUUID();
    requests.set(id, owner);
    try {
      const { storeId, projectId } = owner;
      const result = await mf.dispatchFetch("http://localhost/", {
        method: "POST", body: JSON.stringify({ id, storeId, projectId, op, args }),
      });
      if (!result.ok) throw new Error("Worker failed");
      const { error, value } = await result.json();
      if (error) throw new Error(error);
      return value;
    } finally {
      requests.delete(id);
    }
  }
  return {
    create: () => call({}, "create"),
    bind: owner => ({
      head: () => call(owner, "head"),
      save: (...args) => call(owner, "save", ...args),
      open: (...args) => call(owner, "open", ...args),
    }),
    close: () => mf.dispose(),
  };
}
