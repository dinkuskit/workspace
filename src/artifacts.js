import fs from "node:fs";
import git from "isomorphic-git";
import http from "isomorphic-git/http/web";
import { check, checkpoints } from "./checkpoints.js";

const filepath = "project.json";
const author = { name: "Workspace", email: "workspace@example.invalid" };

// Bind a private Artifacts repo for this request only. Temporary files are
// request-local in Workers. No persistent checkout or Git executable needed.
export function artifactsHistory(options) {
  const { repo } = options;
  return checkpoints(options, {
    async head(branch) {
      const { refs } = await repo.listRefs({ prefix: branch, limit: 1 });
      return refs.find(r => "refs/heads/" + r.shortName === branch)?.hash ?? null;
    },

    async ancestor(commit, current) {
      let ref = current;
      while (ref !== commit) {
        const page = await repo.log({ ref, limit: 100 });
        if (page.some(entry => entry.hash === commit)) return;
        ref = page.at(-1)?.parents[0];
        check(ref);
      }
    },

    async read(commit) {
      const entry = await repo.readCommit(commit);
      check(entry?.hash === commit && entry.parents.length <= 1);
      const file = await repo.readFile({ ref: commit, path: filepath });
      check(file && file.size <= 8192);
      return { text: await file.text(), previous: entry.parents[0] ?? null };
    },

    async prepare(branch, text, current) {
      const staged = await stage(repo, branch, text, current);
      const advance = async () => {
        await staged.advance();
        check(await this.head(branch) === staged.commit);
        const saved = await this.read(staged.commit);
        check(saved.text === text && saved.previous === current);
      };
      return { ...staged, advance };
    },
  });
}

// Run once when provisioning a new history repository. The Git client
// needs a resolvable default HEAD even when cloning a different branch.
export async function initializeArtifacts(repo) {
  const { defaultBranch } = await repo.info().catch(unavailable);
  const staged = await stage(repo, "refs/heads/" + defaultBranch, null, null);
  await staged.advance();
}

// Open a request-scoped disposable handle from an Artifacts namespace binding.
// On hosted Cloudflare Artifacts, namespace.create(name) returns metadata rather
// than a repo handle, so callers must always acquire the handle via get(name)
// and dispose it in a finally block.
export async function openArtifactsRepo(namespace, name, { create = false, initialize = create } = {}) {
  check(namespace && typeof namespace.get === "function", "History unavailable");
  check(typeof name === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(name), "Invalid identifier");
  if (create) {
    check(typeof namespace.create === "function", "History unavailable");
    await namespace.create(name).catch(unavailable);
  }
  const repo = await namespace.get(name).catch(unavailable);
  if (!repo || typeof repo.info !== "function") {
    repo?.[Symbol.dispose]?.();
    unavailable();
  }
  if (initialize) {
    try {
      const { defaultBranch } = await repo.info().catch(unavailable);
      check(typeof defaultBranch === "string" && defaultBranch.length > 0, "History unavailable");
      const { refs } = await repo.listRefs({ prefix: "refs/heads/" + defaultBranch, limit: 100 }).catch(unavailable);
      if (!refs.some(r => r.shortName === defaultBranch)) {
        await initializeArtifacts(repo);
      }
    } catch (error) {
      repo[Symbol.dispose]?.();
      throw error;
    }
  }
  return repo;
}

// Run a single request-scoped history callback against a namespace-managed
// Artifacts repository, always disposing the repo handle before returning.
export async function withArtifactsHistory(options, fn) {
  const { namespace, repoName, create = false, initialize = create, ...historyOptions } = options ?? {};
  check(typeof fn === "function", "History unavailable");
  const repo = await openArtifactsRepo(namespace, repoName, { create, initialize });
  try {
    return await fn(artifactsHistory({ ...historyOptions, repo }));
  } finally {
    repo[Symbol.dispose]?.();
  }
}

// Transport errors may carry private details. Keep them out of host responses.
function unavailable() {
  throw new Error("History unavailable");
}

async function stage(repo, branch, text, current) {
  const ref = branch.slice("refs/heads/".length);
  const local = { fs, dir: "/tmp/" + crypto.randomUUID() };
  const { remote: url } = await repo.info();
  const { plaintext } = await repo.createToken("write", 120);
  const remote = {
    ...local, http, url, ref,
    onAuth: () => ({ username: "x", password: plaintext.split("?expires=")[0] }),
  };
  if (current) {
    await git.clone({ ...remote, noCheckout: true, singleBranch: true, depth: 1 }).catch(unavailable);
    check(await git.resolveRef({ ...local, ref: "HEAD" }) === current, "History changed. Reopen the project.");
  } else {
    await git.init({ ...local, defaultBranch: ref });
  }
  if (text !== null) {
    await fs.promises.writeFile(local.dir + "/" + filepath, text);
    await git.add({ ...local, filepath });
  }
  const message = text === null ? "Initialize Workspace" : "Save linked Design";
  const commit = await git.commit({ ...local, author, message });
  const { commit: { parent } } = await git.readCommit({ ...local, oid: commit });
  const file = text === null ? null : await git.readBlob({ ...local, oid: commit, filepath });
  return {
    commit, previous: parent[0] ?? null, text: file && new TextDecoder().decode(file.blob),
    async advance() {
      // Bind the push to the advertised old tip, including an unborn branch.
      const result = await git.push({
        ...remote, force: false,
        onPrePush: ({ remoteRef }) => remoteRef.ref === branch &&
          remoteRef.oid === (current ?? "0".repeat(40)),
      }).catch(unavailable);
      check(result.ok && result.refs[branch]?.ok);
    },
  };
}
