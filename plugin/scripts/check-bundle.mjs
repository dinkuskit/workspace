import { bundlePlugin } from "@emdash-cms/plugin-cli";
import { MAX_BUNDLE_DECOMPRESSED_BYTES, validatePluginBundle } from "@emdash-cms/registry-verification";
import { parse } from "jsonc-parser";
import { packTar, unpackTar } from "modern-tar";
import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { declaredAccess, publisher, repository, workspaceRelease } from "./release.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const budget = 120 * 1024;

export async function inspect(bytes, { slug, version }) {
  // The upstream verifier enforces the compressed, decompressed, total, file and entry limits.
  const result = await validatePluginBundle(bytes, { expectedSlug: slug, expectedVersion: version });
  assert.ok(result.success, `Invalid Registry bundle: ${result.error?.code}`);
  const entries = await unpackTar(gunzipSync(bytes, { maxOutputLength: MAX_BUNDLE_DECOMPRESSED_BYTES }));
  entries.sort((a, b) => a.header.name.localeCompare(b.header.name));
  assert.deepEqual(entries.map(e => e.header.name), ["backend.js", "manifest.json"]);
  for (const { header, data } of entries) {
    assert.equal(header.type, "file");
    assert.ok(data.length > 0 && data.length <= budget, `${header.name}: ${data.length} bytes outside 120 KiB budget`);
  }
  assert.doesNotMatch(Buffer.from(entries[0].data).toString(), /\breact(?:-dom)?\b|@cloudflare\/kumo/i);
  const manifest = JSON.parse(Buffer.from(entries[1].data));
  assert.equal(manifest.id, slug);
  assert.equal(manifest.version, version);
  assert.deepEqual(manifest.declaredAccess, declaredAccess);
  assert.deepEqual(manifest.capabilities, ["content:read", "content:revisions:read"]);
  assert.deepEqual(manifest.allowedHosts, []);
  assert.deepEqual(manifest.hooks, []);
  assert.deepEqual(manifest.storage, { projects: { indexes: [] } });
  const tools = [
    ["workspace_projects_list", "mcp/projects/list", false],
    ["workspace_project_show", "mcp/project/show", false],
    ["workspace_share_finding", "mcp/share/finding", false],
    ["workspace_project_create", "mcp/project/create", true],
    ["workspace_project_archive", "mcp/project/archive", true],
  ].map(([name, route, destructive]) => ({
    name, route, destructive, permission: destructive ? "plugins:manage" : "content:edit_any",
  }));
  assert.deepEqual(manifest.mcp.tools.map(({ name, route, permission, destructive, inputSchema }) => {
    assert.equal(inputSchema.type, "object");
    assert.equal(inputSchema.additionalProperties, false);
    return { name, route, permission, destructive };
  }), tools);
  const post = (name, permission = "content:edit_any") => ({ name, methods: ["POST"], public: false, permission });
  assert.deepEqual(manifest.routes, [
    ...tools.map(tool => post(tool.route, tool.permission)), post("admin"), post("editor/panel"),
  ]);
  return entries;
}

// The CLI tar headers include the builder's uid, gid and current time. Preserve
// the exact file bytes but make the envelope reproducible across retry runs.
export async function canonical(entries) {
  return gzipSync(await packTar(entries.map(({ header, data }) => ({
    header: { name: header.name, size: data.length, mode: 0o644, mtime: new Date(0) }, body: data,
  }))), { level: 9 });
}

if (import.meta.main) {
  const release = workspaceRelease();
  const config = parse(await readFile(`${root}emdash-plugin.jsonc`, "utf8"));
  assert.equal(config.slug, release.slug);
  assert.equal(config.publisher, publisher);
  assert.equal(config.repo, `https://github.com/${repository}`);
  // bundlePlugin builds dist/ itself, including the descriptor used by the site test.
  const { tarballPath } = await bundlePlugin({ dir: root });
  const entries = await inspect(await readFile(tarballPath), release);
  const bytes = await canonical(entries);
  const [backend, manifest] = await inspect(bytes, release);
  assert.ok((await readFile(`${root}dist/plugin.mjs`)).equals(backend.data));
  assert.ok((await readFile(`${root}dist/manifest.json`)).equals(manifest.data));
  await writeFile(tarballPath, bytes);
  const digest = hash("sha256", bytes);
  console.log(`${release.slug}@${release.version} backend=${backend.data.length} manifest=${manifest.data.length} ` +
    `budget=${budget} gzip=${bytes.length} sha256=${digest}`);
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `bundle_sha256=${digest}\n`);
}
