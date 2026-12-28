// Packs the plugin exactly as a Registry release would, without publishing it.
import { bundlePlugin } from "@emdash-cms/plugin-cli";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const LIMIT = 128 * 1024;
const root = fileURLToPath(new URL("..", import.meta.url));
const out = `${root}.bundle`;
await rm(out, { recursive: true, force: true });
await mkdir(`${out}/files`, { recursive: true });
const { tarballPath } = await bundlePlugin({ dir: root, outDir: `${out}/build` });
execFileSync("tar", ["-xf", tarballPath, "-C", `${out}/files`]);
const backend = await readFile(`${out}/files/backend.js`);
const manifest = JSON.parse(await readFile(`${out}/files/manifest.json`, "utf8"));
if (backend.byteLength >= LIMIT) throw new Error(`backend.js is ${backend.byteLength} bytes; the Registry limit is ${LIMIT}`);
if (manifest.routes.some(route => route.public)) throw new Error("Every route must stay private");
const extra = manifest.capabilities.filter(name => !["content:read", "content:revisions:read"].includes(name));
if (extra.length) throw new Error(`Unexpected capability: ${extra.join(", ")}`);
console.log(`local_bundle=pass backend_bytes=${backend.byteLength} limit_bytes=${LIMIT} ` +
  `sha256=${createHash("sha256").update(backend).digest("hex")} capabilities=${manifest.capabilities.join(",")}`);
