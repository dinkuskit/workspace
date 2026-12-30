import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { workspace, resource } from "@dinkuskit/workspace";
import { projectHistory } from "@dinkuskit/workspace/history";
import {
  artifactsHistory,
  initializeArtifacts,
  openArtifactsRepo,
  withArtifactsHistory,
} from "@dinkuskit/workspace/artifacts";
import { mountProjects, mountSavedDesign } from "@dinkuskit/workspace/projects";
import {
  RecoveryError,
  createSnapshotCandidate,
  manifestDigest,
  projectRecovery,
  validateSnapshotCandidate,
} from "@dinkuskit/workspace/recovery";

for (const fn of [
  workspace,
  projectHistory,
  artifactsHistory,
  initializeArtifacts,
  openArtifactsRepo,
  withArtifactsHistory,
  mountProjects,
  mountSavedDesign,
  RecoveryError,
  createSnapshotCandidate,
  manifestDigest,
  projectRecovery,
  validateSnapshotCandidate,
]) {
  assert.equal(typeof fn, "function");
}
const ref = { v: 1, storeId: "shop", owner: "canvas", kind: "design", id: "home", revision: "r1" };
assert.deepEqual(resource("shop", ref), ref);
assert.throws(() => resource("other", ref), /Invalid Resource/);
const css = new URL(import.meta.resolve("@dinkuskit/workspace/projects.css"));
assert.match(await readFile(css, "utf8"), /\[data-workspace\]/);
console.log("Workspace package passed");
