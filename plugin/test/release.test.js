import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { hash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sha256Multihash } from "@emdash-cms/plugin-cli";
import { multihashFromBlobCid } from "@emdash-cms/registry-verification";
import { parse } from "yaml";
import { canonical, inspect } from "../scripts/check-bundle.mjs";
import { gate, target, workspaceRelease } from "../scripts/release.mjs";
import { identity, probe } from "../scripts/registry.mjs";

const workflow = parse(readFileSync(new URL("../../.github/workflows/release.yml", import.meta.url), "utf8"));
const release = workspaceRelease();
const { version, slug } = release;
const bytes = readFileSync(new URL(`../dist/${slug}-${version}.tar.gz`, import.meta.url));
const expected = identity(bytes, hash("sha256", bytes), release);
const sha = "1".repeat(40);

test("release gate accepts only public upstream tags on main; dry runs never enter either OIDC job", () => {
  const env = {
    GITHUB_REPOSITORY: "dinkuskit/workspace", REPO_VISIBILITY: "public", IS_FORK: "false",
    GITHUB_EVENT_NAME: "push", DISPATCH_ACTION: "", NEW_TAG: "true", GITHUB_SHA: sha,
    GITHUB_REF: `refs/tags/v${version}`,
  };
  const dispatch = { GITHUB_EVENT_NAME: "workflow_dispatch", DISPATCH_ACTION: "retry-publish" };
  const dry = { ...dispatch, DISPATCH_ACTION: "dry-run" };
  const check = (changes, git = () => sha) => gate({ ...env, ...changes }, release, git);
  assert.equal(check({}), false);
  assert.equal(check(dispatch), false);
  assert.equal(check(dry), true);
  assert.equal(check({ ...dry, GITHUB_REF: "refs/heads/main" }), true);
  for (const changes of [
    { GITHUB_EVENT_NAME: "pull_request" }, { GITHUB_REPOSITORY: "other/workspace" },
    { IS_FORK: "true" }, { REPO_VISIBILITY: "private" }, { NEW_TAG: "false" },
    { ...dispatch, DISPATCH_ACTION: "" }, { ...dispatch, GITHUB_REF: "refs/heads/main" },
    { GITHUB_REF: "refs/tags/v1.0.0-rc" }, { GITHUB_SHA: "2".repeat(40) },
  ]) assert.throws(() => check(changes));
  assert.throws(() => check({}, (_, arg) => arg === "HEAD" ? sha : "moved"));
  assert.throws(() => check({}, cmd => { if (cmd === "merge-base") throw Error("not on main"); return sha; }));
  for (const invalid of ["01.2.3", "1.2.3-beta.00", "1.2.3+meta", "1.2.3-rc.1"]) assert.throws(() => target(invalid));
  const beta = target("1.2.3-beta.0");
  assert.equal(beta.slug, "dinkus-workspace-beta");
  assert.equal(gate({ ...env, GITHUB_REF: "refs/tags/v1.2.3-beta.0" }, beta, () => sha), false);
  assert.equal(target("1.2.3").slug, "dinkus-workspace");
  assert.deepEqual(Object.keys(workflow.on), ["push", "workflow_dispatch"]);
  assert.deepEqual(workflow.jobs.pack.permissions, { contents: "read" });
  for (const job of [workflow.jobs.publish, workflow.jobs.registry]) {
    assert.equal(job.needs, "pack");
    assert.match(job.if, /^needs.pack.outputs.dry_run == 'false' &&/);
    assert.match(job.if, /github.event_name == 'workflow_dispatch' && inputs.action == 'retry-publish'/);
    assert.match(job.if, /github.ref == format\('refs\/tags\/v\{0\}'/);
    assert.equal(job.permissions["id-token"], "write");
    for (const step of job.steps) {
      if (step.uses) assert.match(step.uses, /@[a-f0-9]{40}$/);
      assert.equal(step["continue-on-error"], undefined);
    }
  }
  const steps = workflow.jobs.registry.steps;
  const submit = steps.find(s => s.id === "submit");
  assert.equal(submit.if, "steps.lookup.outputs.status == 'absent'");
  assert.equal(submit.with["bundle-file"], steps.find(s => s.id === "attest").with["subject-path"]);
  assert.equal(submit.with["wait-for-approval"], "true");
  assert.ok(steps.some(s => s.run === "node plugin/scripts/registry.mjs after" && s.if === submit.if));
  assert.match(steps.at(-1).run, /gh attestation verify.*--source-digest/s);
});

test("actual archive is reproducible, exact, private and read-only; reject bad files, access and sizes", async () => {
  const entries = await inspect(bytes, release);
  assert.ok(bytes.equals(await canonical(entries)));
  assert.throws(() => identity(bytes, "mismatch", release));
  assert.equal(expected.checksum, sha256Multihash(bytes));
  assert.equal(multihashFromBlobCid(expected.blobCid).value, expected.checksum);
  const invalid = async files => assert.rejects(inspect(await canonical(files), release));
  await invalid(entries.slice(1));
  await invalid([...entries, entries[0]]);
  await invalid([...entries, { header: { name: "README.md" }, data: Buffer.from("extra") }]);
  for (const dependency of ["react", "react-dom", "react/jsx-runtime", "@cloudflare/kumo"]) {
    await invalid([{ ...entries[0], data: Buffer.from(`import "${dependency}";`) }, entries[1]]);
  }
  for (const size of [120 * 1024 + 1, 128 * 1024 + 1, 256 * 1024 + 1]) {
    await invalid([{ ...entries[0], data: Buffer.alloc(size, 32) }, entries[1]]);
  }
  for (const change of [
    { id: "another" }, { version: "99.0.0" }, { capabilities: ["content:write"] },
    { allowedHosts: ["example.org"] }, { declaredAccess: { content: { write: {} } } },
    { mcp: { tools: [] } }, { routes: [] }, { routes: [{ name: "admin", public: true }] },
  ]) {
    const manifest = { ...JSON.parse(Buffer.from(entries[1].data)), ...change };
    await invalid([entries[0], { ...entries[1], data: Buffer.from(JSON.stringify(manifest)) }]);
  }
});

const cid = "bafyrei" + "a".repeat(52);
const receipt = { state: "published", uri: expected.uri, cid };
const extension = "com.emdashcms.experimental.package.releaseExtension";
const record = {
  uri: expected.uri, cid,
  value: {
    $type: "com.emdashcms.experimental.package.release", package: slug, version,
    artifacts: { package: { checksum: expected.checksum, contentType: "application/gzip", blob: {
      $type: "blob", mimeType: "application/gzip", size: bytes.length, ref: { $link: expected.blobCid },
    } } },
    extensions: { [extension]: {
      $type: extension, declaredAccess: { content: { read: {}, revisionsRead: {} } },
      provenance: { builderId: expected.builder, sourceRepository: "https://github.com/dinkuskit/workspace",
        predicateType: "https://slsa.dev/provenance/v1" },
    } },
  },
};
const reply = (doc, status = 200) => async () => Response.json(doc, { status });
const absent = reply({ error: "RecordNotFound" }, 400);

test("only explicit RecordNotFound permits submission; no masked errors, ambiguous receipts or immutable conflicts", async () => {
  assert.equal(expected.uri, `at://did:plc:ekk4pjmkh3k3ql2kfoex3qt4/${record.value.$type}/${slug}:${version}`);
  assert.equal(await probe(expected, null, absent), "absent");
  assert.equal(await probe(expected, receipt, reply(record)), "verified");
  for (const request of [reply({}, 404), reply({}, 401), reply({}, 429), reply({}, 503), reply({}),
    reply({ ...record, error: "RecordNotFound" }, 400), async () => new Response("not json"),
    async () => { throw Error("transport"); }]) await assert.rejects(probe(expected, null, request));
  await assert.rejects(probe(expected, receipt, absent));
  for (const change of [{ state: "awaiting_approval" }, { uri: "other" }, { cid: "other" }, { cid: "" }]) {
    await assert.rejects(probe(expected, { ...receipt, ...change }, reply(record)));
  }
  for (const mutate of [
    r => r.uri += "wrong", r => r.value.package = "other", r => r.value.version = "other",
    r => r.value.artifacts.package.checksum += "other", r => r.value.artifacts.package.blob.size++,
    r => r.value.artifacts.package.blob.ref.$link += "other", r => r.value.extensions[extension].declaredAccess = {},
    r => r.value.extensions[extension].provenance.builderId += "other",
    r => r.value.extensions[extension].provenance.sourceRepository += "other",
  ]) {
    const wrong = structuredClone(record);
    mutate(wrong);
    for (const result of [null, receipt]) await assert.rejects(probe(expected, result, reply(wrong)));
  }
});

test("both partial-success directions retry only missing artifacts; npm conflicts and failures stay fatal", async t => {
  const dir = mkdtempSync(join(tmpdir(), "workspace-pack-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [packed] = JSON.parse(execFileSync("npm", ["pack", "--offline", "--ignore-scripts", "--json", "--pack-destination", dir],
    { cwd: new URL("../../", import.meta.url) }));
  const { name, integrity } = packed;
  const existing = { name, version, gitHead: sha, dist: { integrity, attestations: { url: "https://example.org/proof" } } };
  const doc = { name, versions: {}, "dist-tags": {} };
  const published = { ...doc, versions: { [version]: existing } };
  // Exercise the actual no-checkout npm job, not a second implementation of its retry policy.
  const script = workflow.jobs.publish.steps.find(s => s.id === "publish").run.split("<<'NODE'\n")[1].split("\nNODE")[0];
  const npm = (changes, fixture = {}) => {
    const result = spawnSync(process.execPath, ["--import", "./test/mock-npm.mjs", "--input-type=module"], {
      input: script, encoding: "utf8", env: {
        PATH: process.env.PATH, TARBALL_DIR: dir, TARBALL_NAME: packed.filename, EXPECTED_SRI: integrity,
        PKG_NAME: name, PKG_VERSION: version, RELEASE_MODE: release.beta ? "beta" : "stable", GITHUB_SHA: sha,
        FIXTURE: JSON.stringify({ doc: { ...doc, ...changes }, after: published, ...fixture }),
        GITHUB_OUTPUT: join(dir, "output"), GITHUB_STEP_SUMMARY: join(dir, "summary"),
      },
    });
    if (result.status !== 0) throw Error(result.stderr);
    return result.stdout;
  };
  const channel = release.beta ? "beta" : "latest";
  assert.match(npm({}), new RegExp(`mock-publish:${channel}`));
  await assert.rejects(probe(expected, null, reply({}, 503)));
  assert.doesNotMatch(npm(published), /mock-publish/);
  assert.equal(await probe(expected, null, absent), "absent");
  assert.equal(await probe(expected, receipt, reply(record)), "verified");
  assert.throws(() => npm({}, { failPublish: true }), /mock OIDC failure/);
  assert.equal(await probe(expected, null, reply(record)), "verified");
  assert.match(npm({ "dist-tags": { [channel]: "999.0.0" } }), /mock-publish:(archive-|release-)/);
  for (const entry of [null, { ...existing, name: "other" }, { ...existing, version: "wrong" },
    { ...existing, dist: { ...existing.dist, integrity: "other" } }, { ...existing, gitHead: "wrong" },
    { ...existing, dist: { integrity } }]) assert.throws(() => npm({ versions: { [version]: entry } }));
  assert.throws(() => npm({ name: "other" }));
  assert.throws(() => npm({ versions: [] }));
  assert.throws(() => npm({}, { after: doc }));
  assert.throws(() => npm({}, { after: { ...published, name: "other" } }));
  assert.throws(() => npm({}, { status: 401 }));
  assert.throws(() => npm({}, { offline: true }));
  assert.throws(() => npm({}, { status: 404 }), /PACKAGE_ABSENT/);
});
