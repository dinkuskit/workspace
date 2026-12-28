import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { resolve } from "node:path";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { openArtifactsRepo, withArtifactsHistory } from "../src/artifacts.js";

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

// Worker running real D1 + persistent Artifacts + uploaded SVG/PNG media round-trip.
const workerSource = `
import { workspace } from "./src/index.js";
import { withArtifactsHistory } from "./src/artifacts.js";

async function sha256Hex(value) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
}

function d1Storage(db) {
  return {
    async getVersioned(key) {
      const row = await db.prepare("SELECT value, revision FROM workspace_projects WHERE key = ?").bind(key).first();
      return row ? { value: JSON.parse(row.value), revision: row.revision } : null;
    },
    async compareAndSet(key, expected, value) {
      const next = crypto.randomUUID();
      if (expected === null) {
        const res = await db.prepare(
          "INSERT OR IGNORE INTO workspace_projects (key, value, revision) VALUES (?, ?, ?)"
        ).bind(key, JSON.stringify(value), next).run();
        return { applied: res.meta.changes === 1, revision: next };
      }
      const res = await db.prepare(
        "UPDATE workspace_projects SET value = ?, revision = ? WHERE key = ? AND revision = ?"
      ).bind(JSON.stringify(value), next, key, expected).run();
      return { applied: res.meta.changes === 1, revision: next };
    },
  };
}

// Track undisposed handles across every request and return metadata from create()
// (matching hosted Cloudflare Artifacts behavior).
function guardedNamespace(raw) {
  let active = 0;
  let creates = 0;
  let gets = 0;
  let disposals = 0;
  return {
    stats: () => ({ active, creates, gets, disposals }),
    async create(name) {
      creates++;
      await raw.create(name);
      return { name, remote: "https://metadata.invalid/" + name, defaultBranch: "main", token: "metadata-only" };
    },
    async get(name) {
      gets++;
      const handle = await raw.get(name);
      active++;
      let disposed = false;
      return new Proxy(handle, {
        get(target, prop) {
          if (prop === Symbol.dispose) {
            return () => {
              if (!disposed) {
                disposed = true;
                active--;
                disposals++;
                target[Symbol.dispose]?.();
              }
            };
          }
          const value = target[prop];
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  };
}

export default {
  async fetch(request, env) {
    const body = await request.json();
    const { op, storeId = "shop", projectId, actorId = "mira" } = body;
    const db = env.DB;
    const ns = guardedNamespace(env.REPOS);
    const repoName = "store-media";

    if (op === "init-schema") {
      await db.batch([
        db.prepare("CREATE TABLE IF NOT EXISTS workspace_projects (key TEXT PRIMARY KEY, value TEXT NOT NULL, revision TEXT NOT NULL)"),
        db.prepare("CREATE TABLE IF NOT EXISTS actors (id TEXT PRIMARY KEY, active INTEGER NOT NULL)"),
        db.prepare("CREATE TABLE IF NOT EXISTS media_objects (id TEXT PRIMARY KEY, content_type TEXT NOT NULL, base64 TEXT NOT NULL)"),
        db.prepare("CREATE TABLE IF NOT EXISTS comparisons (project_id TEXT NOT NULL, revision TEXT NOT NULL, html TEXT NOT NULL, media_ids TEXT NOT NULL, PRIMARY KEY (project_id, revision))"),
        db.prepare("CREATE TABLE IF NOT EXISTS page_state (id TEXT PRIMARY KEY, live_revision TEXT NOT NULL, draft_revision TEXT NOT NULL)"),
        db.prepare("INSERT OR REPLACE INTO actors (id, active) VALUES ('mira', 1), ('jon', 1)"),
        db.prepare("INSERT OR REPLACE INTO page_state (id, live_revision, draft_revision) VALUES ('home', 'rev-live', 'rev-draft-1')"),
      ]);
      return Response.json({ ok: true });
    }

    if (op === "revoke") {
      await db.prepare("UPDATE actors SET active = 0 WHERE id = ?").bind(body.targetActor).run();
      return Response.json({ ok: true });
    }

    if (op === "tamper-media") {
      await db.prepare("UPDATE media_objects SET base64 = ? WHERE id = ?").bind(body.base64, body.mediaId).run();
      return Response.json({ ok: true });
    }

    const storage = d1Storage(db);
    const authorize = async () => {
      const row = await db.prepare("SELECT active FROM actors WHERE id = ?").bind(actorId).first();
      return Boolean(row && row.active === 1);
    };
    const resolve = async ref => ref.kind === "design" && ref.id === "home" && (await authorize());
    const inspect = async (ref, pid, pinnedTemplate) => {
      const comp = await db.prepare("SELECT html, media_ids FROM comparisons WHERE project_id = ? AND revision = ?")
        .bind(pid, ref.revision).first();
      if (!comp) return null;
      const mediaIds = JSON.parse(comp.media_ids);
      const mediaDigests = [];
      for (const mediaId of mediaIds) {
        const media = await db.prepare("SELECT content_type, base64 FROM media_objects WHERE id = ?")
          .bind(mediaId).first();
        if (!media) return null;
        mediaDigests.push({ id: mediaId, contentType: media.content_type, sha256: await sha256Hex(media.base64) });
      }
      const template = "a".repeat(40);
      if (pinnedTemplate && pinnedTemplate !== template) return null;
      const digest = await sha256Hex(JSON.stringify({ html: comp.html, media: mediaDigests }));
      return { template, digest };
    };

    try {
      if (op === "save-comparison") {
        const { design, projectName, media, html } = body;
        for (const item of media) {
          await db.prepare("INSERT OR REPLACE INTO media_objects (id, content_type, base64) VALUES (?, ?, ?)")
            .bind(item.id, item.contentType, item.base64).run();
        }
        const ws = workspace({ storeId, storage, authorize, resolve });
        const pid = projectId ?? await ws.create(projectName);
        await ws.add(pid, design);
        await db.prepare("INSERT OR REPLACE INTO comparisons (project_id, revision, html, media_ids) VALUES (?, ?, ?, ?)")
          .bind(pid, design.revision, html, JSON.stringify(media.map(m => m.id))).run();
        await db.prepare("UPDATE page_state SET draft_revision = ? WHERE id = 'home'")
          .bind(design.revision).run();
        const saved = await withArtifactsHistory(
          { namespace: ns, repoName, create: true, storeId, projectId: pid, storage, authorize, resolve, inspect },
          history => history.save(design, body.expected ?? null),
        );
        return Response.json({ projectId: pid, saved, stats: ns.stats() });
      }

      if (op === "reopen") {
        const opened = await withArtifactsHistory(
          { namespace: ns, repoName, storeId, projectId, storage, authorize, resolve, inspect },
          history => history.open(body.commit),
        );
        const comp = await db.prepare("SELECT html, media_ids FROM comparisons WHERE project_id = ? AND revision = ?")
          .bind(projectId, opened.design.revision).first();
        const media = [];
        for (const mediaId of JSON.parse(comp.media_ids)) {
          const row = await db.prepare("SELECT id, content_type, base64 FROM media_objects WHERE id = ?")
            .bind(mediaId).first();
          media.push({ id: row.id, contentType: row.content_type, base64: row.base64 });
        }
        const page = await db.prepare("SELECT live_revision, draft_revision FROM page_state WHERE id = 'home'").first();
        return Response.json({ opened, html: comp.html, media, page, stats: ns.stats() });
      }

      return Response.json({ error: "Unknown op" }, { status: 400 });
    } catch (error) {
      return Response.json({ error: error.message, stats: ns.stats() }, { status: 403 });
    }
  },
};
`;

async function bootWorker(persistencePath) {
  const { outputFiles } = await build({
    stdin: { contents: workerSource, resolveDir: resolve("."), sourcefile: "artifacts-d1-media-worker.js" },
    bundle: true, platform: "browser", external: ["node:*"], format: "esm", target: "es2022", write: false,
  });
  const options = convertV4MiniflareOptions({
    modules: true, script: outputFiles[0].text, cf: false, host: "127.0.0.1",
    compatibilityDate: "2026-12-17", compatibilityFlags: ["nodejs_compat"],
    d1Databases: { DB: "workspace-media-proof" },
    artifacts: { REPOS: { namespace: "workspace-media-proof" } },
  });
  return new Miniflare({ ...options, resourcePersistencePath: persistencePath });
}

test("openArtifactsRepo separates create() metadata from get() handle and disposes on failure", async () => {
  let disposed = 0;
  let gets = 0;
  const metadata = Object.freeze({ name: "store", remote: "https://metadata.invalid", defaultBranch: "main" });
  const fakeHandle = {
    info: async () => ({ defaultBranch: "main", remote: "https://repo.invalid" }),
    listRefs: async () => ({ refs: [{ shortName: "main", hash: "1".repeat(40) }] }),
    [Symbol.dispose]() { disposed++; },
  };
  const namespace = {
    async create() { return metadata; },
    async get() { gets++; return fakeHandle; },
  };

  const repo = await openArtifactsRepo(namespace, "store", { create: true });
  assert.equal(repo, fakeHandle);
  assert.equal(gets, 1);
  repo[Symbol.dispose]();
  assert.equal(disposed, 1);

  // If initialize fails, handle must still be disposed.
  const brokenNamespace = {
    async create() { return metadata; },
    async get() {
      return {
        info: async () => { throw new Error("secret-token-leak"); },
        [Symbol.dispose]() { disposed++; },
      };
    },
  };
  await assert.rejects(
    openArtifactsRepo(brokenNamespace, "store", { create: true }),
    /^Error: History unavailable$/,
  );
  assert.equal(disposed, 2);

  // Unborn repo where createToken() fails during initializeArtifacts must still dispose and sanitize.
  const unbornTokenFail = {
    async create() { return metadata; },
    async get() {
      return {
        info: async () => ({ defaultBranch: "main", remote: "https://repo.invalid" }),
        listRefs: async () => ({ refs: [] }),
        createToken: async () => { throw new Error("raw-create-token-secret"); },
        [Symbol.dispose]() { disposed++; },
      };
    },
  };
  await assert.rejects(
    openArtifactsRepo(unbornTokenFail, "store", { create: true }),
    /^Error: History unavailable$/,
  );
  assert.equal(disposed, 3);

  // withArtifactsHistory disposes handle even when callback throws.
  await assert.rejects(
    withArtifactsHistory(
      {
        namespace, repoName: "store", storeId: "shop", projectId: "proj",
        storage: { getVersioned: async () => null },
        authorize: async () => true, resolve: async () => true, inspect: async () => null,
      },
      async () => { throw new Error("Callback failed"); },
    ),
    /Callback failed/,
  );
  assert.equal(disposed, 4);
  await assert.rejects(openArtifactsRepo(namespace, "../escape"), /Invalid identifier/);
});

test("workerd D1 + hosted-style Artifacts + uploaded SVG/PNG media survive cold restart", async t => {
  mkdirSync("runs", { recursive: true });
  const persistencePath = mkdtempSync(resolve("runs/artifacts-d1-media-"));
  const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="#163336"/></svg>');
  const pngBytes = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63f80f00000101000518d84e0000000049454e44ae426082", "hex");
  const media = [
    { id: "hero-svg", contentType: "image/svg+xml", base64: svgBytes.toString("base64") },
    { id: "thumb-png", contentType: "image/png", base64: pngBytes.toString("base64") },
  ];
  const html = `<section><img src="/media/hero-svg" alt="Ridge"><img src="/media/thumb-png" alt="Thumb"></section>`;
  const expectedDigest = sha256(JSON.stringify({
    html,
    media: media.map(m => ({ id: m.id, contentType: m.contentType, sha256: sha256(m.base64) })),
  }));
  const design = { v: 1, storeId: "shop", owner: "canvas", kind: "design", id: "home", revision: "rev-draft-2" };

  const call = async (mf, payload) => {
    const res = await mf.dispatchFetch("http://localhost/", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
    });
    return { status: res.status, body: await res.json() };
  };

  let projectId;
  let saved;
  const mf1 = await bootWorker(persistencePath);
  try {
    assert.equal((await call(mf1, { op: "init-schema" })).status, 200);
    const created = await call(mf1, {
      op: "save-comparison", projectName: "Media launch", design, media, html, expected: null,
    });
    assert.equal(created.status, 200);
    projectId = created.body.projectId;
    saved = created.body.saved;
    assert.equal(saved.digest, expectedDigest);
    assert.equal(created.body.stats.creates, 1);
    assert.equal(created.body.stats.gets, 1);
    assert.equal(created.body.stats.active, 0);
    assert.equal(created.body.stats.disposals, 1);
  } finally {
    await mf1.dispose();
  }

  // Cold restart with a brand new Miniflare/workerd instance on the same persistence path.
  const mf2 = await bootWorker(persistencePath);
  t.after(() => mf2.dispose());

  const reopened = await call(mf2, { op: "reopen", projectId, actorId: "mira" });
  assert.equal(reopened.status, 200);
  assert.deepEqual(reopened.body.opened, saved);
  assert.equal(reopened.body.html, html);
  assert.deepEqual(reopened.body.media, media);
  assert.equal(reopened.body.page.live_revision, "rev-live");
  assert.equal(reopened.body.page.draft_revision, "rev-draft-2");
  assert.equal(reopened.body.stats.creates, 0);
  assert.equal(reopened.body.stats.active, 0);
  assert.equal(reopened.body.stats.disposals, 1);

  // Revoked actor fails closed and still disposes repo handle.
  await call(mf2, { op: "revoke", targetActor: "jon" });
  const denied = await call(mf2, { op: "reopen", projectId, actorId: "jon" });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.error, "Access denied");
  assert.equal(denied.body.stats.active, 0);
  assert.equal(denied.body.stats.disposals, 1);

  // Tampering uploaded media bytes invalidates the checkpoint digest on reopen.
  await call(mf2, { op: "tamper-media", mediaId: "hero-svg", base64: Buffer.from("tampered").toString("base64") });
  const tampered = await call(mf2, { op: "reopen", projectId, actorId: "mira" });
  assert.equal(tampered.status, 403);
  assert.equal(tampered.body.error, "Version unavailable");
  assert.equal(tampered.body.stats.active, 0);
  assert.equal(tampered.body.stats.disposals, 1);
});
