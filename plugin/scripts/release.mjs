import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import pkg from "../../package.json" with { type: "json" };
import plugin from "../package.json" with { type: "json" };

export const repository = "dinkuskit/workspace";
export const publisher = "did:plc:ekk4pjmkh3k3ql2kfoex3qt4";
export const declaredAccess = { content: { read: {}, revisionsRead: {} } };

export function target(version) {
  assert.match(version, /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}(?:-beta\.(?:0|[1-9]\d*))?$/);
  const beta = version.includes("-beta.");
  return { version, slug: beta ? "dinkus-workspace-beta" : "dinkus-workspace", beta };
}

export function workspaceRelease() {
  assert.equal(pkg.name, "@dinkuskit/workspace");
  assert.equal(plugin.name, "@dinkuskit/workspace-plugin");
  assert.equal(plugin.private, true);
  assert.equal(plugin.version, pkg.version, "Align the plugin and npm versions before packing");
  return target(pkg.version);
}

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();

export function gate(env, release, run = git) {
  const { GITHUB_EVENT_NAME: event, DISPATCH_ACTION: action, GITHUB_REF: ref, GITHUB_SHA: sha } = env;
  assert.equal(env.GITHUB_REPOSITORY, repository);
  assert.equal(env.REPO_VISIBILITY, "public");
  assert.equal(env.IS_FORK, "false");
  const dry = event === "workflow_dispatch" && action === "dry-run";
  const retry = event === "workflow_dispatch" && action === "retry-publish";
  const push = event === "push" && action === "" && env.NEW_TAG === "true";
  assert.ok(dry || retry || push, "Unexpected release event or action");
  assert.match(sha, /^[a-f0-9]{40}$/);
  assert.equal(run("rev-parse", "HEAD"), sha);
  if (!dry || !ref.startsWith("refs/heads/")) {
    assert.equal(ref, `refs/tags/v${release.version}`);
    assert.equal(run("rev-parse", "--verify", `${ref}^{commit}`), sha);
    run("merge-base", "--is-ancestor", sha, "refs/remotes/origin/main");
  }
  return dry;
}

if (import.meta.main) {
  const release = workspaceRelease();
  const dry = gate(process.env, release);
  appendFileSync(process.env.GITHUB_OUTPUT, [
    `target_version=${release.version}`,
    `release_mode=${release.beta ? "beta" : "stable"}`,
    `planned_dist_tag=${release.beta ? "beta" : "latest"}`,
    `dry_run=${dry}`,
    `publisher=${publisher}`,
    `bundle=${release.slug}-${release.version}.tar.gz`,
  ].join("\n") + "\n");
}
