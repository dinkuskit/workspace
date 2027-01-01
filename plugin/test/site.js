// Runs the disposable EmDash site in test/site on a fixed data directory.
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import workspace from "../dist/index.mjs";

const root = fileURLToPath(new URL("./site", import.meta.url));
const astro = fileURLToPath(new URL("../node_modules/astro/bin/astro.mjs", import.meta.url));

export async function freePort() {
  const probe = createServer();
  await new Promise(done => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address();
  await new Promise(done => probe.close(done));
  return port;
}

const environment = (data, workspace) => ({ ...process.env, SITE_DATA: data, WORKSPACE: workspace ? "on" : "off", ASTRO_TELEMETRY_DISABLED: "1" });

export async function buildSite({ data }) {
  const child = spawn(process.execPath, [astro, "build"], { cwd: root, env: { ...environment(data, true), NODE_ENV: "production" } });
  let log = "";
  child.stdout.on("data", chunk => { log += chunk; });
  child.stderr.on("data", chunk => { log += chunk; });
  const code = await new Promise(done => child.on("close", done));
  if (code) throw new Error(`astro build failed\n${log}`);
}

/** `mode` is "dev" (astro dev) or "production" (the built Node server). */
export async function startSite({ data, port, workspace, mode = "dev" }) {
  const production = mode === "production";
  const env = environment(data, workspace);
  delete env.NODE_ENV;
  const child = production
    ? spawn(process.execPath, [`${data}/dist/server/entry.mjs`], { cwd: root, env: { ...env, NODE_ENV: "production", HOST: "127.0.0.1", PORT: String(port) } })
    : spawn(process.execPath, [astro, "dev", "--ignore-lock", "--host", "127.0.0.1", "--port", String(port)], { cwd: root, env });
  let log = "";
  child.stdout.on("data", chunk => { log += chunk; });
  child.stderr.on("data", chunk => { log += chunk; });
  const closed = new Promise(done => child.on("close", done));
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (child.exitCode !== null || Date.now() > deadline) { child.kill(); throw new Error(`Site did not start\n${log}`); }
    if (await fetch(`${url}/.well-known/oauth-protected-resource`).then(response => response.ok, () => false)) break;
    await new Promise(done => setTimeout(done, 250));
  }
  return { url, log: () => log, stop: async () => { child.kill("SIGTERM"); await closed; } };
}

/** Every stored page and revision column, so equality means nothing was written. */
export function contentRows(data) {
  const db = new DatabaseSync(`${data}/site.db`, { readOnly: true });
  try {
    return {
      pages: db.prepare("SELECT * FROM ec_pages ORDER BY id").all().map(row => ({ ...row })),
      revisions: db.prepare("SELECT * FROM revisions ORDER BY id").all().map(row => ({ ...row })),
    };
  } finally {
    db.close();
  }
}

export function pluginRows(data) {
  const db = new DatabaseSync(`${data}/site.db`, { readOnly: true });
  try {
    return db.prepare("SELECT collection, data FROM _plugin_storage WHERE plugin_id = ? ORDER BY id").all(workspace.id)
      .map(row => ({ collection: row.collection, ...JSON.parse(row.data) }));
  } finally {
    db.close();
  }
}

/** Change the sole synthetic user's role, never the page or plugin data. */
export function setRole(data, role) {
  const db = new DatabaseSync(`${data}/site.db`);
  try {
    const { changes } = db.prepare("UPDATE users SET role = ?").run(role);
    if (changes !== 1) throw new Error("Expected one disposable user");
  } finally {
    db.close();
  }
}

/** Deletes one old revision behind the running site, as EmDash's pruning does. */
export function forgetRevision(data, id) {
  const db = new DatabaseSync(`${data}/site.db`);
  try {
    db.prepare("DELETE FROM revisions WHERE id = ?").run(id);
  } finally {
    db.close();
  }
}

/** Provision only the public verifier in this disposable database. */
export function provisionReviewer(data, config) {
  const db = new DatabaseSync(`${data}/site.db`);
  try {
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO _plugin_storage (plugin_id, collection, id, data, revision, created_at, updated_at)
      VALUES (?, 'projects', 'approval', ?, ?, ?, ?)`).run(workspace.id, JSON.stringify(config), crypto.randomUUID(), now, now);
  } finally {
    db.close();
  }
}
