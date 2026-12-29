import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { workspace } from "../src/index.js";
import { projectHistory } from "../src/history.js";
import {
  RecoveryError,
  createSnapshotCandidate,
  manifestDigest,
  projectRecovery,
  validateSnapshotCandidate,
} from "../src/recovery.js";

const design = revision => ({
  v: 1,
  storeId: "shop",
  owner: "canvas",
  kind: "design",
  id: "home",
  revision,
});

const [a, b, c] = ["r1", "r2", "r3"].map(design);
const templateV1 = "1".repeat(40);
const templateV2 = "2".repeat(40);

function memoryStorage() {
  const rows = new Map();
  return {
    rows,
    async getVersioned(key) {
      const entry = rows.get(key);
      return entry ? { revision: entry.revision, value: structuredClone(entry.value) } : null;
    },
    async compareAndSet(key, expected, value) {
      const current = rows.get(key)?.revision ?? null;
      if (current !== expected) return { applied: false, revision: current };
      const next = crypto.randomUUID();
      rows.set(key, { revision: next, value: structuredClone(value) });
      return { applied: true, revision: next };
    },
  };
}

async function fixture() {
  mkdirSync("runs", { recursive: true });
  const root = mkdtempSync(resolve("runs/recovery-"));
  const directory = join(root, "private.git");
  const git = (...args) => execFileSync("git", ["--git-dir", directory, ...args], { encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "--bare", directory]);

  const projectStorage = memoryStorage();
  const stateStorage = memoryStorage();
  const renders = new Map([
    ["r1", "card-state-v7-alpha"],
    ["r2", "card-state-v8-beta"],
    ["r3", "card-state-v8-gamma"],
  ]);
  const templates = new Map([
    ["r1", templateV1],
    ["r2", templateV2],
    ["r3", templateV2],
  ]);

  let currentTime = 1_700_000_000_000;
  const now = () => currentTime;
  const advanceTime = ms => { currentTime += ms; };

  const baseInputs = {
    storeId: "shop",
    directory,
    storage: projectStorage,
    authorize: () => true,
    resolve: ref => renders.has(ref.revision),
    inspect(ref, _pid, pinned) {
      const bytes = renders.get(ref.revision);
      if (!bytes) return null;
      const expectedTemplate = templates.get(ref.revision);
      if (pinned && pinned !== expectedTemplate) return null;
      return {
        template: pinned ?? expectedTemplate,
        digest: createHash("sha256").update(bytes).digest("hex"),
      };
    },
  };

  const ws = workspace(baseInputs);
  const projectId = await ws.create("Board Recovery");
  for (const ref of [a, b, c]) await ws.add(projectId, ref);

  function bind(overrides = {}) {
    const historyOverrides = { ...baseInputs, projectId, ...overrides };
    const history = overrides.history ?? projectHistory(historyOverrides);
    return projectRecovery({
      storeId: overrides.storeId ?? baseInputs.storeId,
      projectId: overrides.projectId ?? projectId,
      history,
      stateStorage: overrides.stateStorage ?? stateStorage,
      authorize: overrides.authorize ?? baseInputs.authorize,
      storage: overrides.storage ?? projectStorage,
      resolve: overrides.resolve ?? baseInputs.resolve,
      runtimeImage: overrides.runtimeImage ?? "runtime-v2",
      now: overrides.now ?? now,
      maxSnapshotAgeMs: overrides.maxSnapshotAgeMs,
    });
  }

  return {
    root,
    directory,
    git,
    ws,
    projectId,
    projectStorage,
    stateStorage,
    renders,
    templates,
    baseInputs,
    now,
    advanceTime,
    bind,
  };
}

test("rewind attack: stale generation submitting restored version 7 is rejected while reauthorized writer succeeds", async () => {
  const { bind, git } = await fixture();
  const editor = bind();

  // Initial lease starts at generation 1.
  const initialLease = await editor.lease();
  assert.equal(initialLease.writerGeneration, 1);
  assert.equal(initialLease.version, 0);
  assert.equal(initialLease.commit, null);

  // Save A holds version 7 under generation 1.
  const saveA = await editor.save({
    design: a,
    writerGeneration: 1,
    expectedVersion: 0,
    nextVersion: 7,
    expectedCommit: null,
    idempotencyKey: "save-a",
  });
  assert.equal(saveA.version, 7);
  assert.equal(saveA.writerGeneration, 1);

  // Stale tab captures generation 1 and version 7 at Save A.
  const staleTabLease = {
    writerGeneration: saveA.writerGeneration,
    version: saveA.version,
    commit: saveA.commit,
  };

  // Subsequent move creates Save B at version 8 under generation 1.
  const saveB = await editor.save({
    design: b,
    writerGeneration: 1,
    expectedVersion: 7,
    nextVersion: 8,
    expectedCommit: saveA.commit,
    idempotencyKey: "save-b",
  });
  assert.equal(saveB.version, 8);
  assert.equal(saveB.previous, saveA.commit);

  // Deliberate rollback to Save A restores version counter 7 under a fresh
  // linear revision and strictly monotonic writer generation 2.
  const rolledBack = await editor.rollback({
    targetCommit: saveA.commit,
    idempotencyKey: "rollback-to-a",
  });
  assert.equal(rolledBack.version, 7);
  assert.equal(rolledBack.writerGeneration, 2);
  assert.equal(rolledBack.previous, saveB.commit);
  assert.equal(rolledBack.restoredFrom, saveA.commit);
  assert.deepEqual(rolledBack.design, a);
  assert.equal(rolledBack.template, templateV1);
  assert.equal(git("rev-list", "--count", "--all"), "3");

  // Rewind attack #1: stale tab submits v7 with old generation 1 and old commit A.
  await assert.rejects(
    editor.save({
      design: c,
      writerGeneration: staleTabLease.writerGeneration,
      expectedVersion: staleTabLease.version, // matches restored version 7!
      expectedCommit: staleTabLease.commit,
      idempotencyKey: "stale-attack-1",
    }),
    err => err instanceof RecoveryError && err.code === "WRITER_GENERATION_RETIRED",
  );

  // Rewind attack #2: even if the stale tab learned the new head commit,
  // presenting retired generation 1 with matching version 7 is STILL rejected.
  await assert.rejects(
    editor.save({
      design: c,
      writerGeneration: 1,
      expectedVersion: 7,
      expectedCommit: rolledBack.commit,
      idempotencyKey: "stale-attack-2",
    }),
    err => err instanceof RecoveryError && err.code === "WRITER_GENERATION_RETIRED",
  );

  // Cold history was not touched by either stale write.
  assert.equal(git("rev-list", "--count", "--all"), "3");

  // Freshly reauthorized client reads the new generation 2 and succeeds.
  const freshLease = await editor.lease();
  assert.equal(freshLease.writerGeneration, 2);
  assert.equal(freshLease.version, 7);
  assert.equal(freshLease.commit, rolledBack.commit);

  const saveC = await editor.save({
    design: c,
    writerGeneration: freshLease.writerGeneration,
    expectedVersion: freshLease.version,
    expectedCommit: freshLease.commit,
    idempotencyKey: "save-c",
  });
  assert.equal(saveC.version, 8);
  assert.equal(saveC.writerGeneration, 2);
  assert.equal(saveC.previous, rolledBack.commit);
  assert.equal(git("rev-list", "--count", "--all"), "4");
  assert.equal(git("rev-parse", saveC.commit + "^"), rolledBack.commit);
  assert.equal(git("rev-parse", rolledBack.commit + "^"), saveB.commit);
  assert.equal(git("rev-parse", saveB.commit + "^"), saveA.commit);
});

test("two active writers racing across a restore: retired writer is fenced before cold commit while current generation commits", async () => {
  const { bind, git, baseInputs } = await fixture();
  const primary = bind();
  const lease = await primary.lease();
  const saveA = await primary.save({
    design: a,
    writerGeneration: lease.writerGeneration,
    expectedVersion: 0,
    nextVersion: 7,
    expectedCommit: null,
  });

  // Hold staleWriter mid-flight inside inspect() (after initial check, right before
  // staging/beforeAdvance) while a cold recovery bumps generation 1 -> 2.
  const reachedInspect = Promise.withResolvers();
  const releaseStale = Promise.withResolvers();

  const staleWriter = bind({
    inspect: async (ref, pid, pinned) => {
      if (!pinned && ref.revision === "r2") {
        reachedInspect.resolve();
        await releaseStale.promise;
      }
      return baseInputs.inspect(ref, pid, pinned);
    },
  });

  const stalePromise = staleWriter.save({
    design: b,
    writerGeneration: 1,
    expectedVersion: 7,
    expectedCommit: saveA.commit,
    idempotencyKey: "race-stale",
  });

  await reachedInspect.promise;

  // Recovery runs concurrently, retiring generation 1 and assigning generation 2.
  const recovered = await primary.recover();
  assert.equal(recovered.source, "cold-history");
  assert.equal(recovered.writerGeneration, 2);

  // Current-generation writer and released retired writer now race.
  releaseStale.resolve();
  const [staleResult, activeResult] = await Promise.allSettled([
    stalePromise,
    primary.save({
      design: c,
      writerGeneration: recovered.writerGeneration,
      expectedVersion: 7,
      expectedCommit: saveA.commit,
      idempotencyKey: "race-active",
    }),
  ]);

  assert.equal(staleResult.status, "rejected");
  assert.equal(staleResult.reason.code, "WRITER_GENERATION_RETIRED");
  assert.equal(activeResult.status, "fulfilled");
  assert.equal(activeResult.value.writerGeneration, 2);
  assert.equal(activeResult.value.version, 8);
  assert.deepEqual(activeResult.value.design, c);
  assert.equal(git("rev-list", "--count", "--all"), "2");

  // Two active writers racing at the same active generation: only one wins.
  const [r1, r2] = await Promise.allSettled([
    primary.save({
      design: a,
      writerGeneration: 2,
      expectedVersion: 8,
      expectedCommit: activeResult.value.commit,
      idempotencyKey: "same-gen-1",
    }),
    primary.save({
      design: b,
      writerGeneration: 2,
      expectedVersion: 8,
      expectedCommit: activeResult.value.commit,
      idempotencyKey: "same-gen-2",
    }),
  ]);
  const wins = [r1, r2].filter(r => r.status === "fulfilled");
  const losses = [r1, r2].filter(r => r.status === "rejected");
  assert.equal(wins.length, 1);
  assert.equal(losses.length, 1);
  assert.equal(git("rev-list", "--count", "--all"), "3");
});

test("all 5 bad snapshot cases are rejected and recovered cleanly from verified cold history into an empty target", async () => {
  const { bind, projectId, now, advanceTime, root } = await fixture();
  const editor = bind({ runtimeImage: "runtime-v2" });

  const initial = await editor.lease();
  const saveA = await editor.save({
    design: a,
    writerGeneration: initial.writerGeneration,
    expectedVersion: 0,
    nextVersion: 7,
    expectedCommit: null,
  });
  const saveB = await editor.save({
    design: b,
    writerGeneration: initial.writerGeneration,
    expectedVersion: 7,
    nextVersion: 8,
    expectedCommit: saveA.commit,
  });

  const goodPayload = { revision: "r2", cards: [{ id: "card-1", version: 8 }] };
  const makeGoodSnapshot = () => createSnapshotCandidate({
    storeId: "shop",
    projectId,
    image: "runtime-v2",
    checkpoint: saveB,
    payload: goodPayload,
    createdAt: now(),
    ttlMs: 60_000,
  });

  const cases = [
    {
      name: "expired",
      expectedCode: "SNAPSHOT_EXPIRED",
      build: () => createSnapshotCandidate({
        storeId: "shop",
        projectId,
        image: "runtime-v2",
        checkpoint: saveB,
        payload: goodPayload,
        createdAt: now() - 120_000,
        expiresAt: now() - 1,
      }),
    },
    {
      name: "corrupt-payload-digest",
      expectedCode: "SNAPSHOT_CORRUPT",
      build: () => ({
        ...makeGoodSnapshot(),
        payload: { revision: "r2", cards: [{ id: "card-1", version: 999, tampered: true }] },
      }),
    },
    {
      name: "corrupt-manifest-mismatch",
      expectedCode: "SNAPSHOT_CORRUPT",
      build: () => ({
        ...makeGoodSnapshot(),
        manifestDigest: "f".repeat(64),
      }),
    },
    {
      name: "corrupt-malformed",
      expectedCode: "SNAPSHOT_CORRUPT",
      build: () => ({ v: 99, broken: true }),
    },
    {
      name: "stale-behind-latest-save",
      expectedCode: "SNAPSHOT_STALE",
      build: () => createSnapshotCandidate({
        storeId: "shop",
        projectId,
        image: "runtime-v2",
        checkpoint: saveA,
        payload: { revision: "r1", cards: [{ id: "card-1", version: 7 }] },
        createdAt: now(),
        ttlMs: 60_000,
      }),
    },
    {
      name: "wrong-project",
      expectedCode: "SNAPSHOT_WRONG_PROJECT",
      build: () => createSnapshotCandidate({
        storeId: "shop",
        projectId: "other-project",
        image: "runtime-v2",
        checkpoint: saveB,
        payload: goodPayload,
        createdAt: now(),
        ttlMs: 60_000,
      }),
    },
    {
      name: "wrong-store",
      expectedCode: "SNAPSHOT_WRONG_STORE",
      build: () => createSnapshotCandidate({
        storeId: "other-store",
        projectId,
        image: "runtime-v2",
        checkpoint: saveB,
        payload: goodPayload,
        createdAt: now(),
        ttlMs: 60_000,
      }),
    },
    {
      name: "wrong-image",
      expectedCode: "SNAPSHOT_WRONG_IMAGE",
      build: () => createSnapshotCandidate({
        storeId: "shop",
        projectId,
        image: "runtime-v1-legacy",
        checkpoint: saveB,
        payload: goodPayload,
        createdAt: now(),
        ttlMs: 60_000,
      }),
    },
  ];

  let expectedGeneration = 1;
  for (const item of cases) {
    expectedGeneration++;
    let emptyTargetCreated = false;
    let snapshotApplied = false;

    const recovered = await editor.recover({
      snapshot: item.build(),
      applySnapshot: () => { snapshotApplied = true; },
      createEmptyTarget: () => {
        emptyTargetCreated = true;
        const dir = mkdtempSync(join(root, `clean-${item.name}-`));
        assert.deepEqual(readdirSync(dir), []);
        return dir;
      },
      materialize: (checkpoint, targetDir) => {
        assert.equal(readdirSync(targetDir).length, 0);
        const manifestFile = join(targetDir, "restored.json");
        writeFileSync(manifestFile, JSON.stringify({
          commit: checkpoint.commit,
          version: checkpoint.version,
          revision: checkpoint.design.revision,
          digest: checkpoint.digest,
        }));
        return { targetDir, manifestFile };
      },
    });

    assert.equal(snapshotApplied, false, `${item.name}: bad snapshot must never be applied`);
    assert.equal(emptyTargetCreated, true, `${item.name}: cold fallback must create empty target`);
    assert.equal(recovered.source, "cold-history", `${item.name}: must fall back to cold-history`);
    assert.equal(recovered.snapshotRejection?.code, item.expectedCode, `${item.name}: expected ${item.expectedCode}`);
    assert.equal(recovered.writerGeneration, expectedGeneration);
    assert.equal(recovered.checkpoint.commit, saveB.commit);
    assert.equal(recovered.checkpoint.version, 8);
    assert.equal(existsSync(recovered.target.manifestFile), true);
    const hydrated = JSON.parse(readFileSync(recovered.target.manifestFile, "utf8"));
    assert.deepEqual(hydrated, {
      commit: saveB.commit,
      version: 8,
      revision: "r2",
      digest: saveB.digest,
    });
  }

  // Valid snapshot succeeds on fast-resume path and still bumps writerGeneration.
  const validSnapshot = makeGoodSnapshot();
  const validation = await validateSnapshotCandidate(validSnapshot, {
    storeId: "shop",
    projectId,
    runtimeImage: "runtime-v2",
    now,
    latestConfirmed: saveB,
    writerGeneration: expectedGeneration,
  });
  assert.equal(validation.ok, true);

  let coldFallbackCalled = false;
  const fastResumed = await editor.recover({
    snapshot: validSnapshot,
    applySnapshot: (snap, checkpoint) => ({ fastPath: true, commit: checkpoint.commit, payload: snap.payload }),
    createEmptyTarget: () => { coldFallbackCalled = true; },
  });
  assert.equal(coldFallbackCalled, false);
  assert.equal(fastResumed.source, "snapshot");
  assert.equal(fastResumed.snapshotRejection, null);
  assert.equal(fastResumed.writerGeneration, expectedGeneration + 1);
  assert.equal(fastResumed.target.fastPath, true);
  assert.deepEqual(fastResumed.target.payload, goodPayload);

  // Advancing clock past TTL causes the previously valid snapshot to expire.
  advanceTime(60_001);
  const expiredNow = await editor.recover({ snapshot: validSnapshot });
  assert.equal(expiredNow.source, "cold-history");
  assert.equal(expiredNow.snapshotRejection.code, "SNAPSHOT_EXPIRED");
  assert.equal(expiredNow.writerGeneration, expectedGeneration + 2);
});

test("incomplete, tampered, or missing cold history fails closed without overwriting last good independent record", async () => {
  const { bind, projectId, renders, root, now } = await fixture();
  const editor = bind();

  // Case 1: Bad snapshot with no confirmed save ever -> never seed empty state silently.
  const orphanSnapshot = createSnapshotCandidate({
    storeId: "shop",
    projectId,
    image: "runtime-v2",
    checkpoint: {
      commit: "a".repeat(40),
      projectId,
      design: a,
      template: templateV1,
      digest: "b".repeat(64),
      version: 1,
    },
    createdAt: now(),
    ttlMs: 60_000,
  });
  let materializedEmpty = false;
  await assert.rejects(
    editor.recover({
      snapshot: orphanSnapshot,
      materialize: () => { materializedEmpty = true; },
    }),
    err => err instanceof RecoveryError && err.code === "COLD_HISTORY_INCOMPLETE",
  );
  assert.equal(materializedEmpty, false);

  // Now create a confirmed Save A.
  const lease = await editor.lease();
  const saveA = await editor.save({
    design: a,
    writerGeneration: lease.writerGeneration,
    expectedVersion: 0,
    nextVersion: 7,
    expectedCommit: null,
  });
  const beforeFailure = await editor.status();

  // Case 2: Cold history missing (empty bare repo substituted).
  const emptyRepo = join(root, "empty.git");
  execFileSync("git", ["init", "-q", "--bare", emptyRepo]);
  const missingHistoryEditor = bind({ directory: emptyRepo });
  await assert.rejects(
    missingHistoryEditor.recover(),
    err => err instanceof RecoveryError && err.code === "COLD_HISTORY_INCOMPLETE" && err.message.includes(saveA.commit),
  );
  assert.deepEqual(await editor.status(), beforeFailure);

  // Case 3: Cold history media/render bytes tampered -> fails closed with actionable error.
  renders.set("r1", "corrupted-bytes");
  await assert.rejects(
    editor.recover(),
    err => err instanceof RecoveryError && err.code === "COLD_HISTORY_UNVERIFIABLE" && err.message.includes(saveA.commit),
  );
  assert.deepEqual(await editor.status(), beforeFailure);

  // Case 4: Cold history head diverged from latestConfirmed -> fails closed.
  renders.set("r1", "card-state-v7-alpha");
  const divergedEditor = bind({
    history: {
      head: async () => "c".repeat(40),
      open: async () => { throw new Error("should not open diverged head"); },
      save: async () => { throw new Error("unused"); },
    },
  });
  await assert.rejects(
    divergedEditor.recover(),
    err => err instanceof RecoveryError && err.code === "COLD_HISTORY_MISMATCH",
  );
  assert.deepEqual(await editor.status(), beforeFailure);

  // Once healthy cold history is back, recovery succeeds cleanly and bumps generation.
  const healed = await editor.recover();
  assert.equal(healed.source, "cold-history");
  assert.equal(healed.writerGeneration, beforeFailure.writerGeneration + 1);
  assert.equal(healed.checkpoint.commit, saveA.commit);
});

test("interrupted save, lost response, and duplicate retry never acknowledge partial state or create duplicates", async () => {
  const { bind, git, stateStorage, baseInputs } = await fixture();
  const editor = bind();
  const lease = await editor.lease();
  const saveA = await editor.save({
    design: a,
    writerGeneration: lease.writerGeneration,
    expectedVersion: 0,
    nextVersion: 7,
    expectedCommit: null,
    idempotencyKey: "key-a",
  });

  // 1. Interrupted save before advance (inspect throws): nothing acknowledged, no duplicate commit.
  const failingInspect = bind({
    inspect: async (ref, pid, pinned) => {
      if (!pinned && ref.revision === "r2") throw new Error("Storage timeout mid-capture");
      return baseInputs.inspect(ref, pid, pinned);
    },
  });
  await assert.rejects(
    failingInspect.save({
      design: b,
      writerGeneration: 1,
      expectedVersion: 7,
      expectedCommit: saveA.commit,
      idempotencyKey: "key-interrupted",
    }),
    /Storage timeout/,
  );
  assert.equal((await editor.status()).commit, saveA.commit);
  assert.equal(git("rev-list", "--count", "--all"), "1");

  // 2. Crash RIGHT AFTER cold-history advance and BEFORE finalization CAS:
  //    First CAS writes `pending` fence (succeeds); Git advance succeeds;
  //    second CAS (finalization) fails with simulated crash.
  let casCalls = 0;
  const crashingStateStorage = {
    getVersioned: key => stateStorage.getVersioned(key),
    async compareAndSet(key, expected, value) {
      casCalls++;
      if (casCalls === 2) {
        throw new Error("Simulated crash after Git push before confirmation");
      }
      return stateStorage.compareAndSet(key, expected, value);
    },
  };
  const crashEditor = bind({ stateStorage: crashingStateStorage });
  await assert.rejects(
    crashEditor.save({
      design: b,
      writerGeneration: 1,
      expectedVersion: 7,
      nextVersion: 8,
      expectedCommit: saveA.commit,
      idempotencyKey: "key-crash-after-push",
    }),
    /Simulated crash/,
  );

  // Partial/unconfirmed save was NOT acknowledged in latestConfirmed!
  const midStatus = await editor.status();
  assert.equal(midStatus.commit, saveA.commit);
  assert.equal(midStatus.version, 7);
  // Cold history already has commit B (2 commits total).
  assert.equal(git("rev-list", "--count", "--all"), "2");

  // Retrying with the SAME idempotencyKey recovers and confirms the exact commit
  // WITHOUT creating a duplicate checkpoint!
  const recoveredSaveB = await editor.save({
    design: b,
    writerGeneration: 1,
    expectedVersion: 7,
    nextVersion: 8,
    expectedCommit: saveA.commit,
    idempotencyKey: "key-crash-after-push",
  });
  assert.equal(recoveredSaveB.version, 8);
  assert.equal(recoveredSaveB.previous, saveA.commit);
  assert.equal(git("rev-list", "--count", "--all"), "2");
  assert.equal((await editor.status()).commit, recoveredSaveB.commit);

  // 3. Lost response AFTER confirmation: duplicate retry returns the exact same receipt.
  const duplicateRetry = await editor.save({
    design: b,
    writerGeneration: 1,
    expectedVersion: 7,
    nextVersion: 8,
    expectedCommit: saveA.commit,
    idempotencyKey: "key-crash-after-push",
  });
  assert.deepEqual(duplicateRetry, recoveredSaveB);
  assert.equal(git("rev-list", "--count", "--all"), "2");

  // 4. Reusing a confirmed idempotency key with different intent fails closed.
  await assert.rejects(
    editor.save({
      design: c,
      writerGeneration: 1,
      expectedVersion: 7,
      nextVersion: 8,
      expectedCommit: saveA.commit,
      idempotencyKey: "key-crash-after-push",
    }),
    err => err instanceof RecoveryError && err.code === "IDEMPOTENCY_CONFLICT",
  );
});

test("revoked editor and unlinked resource are denied on reopen, recover, rollback, save and retry", async () => {
  const { bind, ws, projectId, now } = await fixture();
  let allowed = true;
  const editor = bind({ authorize: () => allowed });

  const lease = await editor.lease();
  const saveA = await editor.save({
    design: a,
    writerGeneration: lease.writerGeneration,
    expectedVersion: 0,
    nextVersion: 7,
    expectedCommit: null,
    idempotencyKey: "auth-save-a",
  });
  const saveB = await editor.save({
    design: b,
    writerGeneration: lease.writerGeneration,
    expectedVersion: 7,
    nextVersion: 8,
    expectedCommit: saveA.commit,
    idempotencyKey: "auth-save-b",
  });
  const snap = createSnapshotCandidate({
    storeId: "shop",
    projectId,
    image: "runtime-v2",
    checkpoint: saveB,
    createdAt: now(),
    ttlMs: 60_000,
  });

  // Revoke editor access.
  allowed = false;

  await assert.rejects(editor.status(), /Access denied/);
  await assert.rejects(editor.lease(), /Access denied/);
  await assert.rejects(editor.open(), /Access denied/);
  await assert.rejects(editor.recover(), /Access denied/);
  await assert.rejects(editor.recover({ snapshot: snap }), /Access denied/);
  await assert.rejects(editor.rollback({ targetCommit: saveA.commit }), /Access denied/);
  await assert.rejects(
    editor.save({
      design: c,
      writerGeneration: 1,
      expectedVersion: 8,
      expectedCommit: saveB.commit,
    }),
    /Access denied/,
  );
  // Even retrying an already-confirmed idempotency key is denied once revoked!
  await assert.rejects(
    editor.save({
      design: b,
      writerGeneration: 1,
      expectedVersion: 7,
      nextVersion: 8,
      expectedCommit: saveA.commit,
      idempotencyKey: "auth-save-b",
    }),
    /Access denied/,
  );

  // Restore editor access, but unlink design B from project: snapshot fast-path and cold recover deny it.
  allowed = true;
  await ws.remove(projectId, b);
  await assert.rejects(editor.recover({ snapshot: snap }), /Resource unavailable/);
  await assert.rejects(editor.recover(), /Resource unavailable/);

  // Re-link design B: recovery succeeds again and bumps generation.
  await ws.add(projectId, b);
  const ok = await editor.recover({ snapshot: snap });
  assert.equal(ok.source, "snapshot");
  assert.equal(ok.writerGeneration, 2);
  assert.equal(manifestDigest(ok.checkpoint), saveB.manifestDigest);
});
