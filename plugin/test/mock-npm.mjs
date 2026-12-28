// Preloaded only in the offline subprocess that exercises release.yml's npm step.
import assert from "node:assert/strict";
import child from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

const fixture = JSON.parse(process.env.FIXTURE);
const exec = child.execFileSync;
child.execFileSync = (command, args, options) => {
  if (command === "tar") return exec(command, args, options);
  assert.equal(command, "npm");
  if (args[0] === "--version") return "11.19.1";
  assert.deepEqual(args.slice(0, -1), ["publish", `${process.env.TARBALL_DIR}/${process.env.TARBALL_NAME}`,
    "--ignore-scripts", "--provenance", "--access", "public", "--tag"]);
  console.log(`mock-publish:${args.at(-1)}`);
  if (fixture.failPublish) throw new Error("mock OIDC failure");
  fixture.doc = fixture.after;
};
syncBuiltinESMExports();
globalThis.fetch = async url => {
  assert.equal(url, "https://registry.npmjs.org/%40dinkuskit%2Fworkspace");
  if (fixture.offline) throw new Error("mock transport failure");
  return Response.json(fixture.doc, { status: fixture.status ?? 200 });
};
// Avoid real backoff between mock responses.
globalThis.setTimeout = callback => queueMicrotask(callback);
