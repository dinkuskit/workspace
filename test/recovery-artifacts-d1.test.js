import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { resolve } from "node:path";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { createSnapshotCandidate } from "../src/recovery.js";

// Worker running real D1 (independent recovery state) + persistent Artifacts
// + writer-generation rewind guard + snapshot vs. verified cold-history recovery.
const workerSource = `
import { workspace } from "./src/index.js";
import { withArtifactsHistory } from "./src/artifacts.js";
import { projectRecovery } from "./src/recovery.js";

async function sha256Hex(value) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
}

function d1TableStorage(db, table) {
  return {
    async getVersioned(key) {
      const row = await db.prepare("SELECT value, revision FROM " + table + " WHERE key = ?").bind(key).first();
      return row ? { value: JSON.parse(row.value), revision: row.revision } : null;
    },
    async compareAndSet(key, expected, value) {
      const next = crypto.randomUUID();
      if (expected === null) {
        const res = await db.prepare(
          "INSERT OR IGNORE INTO " + table + " (key, value, revision) VALUES (?, ?, ?)"
        ).bind(key, JSON.stringify(value), next).run();
        return { applied: res.meta.changes === 1, revision: next };
      }
      const res = await db.prepare(
        "UPDATE " + table + " SET value = ?, revision = ? WHERE key = ? AND revision = ?"
      ).bind(JSON.stringify(value), next, key, expected).run();
      return { applied: res.meta.changes === 1, revision: next };
    },
  };
}

function guardedNamespace(raw) {
  let active = 0;
  let gets = 0;
  let disposals = 0;
  return {
    stats: () => ({ active, gets, disposals }),
    async create(name) {
      await raw.create(name);
      return { name, remote: "https://metadata.invalid/" + name, defaultBranch: "main" };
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
    const repoName = "store-recovery";

    if (op === "init-schema") {
      await db.batch([
        db.prepare("CREATE TABLE IF NOT EXISTS workspace_projects (key TEXT PRIMARY KEY, value TEXT NOT NULL, revision TEXT NOT NULL)"),
        db.prepare("CREATE TABLE IF NOT EXISTS workspace_recovery_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, revision TEXT NOT NULL)"),
        db.prepare("CREATE TABLE IF NOT EXISTS actors (id TEXT PRIMARY KEY, active INTEGER NOT NULL)"),
        db.prepare("CREATE TABLE IF NOT EXISTS media_objects (id TEXT PRIMARY KEY, content_type TEXT NOT NULL, base64 TEXT NOT NULL)"),
        db.prepare("CREATE TABLE IF NOT EXISTS comparisons (project_id TEXT NOT NULL, revision TEXT NOT NULL, html TEXT NOT NULL, media_ids TEXT NOT NULL, PRIMARY KEY (project_id, revision))"),
        db.prepare("INSERT OR REPLACE INTO actors (id, active) VALUES ('mira', 1), ('jon', 1)"),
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

    const storage = d1TableStorage(db, "workspace_projects");
    const stateStorage = d1TableStorage(db, "workspace_recovery_state");
    const authorize = async () => {
      const row = await db.prepare("SELECT active FROM actors WHERE id = ?").bind(actorId).first();
      return Boolean(row && row.active === 1);
    };
    const resolveRef = async ref => ref.kind === "design" && ref.id === "home" && (await authorize());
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

    const runWithRecovery = (pid, createRepo, fn) => withArtifactsHistory(
      {
        namespace: ns,
        repoName,
        create: createRepo,
        storeId,
        projectId: pid,
        storage,
        authorize,
        resolve: resolveRef,
        inspect,
      },
      history => {
        const recovery = projectRecovery({
          storeId,
          projectId: pid,
          history,
          stateStorage,
          authorize,
          storage,
          resolve: resolveRef,
          runtimeImage: body.runtimeImage ?? "worker-runtime-v2",
          now: () => body.now ?? 1_700_000_000_000,
        });
        return fn(recovery, history);
      },
    );

    try {
      if (op === "setup-project") {
        const ws = workspace({ storeId, storage, authorize, resolve: resolveRef });
        const pid = await ws.create(body.projectName);
        for (const item of body.media) {
          await db.prepare("INSERT OR REPLACE INTO media_objects (id, content_type, base64) VALUES (?, ?, ?)")
            .bind(item.id, item.contentType, item.base64).run();
        }
        for (const rev of body.revisions) {
          await ws.add(pid, rev.design);
          await db.prepare("INSERT OR REPLACE INTO comparisons (project_id, revision, html, media_ids) VALUES (?, ?, ?, ?)")
            .bind(pid, rev.design.revision, rev.html, JSON.stringify(rev.mediaIds)).run();
        }
        const lease = await runWithRecovery(pid, true, r => r.lease());
        return Response.json({ projectId: pid, lease, stats: ns.stats() });
      }

      if (op === "status") {
        const state = await runWithRecovery(projectId, false, r => r.status());
        return Response.json({ state, stats: ns.stats() });
      }

      if (op === "lease") {
        const lease = await runWithRecovery(projectId, false, r => r.lease());
        return Response.json({ lease, stats: ns.stats() });
      }

      if (op === "save") {
        const saved = await runWithRecovery(projectId, false, r => r.save(body.input));
        return Response.json({ saved, stats: ns.stats() });
      }

      if (op === "rollback") {
        const rolled = await runWithRecovery(projectId, false, r => r.rollback(body.input));
        return Response.json({ rolled, stats: ns.stats() });
      }

      if (op === "recover") {
        const recovered = await runWithRecovery(projectId, false, r => r.recover({
          snapshot: body.snapshot,
          applySnapshot: (snap, checkpoint) => ({
            mode: "fast-snapshot",
            commit: checkpoint.commit,
            version: checkpoint.version,
            payload: snap.payload ?? null,
          }),
          createEmptyTarget: () => ({ clean: true, entries: {} }),
          materialize: (checkpoint, target) => ({
            ...target,
            mode: "cold-hydrated",
            commit: checkpoint.commit,
            version: checkpoint.version,
            revision: checkpoint.design.revision,
          }),
        }));
        return Response.json({ recovered, stats: ns.stats() });
      }

      return Response.json({ error: "Unknown op" }, { status: 400 });
    } catch (error) {
      return Response.json(
        { error: error.message, code: error.code ?? null, stats: ns.stats() },
        { status: 403 },
      );
    }
  },
};
`;

async function bootWorker(persistencePath) {
  const { outputFiles } = await build({
    stdin: { contents: workerSource, resolveDir: resolve("."), sourcefile: "recovery-artifacts-d1-worker.js" },
    bundle: true,
    platform: "browser",
    external: ["node:*"],
    format: "esm",
    target: "es2022",
    write: false,
  });
  const options = convertV4MiniflareOptions({
    modules: true,
    script: outputFiles[0].text,
    cf: false,
    host: "127.0.0.1",
    compatibilityDate: "2026-12-17",
    compatibilityFlags: ["nodejs_compat"],
    d1Databases: { DB: "workspace-recovery-proof" },
    artifacts: { REPOS: { namespace: "workspace-recovery-proof" } },
  });
  return new Miniflare({ ...options, resourcePersistencePath: persistencePath });
}

test("workerd D1 + Artifacts enforces writer-generation rewind guard, rejects all 5 bad snapshots, and recovers across cold restart", async t => {
  mkdirSync("runs", { recursive: true });
  const persistencePath = mkdtempSync(resolve("runs/recovery-artifacts-d1-"));

  const design = revision => ({ v: 1, storeId: "shop", owner: "canvas", kind: "design", id: "home", revision });
  const [dA, dB, dC] = ["rev-a", "rev-b", "rev-c"].map(design);
  const svgBase64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"></svg>').toString("base64");
  const baseNow = 1_700_000_000_000;

  const call = async (mf, payload) => {
    const res = await mf.dispatchFetch("http://localhost/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const json = await res.json();
    if (json.stats) assert.equal(json.stats.active, 0, "Artifacts handle leaked");
    return { status: res.status, body: json };
  };

  let projectId;
  let saveA;
  let saveB;

  const mf1 = await bootWorker(persistencePath);
  try {
    assert.equal((await call(mf1, { op: "init-schema" })).status, 200);
    const setup = await call(mf1, {
      op: "setup-project",
      projectName: "Recovery proof",
      media: [{ id: "hero-svg", contentType: "image/svg+xml", base64: svgBase64 }],
      revisions: [
        { design: dA, html: "<section>v7</section>", mediaIds: ["hero-svg"] },
        { design: dB, html: "<section>v8</section>", mediaIds: ["hero-svg"] },
        { design: dC, html: "<section>v8-after-rollback</section>", mediaIds: ["hero-svg"] },
      ],
    });
    assert.equal(setup.status, 200);
    assert.equal(setup.body.lease.writerGeneration, 1);
    projectId = setup.body.projectId;

    // Save A (v7) under generation 1.
    const resA = await call(mf1, {
      op: "save",
      projectId,
      input: {
        design: dA,
        writerGeneration: 1,
        expectedVersion: 0,
        nextVersion: 7,
        expectedCommit: null,
        idempotencyKey: "d1-save-a",
      },
    });
    assert.equal(resA.status, 200);
    saveA = resA.body.saved;
    assert.equal(saveA.version, 7);
    assert.equal(saveA.writerGeneration, 1);

    // Save B (v8) under generation 1.
    const resB = await call(mf1, {
      op: "save",
      projectId,
      input: {
        design: dB,
        writerGeneration: 1,
        expectedVersion: 7,
        nextVersion: 8,
        expectedCommit: saveA.commit,
        idempotencyKey: "d1-save-b",
      },
    });
    assert.equal(resB.status, 200);
    saveB = resB.body.saved;
    assert.equal(saveB.version, 8);
    assert.equal(saveB.previous, saveA.commit);

    // Lost acknowledgement duplicate retry returns exact same receipt.
    const retryB = await call(mf1, {
      op: "save",
      projectId,
      input: {
        design: dB,
        writerGeneration: 1,
        expectedVersion: 7,
        nextVersion: 8,
        expectedCommit: saveA.commit,
        idempotencyKey: "d1-save-b",
      },
    });
    assert.equal(retryB.status, 200);
    assert.deepEqual(retryB.body.saved, saveB);
  } finally {
    await mf1.dispose();
  }

  // Cold restart with a brand-new Miniflare/workerd instance.
  const mf2 = await bootWorker(persistencePath);
  t.after(() => mf2.dispose());

  // Exercise all 5 bad-snapshot categories across cold restart.
  const badSnapshots = [
    {
      expectedCode: "SNAPSHOT_EXPIRED",
      snapshot: createSnapshotCandidate({
        storeId: "shop", projectId, image: "worker-runtime-v2", checkpoint: saveB,
        createdAt: baseNow - 60_000, expiresAt: baseNow - 1,
      }),
    },
    {
      expectedCode: "SNAPSHOT_CORRUPT",
      snapshot: {
        ...createSnapshotCandidate({
          storeId: "shop", projectId, image: "worker-runtime-v2", checkpoint: saveB,
          payload: { ok: true }, createdAt: baseNow, ttlMs: 60_000,
        }),
        payload: { ok: false, tampered: true },
      },
    },
    {
      expectedCode: "SNAPSHOT_STALE",
      snapshot: createSnapshotCandidate({
        storeId: "shop", projectId, image: "worker-runtime-v2", checkpoint: saveA,
        createdAt: baseNow, ttlMs: 60_000,
      }),
    },
    {
      expectedCode: "SNAPSHOT_WRONG_PROJECT",
      snapshot: createSnapshotCandidate({
        storeId: "shop", projectId: "wrong-proj", image: "worker-runtime-v2", checkpoint: saveB,
        createdAt: baseNow, ttlMs: 60_000,
      }),
    },
    {
      expectedCode: "SNAPSHOT_WRONG_IMAGE",
      snapshot: createSnapshotCandidate({
        storeId: "shop", projectId, image: "worker-runtime-v1", checkpoint: saveB,
        createdAt: baseNow, ttlMs: 60_000,
      }),
    },
  ];

  let expectedGen = 1;
  for (const item of badSnapshots) {
    expectedGen++;
    const rec = await call(mf2, {
      op: "recover",
      projectId,
      now: baseNow,
      snapshot: item.snapshot,
    });
    assert.equal(rec.status, 200);
    assert.equal(rec.body.recovered.source, "cold-history");
    assert.equal(rec.body.recovered.snapshotRejection.code, item.expectedCode);
    assert.equal(rec.body.recovered.writerGeneration, expectedGen);
    assert.equal(rec.body.recovered.target.clean, true);
    assert.equal(rec.body.recovered.target.mode, "cold-hydrated");
    assert.equal(rec.body.recovered.target.commit, saveB.commit);
  }

  // Deliberate rollback to Save A (v7): appends linear commit under fresh generation.
  const rolled = await call(mf2, {
    op: "rollback",
    projectId,
    input: { targetCommit: saveA.commit, idempotencyKey: "d1-rollback-a" },
  });
  assert.equal(rolled.status, 200);
  expectedGen++;
  const rollbackReceipt = rolled.body.rolled;
  assert.equal(rollbackReceipt.version, 7);
  assert.equal(rollbackReceipt.writerGeneration, expectedGen);
  assert.equal(rollbackReceipt.previous, saveB.commit);
  assert.equal(rollbackReceipt.restoredFrom, saveA.commit);

  // Rewind attack: stale tab with generation 1 and restored version 7 is REJECTED.
  const staleAttack = await call(mf2, {
    op: "save",
    projectId,
    input: {
      design: dC,
      writerGeneration: 1,
      expectedVersion: 7,
      expectedCommit: rollbackReceipt.commit,
      idempotencyKey: "d1-stale-attack",
    },
  });
  assert.equal(staleAttack.status, 403);
  assert.equal(staleAttack.body.code, "WRITER_GENERATION_RETIRED");

  // Reauthorized client with fresh generation succeeds using prototype-named idempotency key.
  const freshSave = await call(mf2, {
    op: "save",
    projectId,
    input: {
      design: dC,
      writerGeneration: expectedGen,
      expectedVersion: 7,
      expectedCommit: rollbackReceipt.commit,
      idempotencyKey: "constructor",
    },
  });
  assert.equal(freshSave.status, 200);
  assert.equal(freshSave.body.saved.version, 8);
  assert.equal(freshSave.body.saved.writerGeneration, expectedGen);
  assert.equal(freshSave.body.saved.previous, rollbackReceipt.commit);

  // Save dA at v9, then roll back to saveA (v7) even though head content matches dA!
  const saveA9 = await call(mf2, {
    op: "save",
    projectId,
    input: {
      design: dA,
      writerGeneration: expectedGen,
      expectedVersion: 8,
      nextVersion: 9,
      expectedCommit: freshSave.body.saved.commit,
      idempotencyKey: "toString",
    },
  });
  assert.equal(saveA9.status, 200);
  assert.equal(saveA9.body.saved.version, 9);

  const sameContentRb = await call(mf2, {
    op: "rollback",
    projectId,
    input: { targetCommit: saveA.commit, idempotencyKey: "__proto__" },
  });
  assert.equal(sameContentRb.status, 200);
  expectedGen++;
  assert.notEqual(sameContentRb.body.rolled.commit, saveA9.body.saved.commit);
  assert.equal(sameContentRb.body.rolled.previous, saveA9.body.saved.commit);
  assert.equal(sameContentRb.body.rolled.version, 7);
  assert.equal(sameContentRb.body.rolled.writerGeneration, expectedGen);

  // Replaying "__proto__" rollback key returns the exact same receipt cleanly.
  const replayProtoRb = await call(mf2, {
    op: "rollback",
    projectId,
    input: { targetCommit: saveA.commit, idempotencyKey: "__proto__" },
  });
  assert.equal(replayProtoRb.status, 200);
  assert.deepEqual(replayProtoRb.body.rolled, sameContentRb.body.rolled);

  // Revoked actor denied on recover & save.
  await call(mf2, { op: "revoke", targetActor: "jon" });
  const deniedRecover = await call(mf2, { op: "recover", projectId, actorId: "jon" });
  assert.equal(deniedRecover.status, 403);
  assert.equal(deniedRecover.body.error, "Access denied");

  const deniedSave = await call(mf2, {
    op: "save",
    projectId,
    actorId: "jon",
    input: {
      design: dB,
      writerGeneration: expectedGen,
      expectedVersion: 7,
      expectedCommit: sameContentRb.body.rolled.commit,
    },
  });
  assert.equal(deniedSave.status, 403);
  assert.equal(deniedSave.body.error, "Access denied");

  // Tampering media invalidates cold history; recovery fails closed and leaves
  // the last good D1 independent recovery record untouched.
  const beforeTamper = (await call(mf2, { op: "status", projectId })).body.state;
  await call(mf2, { op: "tamper-media", mediaId: "hero-svg", base64: Buffer.from("corrupt").toString("base64") });
  const tamperedRecover = await call(mf2, { op: "recover", projectId });
  assert.equal(tamperedRecover.status, 403);
  assert.equal(tamperedRecover.body.code, "COLD_HISTORY_UNVERIFIABLE");
  const afterTamper = (await call(mf2, { op: "status", projectId })).body.state;
  assert.deepEqual(afterTamper, beforeTamper);
});
