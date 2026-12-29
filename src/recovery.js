import { createHash } from "node:crypto";
import { resource, workspace } from "./index.js";

const MAX_RECEIPTS = 64;
const MAX_COMMIT_VERSIONS = 256;

export class RecoveryError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = "RecoveryError";
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isIdentifier(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

function isIdempotencyKey(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value);
}

function isOid(value) {
  return typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value) && !/^0+$/.test(value);
}

function isSha256(value) {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function parseTimestamp(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function canonicalize(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) out[key] = canonicalize(value[key]);
  }
  return out;
}

function sha256Hex(value) {
  const hash = createHash("sha256");
  if (typeof value === "string" || value instanceof Uint8Array) {
    hash.update(value);
  } else {
    hash.update(JSON.stringify(canonicalize(value)));
  }
  return hash.digest("hex");
}

function sameDesign(a, b) {
  return isPlainObject(a) && isPlainObject(b) &&
    a.v === b.v &&
    a.storeId === b.storeId &&
    a.owner === b.owner &&
    a.kind === b.kind &&
    a.id === b.id &&
    a.revision === b.revision;
}

export function manifestDigest(record) {
  if (!isPlainObject(record) || !isIdentifier(record.projectId) || !isOid(record.template) || !isSha256(record.digest)) {
    throw new RecoveryError("MANIFEST_INVALID", "Checkpoint manifest is invalid.");
  }
  const canonical = {
    v: 1,
    projectId: record.projectId,
    design: {
      v: record.design.v,
      storeId: record.design.storeId,
      owner: record.design.owner,
      kind: record.design.kind,
      id: record.design.id,
      revision: record.design.revision,
    },
    template: record.template,
    digest: record.digest,
  };
  return sha256Hex(JSON.stringify(canonical));
}

function computePayloadDigest(payload) {
  if (typeof payload === "string" || payload instanceof Uint8Array) {
    return sha256Hex(payload);
  }
  return sha256Hex(canonicalize(payload));
}

export function createSnapshotCandidate({
  storeId,
  projectId,
  image,
  checkpoint,
  payload,
  createdAt = Date.now(),
  ttlMs = 300_000,
  expiresAt,
}) {
  if (!isIdentifier(storeId) || !isIdentifier(projectId)) {
    throw new RecoveryError("INVALID_SCOPE", "Invalid storeId or projectId for snapshot candidate.");
  }
  if (typeof image !== "string" || !image.trim()) {
    throw new RecoveryError("INVALID_IMAGE", "Snapshot runtime image identifier is required.");
  }
  if (!isPlainObject(checkpoint) || !isOid(checkpoint.commit) || !isSha256(checkpoint.digest)) {
    throw new RecoveryError("MANIFEST_INVALID", "Snapshot checkpoint is invalid.");
  }
  if (!Number.isSafeInteger(checkpoint.version) || checkpoint.version < 1) {
    throw new RecoveryError("MANIFEST_INVALID", "Snapshot checkpoint version must be a positive integer.");
  }
  const created = parseTimestamp(createdAt);
  const expires = expiresAt === undefined ? (created === null ? null : created + ttlMs) : parseTimestamp(expiresAt);
  if (created === null || expires === null || expires < created) {
    throw new RecoveryError("INVALID_TIMESTAMP", "Snapshot timestamps are invalid.");
  }
  const mDigest = checkpoint.manifestDigest ?? manifestDigest({ ...checkpoint, projectId });
  const candidate = {
    v: 1,
    storeId,
    projectId,
    image,
    commit: checkpoint.commit,
    manifestDigest: mDigest,
    digest: checkpoint.digest,
    version: checkpoint.version,
    createdAt: created,
    expiresAt: expires,
  };
  if (checkpoint.writerGeneration !== undefined) {
    candidate.writerGeneration = checkpoint.writerGeneration;
  }
  if (payload !== undefined) {
    candidate.payloadDigest = computePayloadDigest(payload);
    candidate.payload = payload;
  }
  return candidate;
}

export async function validateSnapshotCandidate(snapshot, context) {
  const {
    storeId,
    projectId,
    runtimeImage,
    compatibleImages,
    isCompatibleImage,
    now = () => Date.now(),
    maxSnapshotAgeMs,
    latestConfirmed = null,
    writerGeneration,
    verifySnapshot,
  } = context ?? {};

  if (!isPlainObject(snapshot) || snapshot.v !== 1) {
    return {
      ok: false,
      code: "SNAPSHOT_CORRUPT",
      reason: "corrupt",
      message: "Snapshot candidate is malformed or uses an unsupported schema version.",
    };
  }

  if (!isIdentifier(snapshot.storeId)) {
    return {
      ok: false,
      code: "SNAPSHOT_CORRUPT",
      reason: "corrupt",
      message: "Snapshot candidate has an invalid store identifier.",
    };
  }
  if (snapshot.storeId !== storeId) {
    return {
      ok: false,
      code: "SNAPSHOT_WRONG_STORE",
      reason: "wrong-store",
      message: `Snapshot belongs to store '${snapshot.storeId}', expected '${storeId}'.`,
    };
  }

  if (!isIdentifier(snapshot.projectId)) {
    return {
      ok: false,
      code: "SNAPSHOT_CORRUPT",
      reason: "corrupt",
      message: "Snapshot candidate has an invalid project identifier.",
    };
  }
  if (snapshot.projectId !== projectId) {
    return {
      ok: false,
      code: "SNAPSHOT_WRONG_PROJECT",
      reason: "wrong-project",
      message: `Snapshot belongs to project '${snapshot.projectId}', expected '${projectId}'.`,
    };
  }

  if (typeof snapshot.image !== "string" || !snapshot.image.trim()) {
    return {
      ok: false,
      code: "SNAPSHOT_CORRUPT",
      reason: "corrupt",
      message: "Snapshot candidate is missing a runtime image identifier.",
    };
  }
  let imageCompatible = true;
  if (typeof isCompatibleImage === "function") {
    imageCompatible = Boolean(await isCompatibleImage(snapshot.image));
  } else if (Array.isArray(compatibleImages)) {
    imageCompatible = compatibleImages.includes(snapshot.image);
  } else if (runtimeImage !== undefined) {
    imageCompatible = snapshot.image === runtimeImage;
  }
  if (!imageCompatible) {
    return {
      ok: false,
      code: "SNAPSHOT_WRONG_IMAGE",
      reason: "wrong-image",
      message: `Snapshot image '${snapshot.image}' is incompatible with active runtime '${runtimeImage ?? "configured"}'.`,
    };
  }

  const createdAt = parseTimestamp(snapshot.createdAt);
  const expiresAt = parseTimestamp(snapshot.expiresAt);
  if (createdAt === null || expiresAt === null || expiresAt < createdAt) {
    return {
      ok: false,
      code: "SNAPSHOT_CORRUPT",
      reason: "corrupt",
      message: "Snapshot candidate timestamps are malformed.",
    };
  }
  const currentNow = typeof now === "function" ? now() : now;
  if (expiresAt <= currentNow) {
    return {
      ok: false,
      code: "SNAPSHOT_EXPIRED",
      reason: "expired",
      message: "Snapshot candidate has expired.",
    };
  }
  if (maxSnapshotAgeMs !== undefined && currentNow - createdAt > maxSnapshotAgeMs) {
    return {
      ok: false,
      code: "SNAPSHOT_EXPIRED",
      reason: "expired",
      message: "Snapshot candidate exceeded maximum allowed age.",
    };
  }

  if (
    !isOid(snapshot.commit) ||
    !isSha256(snapshot.manifestDigest) ||
    !isSha256(snapshot.digest) ||
    !Number.isSafeInteger(snapshot.version) ||
    snapshot.version < 1
  ) {
    return {
      ok: false,
      code: "SNAPSHOT_CORRUPT",
      reason: "corrupt",
      message: "Snapshot candidate checkpoint metadata is malformed.",
    };
  }
  if (
    snapshot.writerGeneration !== undefined &&
    (!Number.isSafeInteger(snapshot.writerGeneration) || snapshot.writerGeneration < 1)
  ) {
    return {
      ok: false,
      code: "SNAPSHOT_CORRUPT",
      reason: "corrupt",
      message: "Snapshot candidate writer generation is invalid.",
    };
  }
  if (snapshot.payloadDigest !== undefined && !isSha256(snapshot.payloadDigest)) {
    return {
      ok: false,
      code: "SNAPSHOT_CORRUPT",
      reason: "corrupt",
      message: "Snapshot candidate payload digest is malformed.",
    };
  }
  if (snapshot.payload !== undefined) {
    if (!isSha256(snapshot.payloadDigest)) {
      return {
        ok: false,
        code: "SNAPSHOT_CORRUPT",
        reason: "corrupt",
        message: "Snapshot candidate payload is missing a valid SHA-256 digest.",
      };
    }
    if (computePayloadDigest(snapshot.payload) !== snapshot.payloadDigest) {
      return {
        ok: false,
        code: "SNAPSHOT_CORRUPT",
        reason: "corrupt",
        message: "Snapshot candidate payload digest mismatch.",
      };
    }
  }

  if (!latestConfirmed) {
    return {
      ok: false,
      code: "SNAPSHOT_STALE",
      reason: "stale",
      message: "Snapshot candidate cannot be accepted because no confirmed save exists.",
    };
  }

  if (snapshot.commit !== latestConfirmed.commit) {
    return {
      ok: false,
      code: "SNAPSHOT_STALE",
      reason: "stale",
      message: `Snapshot commit '${snapshot.commit}' does not match latest confirmed save '${latestConfirmed.commit}'.`,
    };
  }

  if (
    snapshot.manifestDigest !== latestConfirmed.manifestDigest ||
    snapshot.digest !== latestConfirmed.digest ||
    snapshot.version !== latestConfirmed.version
  ) {
    return {
      ok: false,
      code: "SNAPSHOT_CORRUPT",
      reason: "corrupt",
      message: "Snapshot metadata or digest disagrees with the independently recorded latest confirmed save.",
    };
  }

  if (
    snapshot.writerGeneration !== undefined &&
    writerGeneration !== undefined &&
    snapshot.writerGeneration > writerGeneration
  ) {
    return {
      ok: false,
      code: "SNAPSHOT_CORRUPT",
      reason: "corrupt",
      message: "Snapshot writer generation exceeds independently recorded active generation.",
    };
  }

  if (typeof verifySnapshot === "function") {
    try {
      const verified = await verifySnapshot(snapshot, latestConfirmed);
      if (verified !== true) {
        return {
          ok: false,
          code: "SNAPSHOT_CORRUPT",
          reason: "corrupt",
          message: "Snapshot candidate failed host integrity verification.",
        };
      }
    } catch {
      return {
        ok: false,
        code: "SNAPSHOT_CORRUPT",
        reason: "corrupt",
        message: "Snapshot candidate failed host integrity verification.",
      };
    }
  }

  return { ok: true, manifestDigest: snapshot.manifestDigest };
}

function pruneMap(map, limit, keepKey = null) {
  const entries = Object.entries(map);
  if (entries.length <= limit) return { ...map };
  const trimmed = entries.slice(entries.length - limit);
  const out = Object.fromEntries(trimmed);
  if (keepKey && Object.prototype.hasOwnProperty.call(map, keepKey)) {
    out[keepKey] = map[keepKey];
  }
  return out;
}

function freezeRecord(record) {
  return Object.freeze({ ...record, design: Object.freeze({ ...record.design }) });
}

// Independent external writer-generation & cold/snapshot recovery layer.
// Persists latest confirmed save metadata and strictly monotonic writer
// generations OUTSIDE any restorable preview/snapshot state.
export function projectRecovery(options) {
  const {
    storeId,
    projectId,
    history,
    stateStorage,
    authorize,
    storage,
    resolve,
    runtimeImage,
    maxSnapshotAgeMs,
    now = () => Date.now(),
  } = options ?? {};

  if (!isIdentifier(storeId) || !isIdentifier(projectId)) {
    throw new RecoveryError("INVALID_SCOPE", "Invalid storeId or projectId.");
  }
  if (
    !history ||
    typeof history.head !== "function" ||
    typeof history.open !== "function" ||
    typeof history.save !== "function"
  ) {
    throw new RecoveryError("INVALID_HISTORY", "A valid project history adapter is required.");
  }
  if (
    !stateStorage ||
    typeof stateStorage.getVersioned !== "function" ||
    typeof stateStorage.compareAndSet !== "function"
  ) {
    throw new RecoveryError("INVALID_STATE_STORAGE", "Independent versioned stateStorage is required.");
  }
  if (typeof authorize !== "function") {
    throw new RecoveryError("INVALID_AUTHORIZE", "Authorization callback is required.");
  }

  const stateKey = "recovery-" + sha256Hex(JSON.stringify([storeId, projectId]));
  const projects = storage && resolve ? workspace({ storeId, storage, authorize, resolve }) : null;

  async function access(action) {
    if (await authorize(action, projectId) !== true) {
      throw new Error("Access denied");
    }
  }

  function emptyState() {
    return {
      v: 1,
      storeId,
      projectId,
      writerGeneration: 0,
      latestConfirmed: null,
      pending: null,
      commitVersions: {},
      receipts: {},
    };
  }

  async function readState() {
    const row = await stateStorage.getVersioned(stateKey);
    if (!row) {
      return { revision: null, value: emptyState() };
    }
    const val = row.value;
    if (
      !isPlainObject(val) ||
      val.v !== 1 ||
      val.storeId !== storeId ||
      val.projectId !== projectId ||
      !Number.isSafeInteger(val.writerGeneration) ||
      val.writerGeneration < 0 ||
      !isPlainObject(val.commitVersions) ||
      !isPlainObject(val.receipts)
    ) {
      throw new RecoveryError("STATE_CORRUPT", "Independent recovery state is corrupted.");
    }
    return { revision: row.revision ?? null, value: structuredClone(val) };
  }

  async function writeState(expectedRevision, nextValue) {
    const result = await stateStorage.compareAndSet(stateKey, expectedRevision, structuredClone(nextValue));
    if (!result || result.applied !== true) {
      return { applied: false, revision: null };
    }
    return { applied: true, revision: result.revision ?? null };
  }

  function formatStatus(val) {
    return Object.freeze({
      writerGeneration: val.writerGeneration,
      version: val.latestConfirmed?.version ?? 0,
      commit: val.latestConfirmed?.commit ?? null,
      latestConfirmed: val.latestConfirmed ? freezeRecord(val.latestConfirmed) : null,
    });
  }

  async function status() {
    await access("view");
    const { value } = await readState();
    return formatStatus(value);
  }

  async function lease() {
    await access("edit");
    for (let attempt = 0; attempt < 3; attempt++) {
      const state = await readState();
      if (state.value.writerGeneration >= 1) {
        return formatStatus(state.value);
      }
      const coldHead = await history.head();
      if (coldHead !== null) {
        throw new RecoveryError(
          "COLD_HISTORY_MISMATCH",
          `Cold history already contains commit '${coldHead}' without an independent recovery record.`,
        );
      }
      const initialized = { ...state.value, writerGeneration: 1 };
      const res = await writeState(state.revision, initialized);
      if (res.applied) {
        return formatStatus(initialized);
      }
    }
    throw new RecoveryError("CONCURRENT_MODIFICATION", "Could not initialize writer generation cleanly.");
  }

  async function open(commit) {
    await access("view");
    return history.open(commit);
  }

  async function verifyConfirmedColdCheckpoint(expectedRecord) {
    let coldHead;
    try {
      coldHead = await history.head();
    } catch (error) {
      if (error.message === "Access denied") throw error;
      throw new RecoveryError(
        "COLD_HISTORY_UNVERIFIABLE",
        `Cold history could not be inspected for confirmed checkpoint '${expectedRecord.commit}': ${error.message}. Last confirmed record preserved.`,
      );
    }

    if (!coldHead) {
      throw new RecoveryError(
        "COLD_HISTORY_INCOMPLETE",
        `Cold history is empty and missing confirmed checkpoint '${expectedRecord.commit}'. Last confirmed record preserved.`,
        { missingCommit: expectedRecord.commit },
      );
    }
    if (coldHead !== expectedRecord.commit) {
      throw new RecoveryError(
        "COLD_HISTORY_MISMATCH",
        `Cold history head '${coldHead}' does not match independently recorded latest confirmed checkpoint '${expectedRecord.commit}'. Last confirmed record preserved.`,
        { coldHead, expectedCommit: expectedRecord.commit },
      );
    }

    let verified;
    try {
      verified = await history.open(expectedRecord.commit);
    } catch (error) {
      if (error.message === "Access denied" || error.message === "Resource unavailable") {
        throw error;
      }
      throw new RecoveryError(
        "COLD_HISTORY_UNVERIFIABLE",
        `Cold history checkpoint '${expectedRecord.commit}' failed verification (${error.message}). Last confirmed record preserved.`,
        { commit: expectedRecord.commit },
      );
    }

    if (!verified || verified.commit !== expectedRecord.commit) {
      throw new RecoveryError(
        "COLD_HISTORY_INCOMPLETE",
        `Cold history checkpoint '${expectedRecord.commit}' could not be loaded. Last confirmed record preserved.`,
        { missingCommit: expectedRecord.commit },
      );
    }

    const actualManifestDigest = manifestDigest(verified);
    if (
      actualManifestDigest !== expectedRecord.manifestDigest ||
      verified.digest !== expectedRecord.digest ||
      verified.template !== expectedRecord.template ||
      !sameDesign(verified.design, expectedRecord.design)
    ) {
      throw new RecoveryError(
        "COLD_HISTORY_MISMATCH",
        `Cold history checkpoint '${expectedRecord.commit}' digest or contents disagree with the independently recorded latest confirmed save. Last confirmed record preserved.`,
        {
          commit: expectedRecord.commit,
          expectedManifestDigest: expectedRecord.manifestDigest,
          actualManifestDigest,
        },
      );
    }

    return { ...verified, manifestDigest: actualManifestDigest };
  }

  async function save(input) {
    if (!isPlainObject(input)) {
      throw new RecoveryError("INVALID_INPUT", "Save input object is required.");
    }
    const {
      design,
      writerGeneration,
      expectedVersion,
      nextVersion: requestedNextVersion,
      expectedCommit,
      idempotencyKey,
    } = input;

    const ref = resource(storeId, design);
    if (ref.kind !== "design") {
      throw new RecoveryError("INVALID_INPUT", "Only Design resources can be saved as checkpoints.");
    }
    if (!Number.isSafeInteger(writerGeneration) || writerGeneration < 1) {
      throw new RecoveryError("WRITER_GENERATION_INVALID", "A valid positive writerGeneration is required.");
    }
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0) {
      throw new RecoveryError("INVALID_VERSION", "expectedVersion must be a non-negative integer.");
    }
    const nextVersion = requestedNextVersion === undefined ? expectedVersion + 1 : requestedNextVersion;
    if (!Number.isSafeInteger(nextVersion) || nextVersion <= expectedVersion) {
      throw new RecoveryError("INVALID_VERSION", "nextVersion must be an integer greater than expectedVersion.");
    }
    if (expectedCommit !== undefined && expectedCommit !== null && !isOid(expectedCommit)) {
      throw new RecoveryError("INVALID_COMMIT", "expectedCommit must be a valid commit OID or null.");
    }
    if (idempotencyKey !== undefined && !isIdempotencyKey(idempotencyKey)) {
      throw new RecoveryError("INVALID_IDEMPOTENCY_KEY", "Invalid idempotencyKey.");
    }

    await access("edit");

    const intentDigest = sha256Hex({
      op: "save",
      design: ref,
      expectedVersion,
      nextVersion,
      expectedCommit: expectedCommit === undefined ? null : expectedCommit,
    });

    const initial = await readState();
    const currentState = initial.value;

    // 1. Idempotent retry recovery (lost acknowledgement after confirmation,
    //    or retry after crash between cold-history advance and finalization).
    if (idempotencyKey !== undefined) {
      const existing = currentState.receipts[idempotencyKey];
      if (existing) {
        if (existing.intentDigest !== intentDigest || existing.writerGeneration !== writerGeneration) {
          throw new RecoveryError(
            "IDEMPOTENCY_CONFLICT",
            `Idempotency key '${idempotencyKey}' was already confirmed with different write parameters.`,
          );
        }
        await access("edit");
        if (projects) await projects.open(projectId, existing.design);
        return freezeRecord(existing);
      }

      const pending = currentState.pending;
      if (pending && pending.idempotencyKey === idempotencyKey) {
        if (pending.intentDigest !== intentDigest || pending.writerGeneration !== writerGeneration) {
          throw new RecoveryError(
            "IDEMPOTENCY_CONFLICT",
            `Idempotency key '${idempotencyKey}' does not match pending write parameters.`,
          );
        }
        if (writerGeneration < currentState.writerGeneration) {
          throw new RecoveryError("WRITER_GENERATION_RETIRED", "Writer generation retired. Reopen the project.");
        }
        if (writerGeneration !== currentState.writerGeneration) {
          throw new RecoveryError("WRITER_GENERATION_INVALID", "Writer generation invalid. Reopen the project.");
        }
        const coldHead = await history.head();
        if (coldHead === pending.commit) {
          const verified = await history.open(pending.commit);
          if (manifestDigest(verified) !== pending.manifestDigest) {
            throw new RecoveryError(
              "COLD_HISTORY_MISMATCH",
              "Pending commit in cold history does not match expected manifest digest.",
            );
          }
          await access("edit");
          const confirmedRecord = {
            projectId,
            commit: verified.commit,
            previous: verified.previous,
            manifestDigest: pending.manifestDigest,
            version: pending.version,
            design: verified.design,
            template: verified.template,
            digest: verified.digest,
            writerGeneration,
            idempotencyKey,
            intentDigest,
            confirmedAt: now(),
          };
          const nextState = {
            ...currentState,
            latestConfirmed: confirmedRecord,
            pending: null,
            commitVersions: pruneMap(
              { ...currentState.commitVersions, [verified.commit]: pending.version },
              MAX_COMMIT_VERSIONS,
              verified.commit,
            ),
            receipts: pruneMap(
              { ...currentState.receipts, [idempotencyKey]: confirmedRecord },
              MAX_RECEIPTS,
            ),
          };
          const finalized = await writeState(initial.revision, nextState);
          if (!finalized.applied) {
            const latest = await readState();
            if (latest.value.receipts[idempotencyKey]?.intentDigest === intentDigest) {
              return freezeRecord(latest.value.receipts[idempotencyKey]);
            }
            if (writerGeneration < latest.value.writerGeneration) {
              throw new RecoveryError("WRITER_GENERATION_RETIRED", "Writer generation retired. Reopen the project.");
            }
            throw new RecoveryError("CONCURRENT_MODIFICATION", "Recovery state changed concurrently.");
          }
          return freezeRecord(confirmedRecord);
        }
      }
    }

    // 2. Enforce writer-generation guard BEFORE version/commit checks.
    //    Even if a rewind restored version N matching expectedVersion, a retired
    //    writerGeneration MUST always be rejected.
    if (currentState.writerGeneration === 0) {
      throw new RecoveryError(
        "WRITER_GENERATION_INVALID",
        "No active writer generation has been initialized. Acquire a lease or recover first.",
      );
    }
    if (writerGeneration < currentState.writerGeneration) {
      throw new RecoveryError("WRITER_GENERATION_RETIRED", "Writer generation retired. Reopen the project.");
    }
    if (writerGeneration > currentState.writerGeneration) {
      throw new RecoveryError("WRITER_GENERATION_INVALID", "Writer generation invalid. Reopen the project.");
    }

    // 3. Enforce version and commit guards against independent latestConfirmed.
    const currentVersion = currentState.latestConfirmed?.version ?? 0;
    const currentCommit = currentState.latestConfirmed?.commit ?? null;
    if (expectedVersion !== currentVersion) {
      throw new RecoveryError("VERSION_CONFLICT", "Version changed. Reopen the project.");
    }
    if (expectedCommit !== undefined && expectedCommit !== currentCommit) {
      throw new RecoveryError("HISTORY_CONFLICT", "History changed. Reopen the project.");
    }

    const coldHead = await history.head();
    if (coldHead !== currentCommit) {
      throw new RecoveryError(
        "HISTORY_CONFLICT",
        "Cold history does not match latest confirmed save. Recover or reopen the project.",
      );
    }

    // 4. Prepare, fence via independent state CAS before advancing cold history,
    //    then finalize confirmation atomically.
    let fencedCommit = null;
    let fencedManifestDigest = null;

    const beforeAdvance = async ({ commit, previous, record }) => {
      await access("edit");
      const fresh = await readState();
      if (writerGeneration < fresh.value.writerGeneration) {
        throw new RecoveryError("WRITER_GENERATION_RETIRED", "Writer generation retired. Reopen the project.");
      }
      if (writerGeneration !== fresh.value.writerGeneration) {
        throw new RecoveryError("WRITER_GENERATION_INVALID", "Writer generation invalid. Reopen the project.");
      }
      if ((fresh.value.latestConfirmed?.version ?? 0) !== expectedVersion) {
        throw new RecoveryError("VERSION_CONFLICT", "Version changed. Reopen the project.");
      }
      if ((fresh.value.latestConfirmed?.commit ?? null) !== currentCommit) {
        throw new RecoveryError("HISTORY_CONFLICT", "History changed. Reopen the project.");
      }
      const mDigest = manifestDigest(record);
      const pendingEntry = {
        op: "save",
        commit,
        previous,
        manifestDigest: mDigest,
        version: nextVersion,
        design: record.design,
        template: record.template,
        digest: record.digest,
        writerGeneration,
        idempotencyKey: idempotencyKey ?? null,
        intentDigest,
      };
      const fenced = await writeState(fresh.revision, { ...fresh.value, pending: pendingEntry });
      if (!fenced.applied) {
        const raced = await readState();
        if (writerGeneration < raced.value.writerGeneration) {
          throw new RecoveryError("WRITER_GENERATION_RETIRED", "Writer generation retired. Reopen the project.");
        }
        throw new RecoveryError("HISTORY_CONFLICT", "History changed. Reopen the project.");
      }
      fencedCommit = commit;
      fencedManifestDigest = mDigest;
    };

    let saved;
    try {
      saved = await history.save(ref, currentCommit, { beforeAdvance });
    } catch (error) {
      // Clear unconfirmed pending fence on abort without touching latestConfirmed.
      if (fencedCommit) {
        try {
          const afterFail = await readState();
          if (
            afterFail.value.writerGeneration === writerGeneration &&
            afterFail.value.pending?.commit === fencedCommit
          ) {
            await writeState(afterFail.revision, { ...afterFail.value, pending: null });
          }
        } catch {
          // Best-effort cleanup only; latestConfirmed remains untouched.
        }
      }
      throw error;
    }

    const mDigest = fencedManifestDigest ?? manifestDigest(saved);
    const confirmedRecord = {
      projectId,
      commit: saved.commit,
      previous: saved.previous,
      manifestDigest: mDigest,
      version: nextVersion,
      design: saved.design,
      template: saved.template,
      digest: saved.digest,
      writerGeneration,
      idempotencyKey: idempotencyKey ?? null,
      intentDigest,
      confirmedAt: now(),
    };

    const postAdvance = await readState();
    if (writerGeneration < postAdvance.value.writerGeneration) {
      throw new RecoveryError("WRITER_GENERATION_RETIRED", "Writer generation retired. Reopen the project.");
    }
    if (writerGeneration !== postAdvance.value.writerGeneration) {
      throw new RecoveryError("WRITER_GENERATION_INVALID", "Writer generation invalid. Reopen the project.");
    }
    if ((postAdvance.value.latestConfirmed?.version ?? 0) !== expectedVersion) {
      throw new RecoveryError("VERSION_CONFLICT", "Version changed. Reopen the project.");
    }
    if ((postAdvance.value.latestConfirmed?.commit ?? null) !== currentCommit) {
      throw new RecoveryError("HISTORY_CONFLICT", "History changed. Reopen the project.");
    }

    const nextReceipts = idempotencyKey === undefined
      ? postAdvance.value.receipts
      : pruneMap({ ...postAdvance.value.receipts, [idempotencyKey]: confirmedRecord }, MAX_RECEIPTS);

    const nextState = {
      ...postAdvance.value,
      latestConfirmed: confirmedRecord,
      pending: null,
      commitVersions: pruneMap(
        { ...postAdvance.value.commitVersions, [saved.commit]: nextVersion },
        MAX_COMMIT_VERSIONS,
        saved.commit,
      ),
      receipts: nextReceipts,
    };

    const finalized = await writeState(postAdvance.revision, nextState);
    if (!finalized.applied) {
      const raced = await readState();
      if (writerGeneration < raced.value.writerGeneration) {
        throw new RecoveryError("WRITER_GENERATION_RETIRED", "Writer generation retired. Reopen the project.");
      }
      throw new RecoveryError("CONCURRENT_MODIFICATION", "Recovery state changed before save confirmation.");
    }

    return freezeRecord(confirmedRecord);
  }

  async function rollback(input) {
    if (!isPlainObject(input)) {
      throw new RecoveryError("INVALID_INPUT", "Rollback input object is required.");
    }
    const { targetCommit, restoredVersion, idempotencyKey } = input;
    if (!isOid(targetCommit)) {
      throw new RecoveryError("INVALID_COMMIT", "A valid targetCommit OID is required for rollback.");
    }
    if (restoredVersion !== undefined && (!Number.isSafeInteger(restoredVersion) || restoredVersion < 1)) {
      throw new RecoveryError("INVALID_VERSION", "restoredVersion must be a positive integer.");
    }
    if (idempotencyKey !== undefined && !isIdempotencyKey(idempotencyKey)) {
      throw new RecoveryError("INVALID_IDEMPOTENCY_KEY", "Invalid idempotencyKey.");
    }

    await access("edit");

    const state = await readState();
    const current = state.value;

    const intentDigest = sha256Hex({
      op: "rollback",
      targetCommit,
      restoredVersion: restoredVersion ?? null,
    });

    if (idempotencyKey !== undefined && current.receipts[idempotencyKey]) {
      const existing = current.receipts[idempotencyKey];
      if (existing.intentDigest !== intentDigest) {
        throw new RecoveryError(
          "IDEMPOTENCY_CONFLICT",
          `Idempotency key '${idempotencyKey}' was already used with different rollback parameters.`,
        );
      }
      await access("edit");
      if (projects) await projects.open(projectId, existing.design);
      return freezeRecord(existing);
    }

    if (!current.latestConfirmed) {
      throw new RecoveryError("COLD_HISTORY_INCOMPLETE", "Cannot roll back because no confirmed save exists.");
    }

    const currentHead = await history.head();
    if (currentHead !== current.latestConfirmed.commit) {
      throw new RecoveryError(
        "COLD_HISTORY_MISMATCH",
        `Cold history head '${currentHead}' disagrees with latest confirmed commit '${current.latestConfirmed.commit}'.`,
      );
    }

    // Verify target ancestor commit in cold history (link, access, template, digest).
    let target;
    try {
      target = await history.open(targetCommit);
    } catch (error) {
      if (error.message === "Access denied" || error.message === "Resource unavailable") {
        throw error;
      }
      throw new RecoveryError(
        "COLD_HISTORY_UNVERIFIABLE",
        `Rollback target checkpoint '${targetCommit}' could not be verified (${error.message}).`,
      );
    }

    const recordedVersion = current.commitVersions[targetCommit];
    let versionToRestore;
    if (restoredVersion !== undefined) {
      if (recordedVersion !== undefined && recordedVersion !== restoredVersion) {
        throw new RecoveryError(
          "VERSION_CONFLICT",
          `Requested restoredVersion (${restoredVersion}) disagrees with recorded version (${recordedVersion}) for '${targetCommit}'.`,
        );
      }
      versionToRestore = restoredVersion;
    } else if (recordedVersion !== undefined) {
      versionToRestore = recordedVersion;
    } else {
      throw new RecoveryError(
        "INVALID_VERSION",
        `No recorded version found for ancestor '${targetCommit}'; supply restoredVersion explicitly.`,
      );
    }

    const baseGeneration = current.writerGeneration;
    const nextGeneration = baseGeneration + 1;
    let fencedCommit = null;

    const beforeAdvance = async ({ commit, previous, record }) => {
      await access("edit");
      const fresh = await readState();
      if (
        fresh.value.writerGeneration !== baseGeneration ||
        fresh.value.latestConfirmed?.commit !== currentHead
      ) {
        throw new RecoveryError("CONCURRENT_MODIFICATION", "Project state changed concurrently during rollback.");
      }
      const pendingEntry = {
        op: "rollback",
        commit,
        previous,
        manifestDigest: manifestDigest(record),
        version: versionToRestore,
        design: record.design,
        template: record.template,
        digest: record.digest,
        writerGeneration: nextGeneration,
        restoredFrom: targetCommit,
        idempotencyKey: idempotencyKey ?? null,
        intentDigest,
      };
      const fenced = await writeState(fresh.revision, { ...fresh.value, pending: pendingEntry });
      if (!fenced.applied) {
        throw new RecoveryError("CONCURRENT_MODIFICATION", "Project state changed concurrently during rollback.");
      }
      fencedCommit = commit;
    };

    let saved;
    try {
      // Deliberate rollback appends a NEW linear revision in cold history
      // referencing the verified target design and pinned template.
      saved = await history.save(target.design, currentHead, {
        template: target.template,
        beforeAdvance,
      });
    } catch (error) {
      if (fencedCommit) {
        try {
          const afterFail = await readState();
          if (afterFail.value.pending?.commit === fencedCommit) {
            await writeState(afterFail.revision, { ...afterFail.value, pending: null });
          }
        } catch {
          // Best-effort cleanup only.
        }
      }
      throw error;
    }

    const mDigest = manifestDigest(saved);
    const confirmedRecord = {
      projectId,
      commit: saved.commit,
      previous: saved.previous,
      manifestDigest: mDigest,
      version: versionToRestore,
      design: saved.design,
      template: saved.template,
      digest: saved.digest,
      writerGeneration: nextGeneration,
      restoredFrom: targetCommit,
      idempotencyKey: idempotencyKey ?? null,
      intentDigest,
      confirmedAt: now(),
    };

    const postAdvance = await readState();
    if (postAdvance.value.writerGeneration !== baseGeneration) {
      throw new RecoveryError("CONCURRENT_MODIFICATION", "Writer generation changed concurrently during rollback.");
    }

    const nextReceipts = idempotencyKey === undefined
      ? postAdvance.value.receipts
      : pruneMap({ ...postAdvance.value.receipts, [idempotencyKey]: confirmedRecord }, MAX_RECEIPTS);

    const nextState = {
      ...postAdvance.value,
      writerGeneration: nextGeneration,
      latestConfirmed: confirmedRecord,
      pending: null,
      commitVersions: pruneMap(
        { ...postAdvance.value.commitVersions, [saved.commit]: versionToRestore },
        MAX_COMMIT_VERSIONS,
        saved.commit,
      ),
      receipts: nextReceipts,
    };

    const finalized = await writeState(postAdvance.revision, nextState);
    if (!finalized.applied) {
      throw new RecoveryError("CONCURRENT_MODIFICATION", "Recovery state changed concurrently during rollback.");
    }

    return freezeRecord(confirmedRecord);
  }

  async function recover(recoverOptions = {}) {
    const {
      snapshot,
      runtimeImage: overrideImage = runtimeImage,
      compatibleImages,
      isCompatibleImage,
      maxSnapshotAgeMs: overrideMaxAge = maxSnapshotAgeMs,
      verifySnapshot,
      applySnapshot,
      createEmptyTarget,
      materialize,
      verifyColdHistoryOnSnapshot = false,
    } = recoverOptions;

    await access("edit");

    const state = await readState();
    const current = state.value;
    const latestConfirmed = current.latestConfirmed;

    let snapshotRejection = null;
    let source = "cold-history";
    let target;

    if (snapshot !== undefined && snapshot !== null) {
      const verdict = await validateSnapshotCandidate(snapshot, {
        storeId,
        projectId,
        runtimeImage: overrideImage,
        compatibleImages,
        isCompatibleImage,
        now,
        maxSnapshotAgeMs: overrideMaxAge,
        latestConfirmed,
        writerGeneration: current.writerGeneration,
        verifySnapshot,
      });

      if (verdict.ok) {
        if (projects) {
          await projects.open(projectId, latestConfirmed.design);
        }
        if (verifyColdHistoryOnSnapshot) {
          await verifyConfirmedColdCheckpoint(latestConfirmed);
        }
        await access("edit");
        if (typeof applySnapshot === "function") {
          target = await applySnapshot(snapshot, freezeRecord(latestConfirmed));
        }
        source = "snapshot";
      } else {
        snapshotRejection = Object.freeze({
          code: verdict.code,
          reason: verdict.reason,
          message: verdict.message,
        });
      }
    }

    if (source === "cold-history") {
      if (!latestConfirmed) {
        const detail = snapshotRejection
          ? `Snapshot rejected (${snapshotRejection.code}: ${snapshotRejection.message}) and no confirmed save exists in cold history.`
          : "No confirmed save exists in independent recovery state or cold history.";
        throw new RecoveryError("COLD_HISTORY_INCOMPLETE", detail, { snapshotRejection });
      }

      const verifiedCold = await verifyConfirmedColdCheckpoint(latestConfirmed);
      const checkpointForMaterialize = freezeRecord({
        ...latestConfirmed,
        commit: verifiedCold.commit,
        previous: verifiedCold.previous,
        design: verifiedCold.design,
        template: verifiedCold.template,
        digest: verifiedCold.digest,
        manifestDigest: verifiedCold.manifestDigest,
      });

      const emptyTarget = typeof createEmptyTarget === "function" ? await createEmptyTarget() : undefined;
      target = typeof materialize === "function"
        ? await materialize(checkpointForMaterialize, emptyTarget)
        : emptyTarget;
    }

    await access("edit");
    const nextGeneration = current.writerGeneration + 1;
    const nextState = {
      ...current,
      writerGeneration: nextGeneration,
      pending: null,
    };
    const bumped = await writeState(state.revision, nextState);
    if (!bumped.applied) {
      throw new RecoveryError(
        "CONCURRENT_MODIFICATION",
        "Independent recovery state changed concurrently during recovery. Retry recovery.",
      );
    }

    return Object.freeze({
      source,
      writerGeneration: nextGeneration,
      retiredBefore: nextGeneration,
      checkpoint: freezeRecord(latestConfirmed),
      snapshotRejection,
      target,
    });
  }

  return {
    status,
    lease,
    open,
    save,
    rollback,
    recover,
  };
}
