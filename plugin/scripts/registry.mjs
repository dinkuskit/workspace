// No install or build in the OIDC job. Bind both a new release and an
// immutable retry to the bytes checked by the unprivileged pack job.
import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { declaredAccess, publisher, repository, workspaceRelease } from "./release.mjs";

const collection = "com.emdashcms.experimental.package.release";

// AT Protocol uses unpadded lower-case multibase base32 for both identifiers.
function base32(bytes) {
  const bits = Array.from(bytes, b => b.toString(2).padStart(8, "0")).join("");
  return "b" + bits.match(/.{1,5}/g).map(group =>
    "abcdefghijklmnopqrstuvwxyz234567"[parseInt(group.padEnd(5, "0"), 2)]).join("");
}

export function identity(bytes, expectedSha, { slug, version }) {
  const digest = hash("sha256", bytes, "buffer");
  assert.equal(digest.toString("hex"), expectedSha, "Downloaded bundle SHA-256 mismatch");
  const multihash = [0x12, 32, ...digest];
  const rkey = `${slug}:${version}`;
  return {
    slug, version, rkey, uri: `at://${publisher}/${collection}/${rkey}`,
    builder: `https://github.com/${repository}/.github/workflows/release.yml@refs/tags/v${version}`,
    size: bytes.length, checksum: base32(multihash), blobCid: base32([1, 0x55, ...multihash]),
  };
}

export async function probe(expected, receipt, request = fetch) {
  if (receipt) {
    assert.equal(receipt.state, "published");
    assert.equal(receipt.uri, expected.uri);
    assert.ok(receipt.cid, "Missing release CID");
  }
  const url = new URL("https://bsky.social/xrpc/com.atproto.repo.getRecord");
  url.search = new URLSearchParams({ repo: publisher, collection, rkey: expected.rkey });
  const res = await request(url, { signal: AbortSignal.timeout(15_000), redirect: "error" });
  const record = await res.json();
  if (!receipt && [400, 404].includes(res.status) && record?.error === "RecordNotFound" &&
      !record.uri && !record.value && !record.cid) return "absent";
  assert.equal(res.status, 200, `PDS lookup HTTP ${res.status}`);
  assert.equal(record.error, undefined);
  assert.equal(record.uri, expected.uri);
  assert.match(record.cid, /^b[a-z2-7]{58}$/);
  if (receipt) assert.equal(record.cid, receipt.cid);
  const { value } = record;
  assert.equal(value.$type, collection);
  assert.equal(value.package, expected.slug);
  assert.equal(value.version, expected.version);
  const artifact = value.artifacts.package;
  assert.equal(artifact.url, undefined);
  assert.equal(artifact.checksum, expected.checksum);
  assert.equal(artifact.contentType, "application/gzip");
  assert.equal(artifact.blob.$type, "blob");
  assert.equal(artifact.blob.mimeType, "application/gzip");
  assert.equal(artifact.blob.size, expected.size);
  assert.equal(artifact.blob.ref.$link, expected.blobCid);
  const extension = value.extensions[`${collection}Extension`];
  assert.equal(extension.$type, `${collection}Extension`);
  assert.deepEqual(extension.declaredAccess, declaredAccess);
  assert.equal(extension.provenance.sourceRepository, `https://github.com/${repository}`);
  assert.equal(extension.provenance.builderId, expected.builder);
  assert.equal(extension.provenance.predicateType, "https://slsa.dev/provenance/v1");
  return "verified";
}

if (import.meta.main) {
  const mode = process.argv[2];
  assert.ok(["before", "after"].includes(mode));
  const env = process.env;
  const expected = identity(readFileSync(env.BUNDLE), env.EXPECTED_SHA256, workspaceRelease());
  assert.equal(`https://github.com/${env.GITHUB_WORKFLOW_REF}`, expected.builder);
  assert.equal(env.PUBLISHER, publisher);
  const status = await probe(expected, mode === "after" ? {
    state: env.STATE, uri: env.RELEASE_URI, cid: env.RELEASE_CID,
  } : null);
  console.log(`${expected.uri} ${status} ${expected.checksum}`);
  appendFileSync(env.GITHUB_OUTPUT, `status=${status}\n`);
}
