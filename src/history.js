import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { resource, workspace } from "./index.js";

// Server only. Use an isolated, private bare repository. Never stage files
// from a checkout or inherit an editor's Git identity or repository settings.
function git(directory, args, input = "") {
  const env = {
    PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Workspace", GIT_AUTHOR_EMAIL: "workspace@example.invalid",
    GIT_COMMITTER_NAME: "Workspace", GIT_COMMITTER_EMAIL: "workspace@example.invalid",
  };
  return new Promise((resolve, reject) => {
    const argv = ["--no-replace-objects", "--git-dir", directory,
      "-c", "core.hooksPath=/dev/null", "-c", "core.fsync=all", ...args];
    const child = execFile("git", argv, { env, timeout: 10000, maxBuffer: 8192 }, (error, stdout, stderr) => {
      if (error || stderr) reject(new Error("History unavailable"));
      else resolve(stdout.trim());
    });
    // Read-only commands can exit before even an empty write reaches the pipe.
    if (input) {
      child.stdin.on("error", () => reject(new Error("History unavailable")));
      child.stdin.end(input);
    }
  });
}

function check(ok, message = "Version unavailable") {
  if (!ok) throw new Error(message);
}

function oid(value) {
  check(typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value) && !/^0+$/.test(value));
  return value;
}

// Bind the same request-scoped permissions and resolver as the picker.
// inspect must verify retained source, render and media under current access.
// Only the host chooses the template commit and digest.
export function projectHistory(options) {
  const { storeId, projectId, directory, authorize, inspect } = options;
  const projects = workspace(options);
  check(isAbsolute(directory) && typeof projectId === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(projectId));
  const scope = createHash("sha256").update(JSON.stringify([storeId, projectId])).digest("hex");
  const branch = "refs/heads/project-" + scope;
  const run = (args, input) => git(directory, args, input);

  async function access(action) {
    check(await authorize(action, projectId) === true, "Access denied");
  }

  async function head() {
    await access("view");
    check(await run(["rev-parse", "--is-bare-repository"]) === "true", "Private history repository required");
    const current = await run(["for-each-ref", "--format=%(objectname)", branch]);
    return current ? oid(current) : null;
  }

  async function manifest(input, template) {
    const ref = resource(storeId, input);
    check(ref.kind === "design");
    await projects.open(projectId, ref);
    const pin = await inspect(ref, projectId, template);
    check(pin && typeof pin.digest === "string" && /^[a-f0-9]{64}$/.test(pin.digest));
    return { v: 1, projectId, design: ref, template: oid(pin.template), digest: pin.digest };
  }

  async function read(commit) {
    const text = await run(["cat-file", "blob", oid(commit) + ":project.json"]);
    const parent = await run(["show", "-s", "--format=%P", commit]);
    const previous = parent ? oid(parent) : null;
    const data = JSON.parse(text);
    check(data.v === 1 && data.projectId === projectId);
    const verified = await manifest(data.design, oid(data.template));
    check(JSON.stringify(verified) === text);
    await projects.open(projectId, verified.design);
    return { commit, previous, ...verified };
  }

  async function open(commit) {
    const current = await head();
    if (commit === undefined) return current && read(current);
    check(current && oid(commit).length === current.length);
    await run(["merge-base", "--is-ancestor", commit, current]);
    return read(commit);
  }

  async function save(input, expected) {
    if (expected !== null) oid(expected);
    await access("edit");
    const data = await manifest(input);
    const text = JSON.stringify(data);
    const current = await head();
    if (current && await run(["cat-file", "blob", current + ":project.json"]) === text) {
      // An acknowledgement can be lost. Identical retries do not append.
      await access("edit");
      return read(current);
    }
    check(current === expected, "History changed. Reopen the project.");
    const blob = oid(await run(["hash-object", "-w", "--stdin"], text));
    const tree = oid(await run(["mktree"], "100644 blob " + blob + "\tproject.json\n"));
    const parents = current ? ["-p", current] : [];
    const commit = oid(await run(["commit-tree", tree, ...parents, "-m", "Save linked Design"]));
    // Verify the actual stored record, owner state and permissions before
    // publishing the pointer. Competing writers cannot replace a newer head.
    const confirmed = await read(commit);
    await access("edit");
    try {
      await run(["update-ref", branch, commit, current ?? "0".repeat(commit.length)]);
    } catch (error) {
      const winner = await head();
      if (!winner || winner === current) throw error;
      check(await run(["cat-file", "blob", winner + ":project.json"]) === text,
        "History changed. Reopen the project.");
      await access("edit");
      return read(winner);
    }
    return confirmed;
  }

  return { head, save, open };
}
