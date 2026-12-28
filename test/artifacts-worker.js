import { openArtifactsRepo, withArtifactsHistory } from "../src/artifacts.js";

// Synthetic internal requests from the test runner only. No public router.
export default {
  async fetch(request, env) {
    const { id, storeId, projectId, op, args } = await request.json();
    const owner = name => async (...params) => {
      const response = await env.OWNER.fetch("https://owner.invalid", {
        method: "POST", body: JSON.stringify({ id, name, params }),
      });
      if (!response.ok) throw new Error("Resource unavailable");
      return response.json();
    };
    try {
      if (op === "create") {
        const repo = await openArtifactsRepo(env.REPOS, "store", { create: true });
        try {
          const { remote } = await repo.info();
          if (new URL(remote).hostname !== "127.0.0.1") throw new Error("Expected local Artifacts");
        } finally {
          repo[Symbol.dispose]?.();
        }
        return Response.json({});
      }
      const value = await withArtifactsHistory(
        {
          namespace: env.REPOS,
          repoName: "store",
          storeId,
          projectId,
          authorize: owner("authorize"),
          resolve: owner("resolve"),
          inspect: owner("inspect"),
          storage: { getVersioned: owner("getVersioned") },
        },
        history => history[op](...args),
      );
      return Response.json({ value });
    } catch (error) {
      const messages = ["History changed. Reopen the project.", "Access denied", "Version unavailable", "Resource unavailable"];
      return Response.json({ error: messages.includes(error.message) ? error.message : "History unavailable" });
    }
  },
};
