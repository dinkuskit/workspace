import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import pkg from "../package.json" with { type: "json" };

test("npm packs all public entries and only their runtime files", () => {
  // Inspect npm’s actual file selection without writing into the checkout.
  const [pack] = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--ignore-scripts", "--json"], {
    encoding: "utf8",
  }));
  assert.equal(pack.name, pkg.name);
  assert.equal(pack.version, pkg.version);
  assert.equal(pkg.publishConfig.access, "public");
  assert.notEqual(pkg.private, true);
  const entries = Object.values(pkg.exports);
  const expected = [
    "package.json", "LICENSE", "README.md",
    ...entries.map(path => path.slice(2)),
    "src/checkpoints.js",
  ];
  assert.deepEqual(pack.files.map(file => file.path).sort(), expected.sort());
});
