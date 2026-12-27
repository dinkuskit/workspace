import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { check, checkpoints } from "./checkpoints.js";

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

export function projectHistory(options) {
  const { directory } = options;
  check(isAbsolute(directory));
  const run = (args, input) => git(directory, args, input);
  return checkpoints(options, {
    async head(branch) {
      check(await run(["rev-parse", "--is-bare-repository"]) === "true", "Private history repository required");
      return (await run(["for-each-ref", "--format=%(objectname)", branch])) || null;
    },

    async ancestor(commit, current) {
      await run(["merge-base", "--is-ancestor", commit, current]);
    },

    async read(commit) {
      const text = await run(["cat-file", "blob", commit + ":project.json"]);
      const parent = await run(["show", "-s", "--format=%P", commit]);
      return { text, previous: parent || null };
    },

    async prepare(branch, text, current) {
      const blob = await run(["hash-object", "-w", "--stdin"], text);
      const tree = await run(["mktree"], "100644 blob " + blob + "\tproject.json\n");
      const parents = current ? ["-p", current] : [];
      const commit = await run(["commit-tree", tree, ...parents, "-m", "Save linked Design"]);
      return {
        commit, ...await this.read(commit),
        advance: () => run(["update-ref", branch, commit, current ?? "0".repeat(commit.length)]),
      };
    },
  });
}
