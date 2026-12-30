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
  const [rawStateEntry] = [...stateStorage.rows.values()];
  assert.equal(rawStateEntry.value.latestConfirmed.commit, saveA.commit);
  assert.equal(rawStateEntry.value.latestConfirmed.version, 7);
  assert.equal(Object.keys(rawStateEntry.value.pending).length, 1);
  // Cold history already has commit B (2 commits total).
  assert.equal(git("rev-list", "--count", "--all"), "2");

  // Retrying with the SAME idempotencyKey reconciles and confirms the exact commit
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

test("mandatory Resource authorization blocks omitted bindings, snapshot fast-path, and receipt replays", async () => {
  const { bind, ws, projectId, baseInputs, stateStorage, projectStorage, now } = await fixture();
  const history = projectHistory({ ...baseInputs, projectId });

  // Constructing projectRecovery without storage or resolve fails closed.
  assert.throws(
    () => projectRecovery({
      storeId: "shop",
      projectId,
      history,
      stateStorage,
      authorize: () => true,
    }),
    err => err instanceof RecoveryError && err.code === "INVALID_RESOURCE_BINDING",
  );
  assert.throws(
    () => projectRecovery({
      storeId: "shop",
      projectId,
      history,
      stateStorage,
      authorize: () => true,
      storage: projectStorage,
    }),
    err => err instanceof RecoveryError && err.code === "INVALID_RESOURCE_BINDING",
  );

  let allowResolve = true;
  const editor = bind({ resolve: ref => allowResolve && baseInputs.resolve(ref) });

  const lease = await editor.lease();
  const saveA = await editor.save({
    design: a,
    writerGeneration: lease.writerGeneration,
    expectedVersion: 0,
    nextVersion: 7,
    expectedCommit: null,
    idempotencyKey: "res-save-a",
  });
  const saveB = await editor.save({
    design: b,
    writerGeneration: lease.writerGeneration,
    expectedVersion: 7,
    nextVersion: 8,
    expectedCommit: saveA.commit,
    idempotencyKey: "res-save-b",
  });
  const rbA = await editor.rollback({
    targetCommit: saveA.commit,
    idempotencyKey: "res-rb-a",
  });

  const snapA = createSnapshotCandidate({
    storeId: "shop",
    projectId,
    image: "runtime-v2",
    checkpoint: rbA,
    createdAt: now(),
    ttlMs: 60_000,
  });

  // Revoking Resource visibility (while project edit access stays true) blocks
  // snapshot fast-path recovery, save receipt replay, and rollback receipt replay.
  allowResolve = false;
  let snapshotApplied = false;
  const beforeDenied = await editor.status();
  await assert.rejects(
    editor.recover({
      snapshot: snapA,
      applySnapshot: () => { snapshotApplied = true; },
    }),
    /Resource unavailable/,
  );
  assert.equal(snapshotApplied, false);
  assert.equal((await editor.status()).writerGeneration, beforeDenied.writerGeneration);

  await assert.rejects(
    editor.save({
      design: b,
      writerGeneration: 1,
      expectedVersion: 7,
      nextVersion: 8,
      expectedCommit: saveA.commit,
      idempotencyKey: "res-save-b",
    }),
    /Resource unavailable/,
  );
  await assert.rejects(
    editor.rollback({
      targetCommit: saveA.commit,
      idempotencyKey: "res-rb-a",
    }),
    /Resource unavailable/,
  );

  // Unlinking the Design from the project likewise blocks snapshot fast-path and receipt replay.
  allowResolve = true;
  await ws.remove(projectId, a);
  await assert.rejects(
    editor.recover({
      snapshot: snapA,
      applySnapshot: () => { snapshotApplied = true; },
    }),
    /Resource unavailable/,
  );
  assert.equal(snapshotApplied, false);
  await assert.rejects(
    editor.rollback({
      targetCommit: saveA.commit,
      idempotencyKey: "res-rb-a",
    }),
    /Resource unavailable/,
  );

  // Re-linking restores access cleanly.
  await ws.add(projectId, a);
  const replayed = await editor.rollback({
    targetCommit: saveA.commit,
    idempotencyKey: "res-rb-a",
  });
  assert.deepEqual(replayed, rbA);
});

test("recover fences paused pending advances before retiring a generation so Git never diverges from state", async () => {
  const { bind, git, stateStorage, projectId, now } = await fixture();
  const primary = bind();
  const lease = await primary.lease();
  const saveA = await primary.save({
    design: a,
    writerGeneration: lease.writerGeneration,
    expectedVersion: 0,
    nextVersion: 7,
    expectedCommit: null,
  });

  // Pause staleWriter immediately AFTER persisting its pending reservation in
  // stateStorage and BEFORE staged.advance() executes in Git.
  const pendingPersisted = Promise.withResolvers();
  const releasePausedSave = Promise.withResolvers();
  let pausedOnce = false;

  const pausingStateStorage = {
    getVersioned: key => stateStorage.getVersioned(key),
    async compareAndSet(key, expected, value) {
      const res = await stateStorage.compareAndSet(key, expected, value);
      if (res.applied && !pausedOnce && Object.keys(value.pending ?? {}).length > 0) {
        pausedOnce = true;
        pendingPersisted.resolve();
        await releasePausedSave.promise;
      }
      return res;
    },
  };

  const pausedEditor = bind({ stateStorage: pausingStateStorage });
  const pausedSavePromise = pausedEditor.save({
    design: b,
    writerGeneration: 1,
    expectedVersion: 7,
    nextVersion: 8,
    expectedCommit: saveA.commit,
    idempotencyKey: "paused-before-advance",
  });

  await pendingPersisted.promise;

  // Run recover() WITH a valid snapshot while pausedSave holds pending in stateStorage.
  const snapA = createSnapshotCandidate({
    storeId: "shop",
    projectId,
    image: "runtime-v2",
    checkpoint: saveA,
    createdAt: now(),
    ttlMs: 60_000,
  });
  const recovered = await primary.recover({
    snapshot: snapA,
    applySnapshot: (_snap, checkpoint) => ({ appliedCommit: checkpoint.commit }),
  });
  assert.equal(recovered.source, "snapshot");
  assert.equal(recovered.writerGeneration, 2);
  assert.equal(recovered.checkpoint.version, 7);
  assert.notEqual(recovered.checkpoint.commit, saveA.commit);
  assert.equal(recovered.checkpoint.previous, saveA.commit);
  assert.equal(recovered.target.appliedCommit, recovered.checkpoint.commit);

  // Release paused save: Git rejects its stale update-ref atomically, and save
  // reports WRITER_GENERATION_RETIRED without diverging Git from latestConfirmed.
  releasePausedSave.resolve();
  await assert.rejects(
    pausedSavePromise,
    err => err instanceof RecoveryError && err.code === "WRITER_GENERATION_RETIRED",
  );

  const afterRaceStatus = await primary.status();
  assert.equal(afterRaceStatus.commit, recovered.checkpoint.commit);
  assert.equal(afterRaceStatus.writerGeneration, 2);
  assert.equal(git("rev-list", "--count", "--all"), "2");

  // Subsequent saves under generation 2 and cold recoveries proceed cleanly!
  const nextSave = await primary.save({
    design: c,
    writerGeneration: 2,
    expectedVersion: 7,
    nextVersion: 8,
    expectedCommit: recovered.checkpoint.commit,
    idempotencyKey: "post-fence-save",
  });
  assert.equal(nextSave.version, 8);
  assert.equal(nextSave.previous, recovered.checkpoint.commit);
  assert.equal(git("rev-list", "--count", "--all"), "3");

  const nextRecover = await primary.recover();
  assert.equal(nextRecover.source, "cold-history");
  assert.equal(nextRecover.writerGeneration, 3);
  assert.equal(nextRecover.checkpoint.commit, nextSave.commit);
});

test("reconcilePending resolves advanced rollback and unkeyed save after final CAS failure", async () => {
  const { bind, git, stateStorage } = await fixture();
  const editor = bind();
  const lease = await editor.lease();
  const saveA = await editor.save({
    design: a,
    writerGeneration: lease.writerGeneration,
    expectedVersion: 0,
    nextVersion: 7,
    expectedCommit: null,
  });

  // 1. Unkeyed save advances Git and crashes before final state CAS.
  let unkeyedCasCalls = 0;
  const unkeyedCrashEditor = bind({
    stateStorage: {
      getVersioned: key => stateStorage.getVersioned(key),
      async compareAndSet(key, expected, value) {
        unkeyedCasCalls++;
        if (unkeyedCasCalls === 2) throw new Error("Crash before final save CAS");
        return stateStorage.compareAndSet(key, expected, value);
      },
    },
  });
  await assert.rejects(
    unkeyedCrashEditor.save({
      design: b,
      writerGeneration: 1,
      expectedVersion: 7,
      nextVersion: 8,
      expectedCommit: saveA.commit,
    }),
    /Crash before final save CAS/,
  );

  // Raw independent state still points to saveA, while Git already advanced to B.
  const [rawAfterUnkeyed] = [...stateStorage.rows.values()];
  assert.equal(rawAfterUnkeyed.value.latestConfirmed.commit, saveA.commit);
  assert.equal(git("rev-list", "--count", "--all"), "2");

  // recover() reconciles the advanced unkeyed save instead of failing with head mismatch!
  const recAfterUnkeyed = await editor.recover();
  assert.equal(recAfterUnkeyed.source, "cold-history");
  assert.equal(recAfterUnkeyed.checkpoint.version, 8);
  assert.deepEqual(recAfterUnkeyed.checkpoint.design, b);
  assert.equal(recAfterUnkeyed.writerGeneration, 2);

  // 2. Rollback advances Git and crashes before final state CAS.
  let rbCasCalls = 0;
  const rbCrashEditor = bind({
    stateStorage: {
      getVersioned: key => stateStorage.getVersioned(key),
      async compareAndSet(key, expected, value) {
        rbCasCalls++;
        if (rbCasCalls === 2) throw new Error("Crash before final rollback CAS");
        return stateStorage.compareAndSet(key, expected, value);
      },
    },
  });
  await assert.rejects(
    rbCrashEditor.rollback({
      targetCommit: saveA.commit,
      idempotencyKey: "rb-crash-key",
    }),
    /Crash before final rollback CAS/,
  );

  const [rawAfterRb] = [...stateStorage.rows.values()];
  assert.equal(rawAfterRb.value.latestConfirmed.commit, recAfterUnkeyed.checkpoint.commit);
  assert.equal(rawAfterRb.value.writerGeneration, 2);
  assert.equal(git("rev-list", "--count", "--all"), "3");

  // Retrying rollback reconciles the advanced rollback commit without creating a duplicate!
  const reconciledRb = await editor.rollback({
    targetCommit: saveA.commit,
    idempotencyKey: "rb-crash-key",
  });
  assert.equal(reconciledRb.version, 7);
  assert.equal(reconciledRb.writerGeneration, 3);
  assert.equal(reconciledRb.restoredFrom, saveA.commit);
  assert.equal(git("rev-list", "--count", "--all"), "3");

  // Subsequent save under generation 3 proceeds cleanly!
  const saveAfterRb = await editor.save({
    design: c,
    writerGeneration: 3,
    expectedVersion: 7,
    nextVersion: 8,
    expectedCommit: reconciledRb.commit,
  });
  assert.equal(saveAfterRb.version, 8);
  assert.equal(saveAfterRb.previous, reconciledRb.commit);
  assert.equal(git("rev-list", "--count", "--all"), "4");
});

test("deliberate rollback appends a new linear audit commit even when target content matches current head", async () => {
  const { bind, git } = await fixture();
  const editor = bind();
  const lease = await editor.lease();

  // Build A(v7) -> B(v8) -> A(v9) so head manifest content equals A(v7).
  const saveA7 = await editor.save({
    design: a,
    writerGeneration: lease.writerGeneration,
    expectedVersion: 0,
    nextVersion: 7,
    expectedCommit: null,
  });
  const saveB8 = await editor.save({
    design: b,
    writerGeneration: 1,
    expectedVersion: 7,
    nextVersion: 8,
    expectedCommit: saveA7.commit,
  });
  const saveA9 = await editor.save({
    design: a,
    writerGeneration: 1,
    expectedVersion: 8,
    nextVersion: 9,
    expectedCommit: saveB8.commit,
  });
  assert.equal(git("rev-list", "--count", "--all"), "3");

  // Roll back to A(v7) even though A(v9) at head has identical manifest bytes.
  const rbToA7 = await editor.rollback({
    targetCommit: saveA7.commit,
    idempotencyKey: "rb-same-content-a7",
  });
  assert.notEqual(rbToA7.commit, saveA9.commit);
  assert.equal(rbToA7.previous, saveA9.commit);
  assert.equal(rbToA7.version, 7);
  assert.equal(rbToA7.writerGeneration, 2);
  assert.equal(rbToA7.restoredFrom, saveA7.commit);
  assert.equal(git("rev-list", "--count", "--all"), "4");
  assert.equal(git("rev-parse", rbToA7.commit + "^"), saveA9.commit);

  // Rolling back to saveA9 proves its recorded version (9) was NOT overwritten!
  const rbToA9 = await editor.rollback({
    targetCommit: saveA9.commit,
    idempotencyKey: "rb-to-a9",
  });
  assert.notEqual(rbToA9.commit, rbToA7.commit);
  assert.equal(rbToA9.previous, rbToA7.commit);
  assert.equal(rbToA9.version, 9);
  assert.equal(rbToA9.writerGeneration, 3);
  assert.equal(git("rev-list", "--count", "--all"), "5");
});

test("prototype property names work safely as idempotency keys on save and rollback", async () => {
  const { bind, git } = await fixture();
  const editor = bind();
  const lease = await editor.lease();

  // Save with "constructor" as idempotencyKey.
  const saveA = await editor.save({
    design: a,
    writerGeneration: lease.writerGeneration,
    expectedVersion: 0,
    nextVersion: 7,
    expectedCommit: null,
    idempotencyKey: "constructor",
  });
  assert.deepEqual(
    await editor.save({
      design: a,
      writerGeneration: 1,
      expectedVersion: 0,
      nextVersion: 7,
      expectedCommit: null,
      idempotencyKey: "constructor",
    }),
    saveA,
  );

  // Save with "toString" as idempotencyKey.
  const saveB = await editor.save({
    design: b,
    writerGeneration: 1,
    expectedVersion: 7,
    nextVersion: 8,
    expectedCommit: saveA.commit,
    idempotencyKey: "toString",
  });
  assert.deepEqual(
    await editor.save({
      design: b,
      writerGeneration: 1,
      expectedVersion: 7,
      nextVersion: 8,
      expectedCommit: saveA.commit,
      idempotencyKey: "toString",
    }),
    saveB,
  );

  // Rollback with "__proto__" as idempotencyKey.
  const rbA = await editor.rollback({
    targetCommit: saveA.commit,
    idempotencyKey: "__proto__",
  });
  assert.deepEqual(
    await editor.rollback({
      targetCommit: saveA.commit,
      idempotencyKey: "__proto__",
    }),
    rbA,
  );

  // Conflicting reuse of "constructor" and "__proto__" still fails with IDEMPOTENCY_CONFLICT.
  await assert.rejects(
    editor.save({
      design: c,
      writerGeneration: 1,
      expectedVersion: 0,
      nextVersion: 7,
      expectedCommit: null,
      idempotencyKey: "constructor",
    }),
    err => err instanceof RecoveryError && err.code === "IDEMPOTENCY_CONFLICT",
  );
  await assert.rejects(
    editor.rollback({
      targetCommit: saveB.commit,
      idempotencyKey: "__proto__",
    }),
    err => err instanceof RecoveryError && err.code === "IDEMPOTENCY_CONFLICT",
  );

  assert.equal(git("rev-list", "--count", "--all"), "3");
  assert.equal(({}).commit, undefined);
});

test("uncertain advance error retains pending metadata so subsequent recovery reconciles without divergence", async () => {
  const { bind, git, baseInputs, projectId } = await fixture();
  const realHistory = projectHistory({ ...baseInputs, projectId });
  const editor = bind({ history: realHistory });
  const lease = await editor.lease();
  const saveA = await editor.save({
    design: a,
    writerGeneration: lease.writerGeneration,
    expectedVersion: 0,
    nextVersion: 7,
    expectedCommit: null,
  });

  // Simulate an uncertain transport drop AFTER Git actually updated the branch.
  const flakyHistory = {
    head: () => realHistory.head(),
    open: commit => realHistory.open(commit),
    async save(ref, expected, opts) {
      await realHistory.save(ref, expected, opts);
      throw new Error("Simulated transport timeout after push");
    },
  };
  const flakyEditor = bind({ history: flakyHistory });
  await assert.rejects(
    flakyEditor.save({
      design: b,
      writerGeneration: 1,
      expectedVersion: 7,
      nextVersion: 8,
      expectedCommit: saveA.commit,
    }),
    /Simulated transport timeout/,
  );

  // Git has 2 commits; subsequent recover() reconciles pending commit B cleanly!
  assert.equal(git("rev-list", "--count", "--all"), "2");
  const recovered = await editor.recover();
  assert.equal(recovered.source, "cold-history");
  assert.equal(recovered.checkpoint.version, 8);
  assert.deepEqual(recovered.checkpoint.design, b);
  assert.equal(recovered.writerGeneration, 2);
});

test("status and lease redact latestConfirmed when Design access is revoked or Design is unlinked", async () => {
  const { bind, ws, projectId, baseInputs } = await fixture();
  let allowResolve = true;
  const editor = bind({ resolve: ref => allowResolve && baseInputs.resolve(ref) });

  const initialLease = await editor.lease();
  assert.equal(initialLease.latestConfirmed, null);
  assert.equal(initialLease.latestConfirmedAccessible, true);

  const saveA = await editor.save({
    design: a,
    writerGeneration: initialLease.writerGeneration,
    expectedVersion: 0,
    nextVersion: 7,
    expectedCommit: null,
    idempotencyKey: "private-receipt-key-a",
  });

  // While accessible, status() and lease() expose latestConfirmed.
  const openStatus = await editor.status();
  const openLease = await editor.lease();
  assert.equal(openStatus.latestConfirmedAccessible, true);
  assert.deepEqual(openStatus.latestConfirmed, saveA);
  assert.equal(openLease.latestConfirmedAccessible, true);
  assert.deepEqual(openLease.latestConfirmed, saveA);

  const assertRedacted = snapshot => {
    assert.equal(snapshot.writerGeneration, 1);
    assert.equal(snapshot.version, 7);
    assert.equal(snapshot.latestConfirmed, null);
    assert.equal(snapshot.latestConfirmedAccessible, false);
    const serialized = JSON.stringify(snapshot);
    assert.doesNotMatch(serialized, new RegExp(saveA.design.revision));
    assert.doesNotMatch(serialized, new RegExp(saveA.template));
    assert.doesNotMatch(serialized, new RegExp(saveA.digest));
    assert.doesNotMatch(serialized, /private-receipt-key-a/);
  };

  // 1. Revoke Design visibility (resolve returns false while project access stays true).
  allowResolve = false;
  assertRedacted(await editor.status());
  assertRedacted(await editor.lease());

  // 2. Restore resolve, then unlink Design A from the project.
  allowResolve = true;
  await ws.remove(projectId, a);
  assertRedacted(await editor.status());
  assertRedacted(await editor.lease());

  // 3. Re-linking restores latestConfirmed visibility cleanly.
  await ws.add(projectId, a);
  const restoredStatus = await editor.status();
  const restoredLease = await editor.lease();
  assert.equal(restoredStatus.latestConfirmedAccessible, true);
  assert.deepEqual(restoredStatus.latestConfirmed, saveA);
  assert.equal(restoredLease.latestConfirmedAccessible, true);
  assert.deepEqual(restoredLease.latestConfirmed, saveA);
});

test("identical-content save with new version and idempotencyKey records new receipt and enforces conflict", async () => {
  const { bind } = await fixture();
  const editor = bind();
  const lease = await editor.lease();

  // Save Design A at generation 1, version 7, key "save-a".
  const saveA7 = await editor.save({
    design: a,
    writerGeneration: lease.writerGeneration,
    expectedVersion: 0,
    nextVersion: 7,
    expectedCommit: null,
    idempotencyKey: "save-a",
  });
  assert.equal(saveA7.version, 7);
  assert.equal(saveA7.idempotencyKey, "save-a");

  // Submit SAME Design A with expectedVersion 7, nextVersion 8, key "save-b".
  const saveA8 = await editor.save({
    design: a,
    writerGeneration: 1,
    expectedVersion: 7,
    nextVersion: 8,
    expectedCommit: saveA7.commit,
    idempotencyKey: "save-b",
  });
  assert.equal(saveA8.version, 8);
  assert.equal(saveA8.idempotencyKey, "save-b");
  assert.equal(saveA8.commit, saveA7.commit);
  assert.equal((await editor.status()).version, 8);

  // Lost-response retry with "save-b" returns the exact version 8 receipt.
  const retryB = await editor.save({
    design: a,
    writerGeneration: 1,
    expectedVersion: 7,
    nextVersion: 8,
    expectedCommit: saveA7.commit,
    idempotencyKey: "save-b",
  });
  assert.deepEqual(retryB, saveA8);

  // Original "save-a" receipt remains intact at version 7.
  const retryA = await editor.save({
    design: a,
    writerGeneration: 1,
    expectedVersion: 0,
    nextVersion: 7,
    expectedCommit: null,
    idempotencyKey: "save-a",
  });
  assert.deepEqual(retryA, saveA7);

  // Reusing "save-b" for a different request throws IDEMPOTENCY_CONFLICT.
  await assert.rejects(
    editor.save({
      design: b,
      writerGeneration: 1,
      expectedVersion: 7,
      nextVersion: 8,
      expectedCommit: saveA7.commit,
      idempotencyKey: "save-b",
    }),
    err => err instanceof RecoveryError && err.code === "IDEMPOTENCY_CONFLICT",
  );
  await assert.rejects(
    editor.save({
      design: a,
      writerGeneration: 1,
      expectedVersion: 8,
      nextVersion: 9,
      expectedCommit: saveA8.commit,
      idempotencyKey: "save-b",
    }),
    err => err instanceof RecoveryError && err.code === "IDEMPOTENCY_CONFLICT",
  );
});
