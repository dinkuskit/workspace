# DinkusKit Workspace integration guide

[Back to Workspace](../README.md)

Run commands from the repository root unless a step changes directory.

## Resource contract v1

A project has a generated stable `id`, a display `name` and an unordered set of `resources`. A Resource is a reference, never a snapshot of a plugin record.

```json
{"v":1,"storeId":"shop","owner":"canvas","kind":"design","id":"homeEntry","revision":"draftRevision"}
```

| Merchant label | owner | kind | id |
| --- | --- | --- | --- |
| Design | canvas | design | Home entry with an exact EmDash revision |
| Coupon | coupons | coupon | Coupon ID |
| Product | commerce | product | Product ID |
| Conversation | pi | conversation | Persistent conversation ID |
| Proposal | pi | proposal | Persistent proposal ID |

IDs and revisions use 1–128 letters, digits, hyphens or underscores. A revision is required for the first Design workflow. Other kinds can omit it. Identity includes store, owner, kind, id and revision. New fields, mismatched owners and foreign stores fail closed. The Pi rows reserve identities for a future adapter. A turn, recent decision, transcript or approval is never a Resource ID.

## Bind a store

Import `workspace` from `@dinkuskit/workspace` in trusted host code. Bind it separately on each request.

- Supply `storeId` from the authenticated store and `storage` from its dedicated EmDash plugin storage collection. The collection must implement `getVersioned` and `compareAndSet`. One document holds this store's project index. A concurrent write requires a reload.
- Supply `authorize(action, projectId)` for the current principal. Require store membership for list/create and project-specific permissions for view/edit.
- Supply `resolve(ref, projectId)` to ask the owning plugin whether this principal may see the exact Resource in this project. Return false for unavailable owners or lost access. No owner may be inferred from request URLs.
- Expose the bound `list`, `create`, `add`, `open` and `remove` operations through the host's protected transport. A reference conveys no authority. Owners recheck access before rendering or acting. Removing a link requires project edit permission and never calls an owner mutation.

For the optional phone view, load `@dinkuskit/workspace/projects.css` and call `mountProjects(root, port, selectedResource)` from `@dinkuskit/workspace/projects` on a dedicated `data-workspace` element. Omit the selection to browse projects. A selection enables **Add to project**. The host can listen on the root for `resource-open` and ask the owning plugin to open the returned reference. Remount when the selection changes.

## Link a saved Design

The optional saved Design picker starts after the merchant saves a draft. A failed project link leaves the save intact.

1. In the trusted host, bind `resolveSaved(reviewId)` to the current user's authorized receipt lookup for this store and entry, for example `reviewId => canvas.outcome(reviewId)`. It must return the exact six-field Design from that save or `null`. Never substitute the latest draft. Keep receipt IDs in the authenticated host's recovery state, outside the project index.
2. Expose `attachSaved(projectId, reviewId)` on the protected Workspace transport. On every attempt, Workspace checks project edit permission, asks the host for the receipt, validates the Design and checks its visibility with `resolve`. Success returns that Design, including on a duplicate request. The project stores only the Resource reference.
3. Call `mountSavedDesign(root, port, reviewId)` from `@dinkuskit/workspace/projects`. The picker uses the normal project operations plus `attachSaved`. Choosing **Add to project** links the saved Design. After a connection error, **Retry link** repeats only that step. After a reload, remount with the same review ID and choose the project again. Neither path saves a new draft.
4. On another device, use `mountProjects(root, port)` and handle `resource-open` as above. Ask the owner to authorize and open that exact revision. If access changed or the revision is unavailable, leave it unavailable.

The picker requires no direct dependency on Canvas or Pi. The host owns authentication, transport and receipt recovery.

## Optional private Git history for Designs

Template Store already uses Git for storefront code. Its ignore rules keep the running database and uploads out of source control. Leave them in place. To remember which version of that code belongs with a saved Design, a merchant host can record a checkpoint in a separate private Git repository. Merchants need no Git account or terminal.

Each commit contains one small `project.json` with version, project ID, exact Design reference, template commit ID and a SHA-256 digest supplied by the host. The repository has one branch per store and project. Only identifiers and a digest go into the tree. Keep project names, rendered content, uploads, credentials and commerce data in their owning systems. Use opaque IDs and treat the repository as private.

### Host setup

This optional server import needs Node, a recent Git executable and persistent disk outside the preview. Use a trusted, service-owned bare repository with no remotes or other writers. For example, provision an empty directory outside the web root with `umask 077` and `git init --bare /private/data/project-history.git`. Never use the template checkout or an untrusted repository. The default Workspace and browser imports do not load Git. A standalone Cloudflare Worker cannot run this Node subprocess adapter.

```js
import { projectHistory } from "@dinkuskit/workspace/history";

// Use the same trusted, request-scoped bindings as workspace().
const history = projectHistory({
  ...bindings, projectId, directory: privateRepository,
  async inspect(design, projectId, pinnedTemplate) {
    // Host functions verify access and retained immutable source and media.
    const template = await retainedTemplate(design, pinnedTemplate);
    const digest = await verifiedRenderDigest(projectId, design, template);
    return { template, digest };
  },
});

// Capture this when the editor begins, including null for a new history.
const expected = await history.head();
// After the owner confirms the save and the Design is linked in Workspace
const saved = await history.save(linkedDesign, expected);
// On a later request, bind a fresh history for that editor and project.
const latest = await history.open();
const earlier = latest?.previous ? await history.open(latest.previous) : null;
```

- Bind the project and repository on the server. Protect the action with the host's authenticated transport. Capture the original expected head for a retry. Never replace it with a new head after a conflict. Repeating the current version returns that checkpoint. A different concurrent save requires reopening.
- `inspect` is required. Resolve the actual template commit that produced the render. On reopen, verify the requested full commit is still retained. Return its lowercase 40- or 64-character Git object ID and a lowercase SHA-256 digest of a stable representation including the immutable preview and its media bytes. Reject missing or unauthorized inputs. Exclude presence, permissions, expiring URLs and live placements. The host owns this verification. Git cannot validate external records by itself.
- Opening is read-only. It resolves the latest or an ancestor on this project's branch and rechecks the link, current access and matching digest. Pass the authorized Design to its owner to render. Removing its link blocks reopening. A missing version stays unavailable. No fallback to the latest draft, publishing or automatic rollback occurs.
- Keep the private Git repository, storefront commits, pinned EmDash revisions, Canvas records and media available and backed up. Git records **which version to open**. It cannot replace a lost database or missing media. Board moves stay in Canvas. Saving the Design, linking it and recording a checkpoint are separate steps. A failed checkpoint leaves the saved Design intact. Retry the checkpoint with identical inputs after checking the outcome.

### Cloudflare Workers with local Artifacts

A Worker can use the same history operations through the optional `@dinkuskit/workspace/artifacts` import. This path runs JavaScript Git in the Worker's temporary filesystem. The private Artifacts repository holds the durable commits. No GitHub account or checkout on the preview host is needed for project history.

Use a dedicated [Artifacts binding](https://developers.cloudflare.com/artifacts/api/workers-binding/) with `nodejs_compat` and a compatibility date supporting writable `/tmp` (tested with `2026-12-17`). For [local development](https://developers.cloudflare.com/artifacts/guides/local-development/), use the local simulator and keep remote bindings off. In trusted setup code, create a fresh private repository and call `await initializeArtifacts(repo)` once on its handle. This writes an empty commit on the default branch so the Git client can resolve HEAD. Only the host may write to the repository.

```js
import { artifactsHistory } from "@dinkuskit/workspace/artifacts";

// Bind on each authenticated request. Choose the repository on the server.
const repo = await env.REPOS.get("store");
try {
  const history = artifactsHistory({ ...bindings, inspect, projectId, repo });
  return await history.open();
} finally {
  repo[Symbol.dispose]();
}
```

Use the same `inspect`, expected head and retry rules as above. A save uses a short-lived repository write token inside the Worker, checks the advertised branch tip before pushing without force, and verifies the stored commit. Keep binding handles, tokens and raw errors private. Avoid sharing handles across requests.

`npm test` exercises the Worker and Artifacts locally, including simultaneous saves, retries, a restart, separate branches and revocation. The [two-editor browser test](../test/canvas/README.md) also reopens the actual Canvas board. These checks cover small histories on the simulator. Deployed limits, billing, backup and recovery from storage loss remain untested.

### Writer-generation guard and cold/snapshot recovery

Restoring an older checkpoint can also restore an older version counter, which lets a stale tab pass a plain version check. Hosts that support resume or rollback can wrap `projectHistory` or `artifactsHistory` with `projectRecovery` from `@dinkuskit/workspace/recovery`, backed by an independent versioned `stateStorage` stored outside any restorable preview or snapshot state.

- **Monotonic writer generation.** Every `recover` or deliberate `rollback` verifies the target state against the independently persisted latest confirmed checkpoint, assigns a strictly monotonic `writerGeneration`, and permanently retires all prior generations. Every `save` requires current edit authorization plus the active `(writerGeneration, expectedVersion)` and fences against concurrent retirement before advancing cold history.
- **Linear rollback.** `rollback` verifies the target ancestor commit in cold history and appends a new linear revision under the fresh writer generation so audit history never rewrites or force-pushes.
- **Snapshot validation and cold fallback.** `recover` evaluates an optional fast-resume snapshot candidate via `validateSnapshotCandidate` and rejects expired, corrupt/digest-mismatched, stale, wrong-store/wrong-project, or wrong-image snapshots. On any rejection it falls back deterministically to verified cold history into a fresh empty target and never seeds empty state silently. If cold history is incomplete or unverifiable, recovery fails closed with an explicit error while leaving the last good independent record untouched.
- **Idempotent retries.** Supplying an `idempotencyKey` allows a retried save after a lost response or mid-save interruption to recover the exact confirmed receipt without creating a duplicate checkpoint while never acknowledging partial state.

## EmDash plugin

[`plugin/`](../plugin) is a separate sandboxed plugin for EmDash 1.8.0 that runs without another app, Canvas, an assistant or a hosted service. It adds a **Projects** panel to entry editors across collections, including custom collections, and a **Projects** page to the admin.

- An editor can create a project and link an entry's **published version** when EmDash supplies a live revision. The link is a Design Resource with that exact revision, so later edits do not move it. Unpublished autosaves are not linked because EmDash deletes each one on the next edit. EmDash can also prune old revisions. Such a link stays in the project, marked as no longer kept, until someone removes it.
- **Inspect linked version** compares the recorded snapshot against the current published revision side by side, including title, revision IDs, draft presence (never draft contents) and the cover field. When an entry has multiple plausible media fields (for example `gallery_cover` and `poster`), Workspace never infers from field position and lets the editor choose which field to compare. Local EmDash media previews load through the editor's own `/_emdash/api/media/asset/<id>/<filename>` session route, while media asset availability is labeled unverified because the plugin holds no `media:read` capability. **Open current page** or **Open current entry** navigates by `collection`, entry `id` and optional `locale` (never slug alone); EmDash's `content` link target has no `revision` field, so opening the editor leaves the Workspace link pinned. If a collection disappears or a locale mismatches, Workspace shows an unavailable state without substituting another entry and leaves links removable.
- **Remove from project** deletes the link only. The plugin can read content and revisions, but cannot write or publish. Removing the plugin leaves pages and drafts as they were.
- Everyone with EmDash's `content:edit_any` permission shares the same projects. Project-specific permissions need the host library above.

```sh
cd plugin
npm ci --ignore-scripts
npx playwright install chromium
npm test
```

The test builds a **local bundle** once. It verifies that the archive contains exactly the site's backend and manifest, checks the private UI and MCP routes and the two read capabilities, and runs Chromium against disposable EmDash with SQLite and workerd. It checks restart, permission loss and recovery, a production build, and removal. To try it locally, add the default export of `plugin/dist/index.mjs` to `sandboxed` in your EmDash config, with `sandboxRunner` set as in [`plugin/test/site/astro.config.mjs`](../plugin/test/site/astro.config.mjs). This does not test installation from the live Registry.

### Native MCP tools

Enable Workspace tools in EmDash only after reviewing their declarations. Use a
user-bound bearer token scoped to `mcp:tools:dinkus-workspace` at
`/_emdash/api/mcp`. EmDash prefixes the names below with `dinkus-workspace__`.
The private POST routes also check the authenticated caller. The existing editor
UI is separate: enabling tools is not required for ordinary project work.

- **Editor or Administrator:** `workspace_projects_list` returns active project
  IDs and the index `revision`. Supply `name` for an exact match. Project names
  and entry fields are arbitrary text and are never returned. Pass `projectId`
  to `workspace_project_show` for pinned and published revision IDs and states
  (`match`, `different`, `unpublished`). An inaccessible, mismatched or missing
  record returns only `unavailable`, never a replacement draft. Pass `nextOffset`
  as `offset` until null. Restart if the index revision changes between pages.
- **Proposal only:** `workspace_share_finding` takes `projectId`, `collection`,
  `entryId`, the exact live `revision`, a `finding` (`review`, `reference` or
  `follow-up`) and an explicit `audience` of `site-editors`. It saves only a
  pending proposal under `proposal:<proposalId>` and previews who would see the
  link. It cannot accept chat text, notify anyone, link an entry or grant access.
  There is no automatic approval or apply path. A person must review the audience
  and recheck access, project and version before linking from the editor.
- **Administrator only:** `workspace_project_create` takes `name` and
  `workspace_project_archive` takes `projectId`. Archive removes the project
  from active views but retains its links and leaves owner records untouched.
  Both require `expectedRevision` from list (`null` for an absent index), a
  unique `idempotencyKey` and `approval`. The index, archives and receipts are
  committed in one conditional write. Retry a lost response with the same inputs;
  on conflict reload and review a new request. Do not reuse keys for other actions.

**Approval contract.** MCP administration is disabled by default. A trusted
operator must provision the `approval` row in the site's `projects` collection
with `{storeId, publicKey}`: a unique stable store identifier and the 32-byte
Ed25519 public key in lowercase hex. Use a separate key pair per store. Keep the
private key outside EmDash, the agent and the repository. No tool provisions a
key or signs requests. The independent signer must authenticate the human,
check their authority and show the exact store, actor, operation, revision and
target for explicit confirmation. Sign the UTF-8 bytes of `JSON.stringify` of
this ordered array, without the EmDash tool prefix:

```js
["workspace/v1", pluginId, storeId, actorId, toolName, expectedRevision,
 idempotencyKey, target, issuedAt, expiresAt]
```

`actorId` is the authenticated caller's EmDash ID; `target` is the exact name
for create or project ID for archive. Send `approval: {issuedAt, expiresAt,
signature}` with integer Unix milliseconds, a positive lifetime of at most five
minutes and a lowercase hex Ed25519 signature. Expired approvals require another
human review. A new time window for the identical request can recover the same
receipt. The signer is not bundled with Workspace.

## Releasing Workspace

[Release](../.github/workflows/release.yml) belongs to this repository alone. Merging, PR checks and a manual `dry-run` do **not** publish. After review and separate release approval, push a new protected tag on a commit reachable from `main` in the public `dinkuskit/workspace` repository. Both package versions and lockfiles must be prepared for the **same new version**; do not reuse an existing npm version. Set the matching slug in `plugin/emdash-plugin.jsonc`:

| Tag | npm channel | EmDash profile |
| --- | --- | --- |
| `vX.Y.Z` | `latest` | `dinkus-workspace` |
| `vX.Y.Z-beta.N` | `beta` | `dinkus-workspace-beta` |

The npm maintenance/archive tags still protect newer channels. The private `plugin/` package is never published to npm. No other plugin, store, or coordinated launch is needed.

**Publisher setup (maintainer only, before the first release):**

1. Restrict creation, updates and deletion of release tags. Allow GitHub-hosted Actions to request OIDC tokens and write artifact attestations. Keep the existing public `@dinkuskit/workspace` npm package and its GitHub Actions Trusted Publisher: owner `dinkuskit`, repository `workspace`, workflow filename `release.yml`, no environment. The workflow cannot bootstrap a missing npm package.
2. For each listing used, the owner of `did:plc:ekk4pjmkh3k3ql2kfoex3qt4` must prepare its signed profile with the matching slug. From `plugin/` with dependencies installed, use the pinned `npx --no-install emdash-plugin login <handle-or-did>` and `npx --no-install emdash-plugin profile setup --repository https://github.com/dinkuskit/workspace --provenance required --confirmation escalation-only` (or `always` for approval every time). Use **profile** setup, not workflow generation.
3. With the same publisher, authorize delegated releases at [EmDash Releases](https://releases.emdashcms.com). On first use follow the job summary to confirm the exact repository, `.github/workflows/release.yml`, version-tag scope and no environment. Check the tag and approve any pending release or capability escalation required by policy. See [upstream setup](https://docs.emdashcms.com/plugins/creating-plugins/delegated-releases/). No stored publish token is needed.

**Verification and retry:** CI runs the local archive, site and offline release tests above. The read-only release job also verifies the reproducible npm pack and isolated consumer. The CLI archive's file bytes are preserved with deterministic tar headers. We enforce 120 KiB per file for headroom; upstream allows 128 KiB per file, 256 KiB combined, 20 files, 32 tar entries and 384 KiB compressed. Separate OIDC jobs then publish the verified artifacts. The Registry job signs the downloaded archive, waits for publication and checks the publisher record, blob identity and GitHub provenance. A signed record does not prove listing approval or installability.

If one job fails, first check for pending approvals or an in-flight intent. After resolving it, select **Release → Run workflow**, choose the **same tag** and `retry-publish` (not a branch). A matching npm SRI and attestation record or matching EmDash checksum, size, blob CID, publisher, workflow and attested commit skips that upload. Authentication, network, ambiguous responses and mismatches fail the run. Never overwrite a conflicting release or move the tag; investigate and prepare a new reviewed version if the bytes differ.

## Try the npm package locally

Use Node from `.nvmrc` and run `npm pack` in this checkout. From your authenticated host project, install the resulting tarball.

```sh
npm install /path/to/dinkuskit-workspace-0.1.1.tgz
```

The npm package includes the project library, picker, stylesheet and optional history adapters. The host supplies identity, permissions and storage. The local history adapter requires Git. Using the Artifacts adapter requires a separately configured Worker binding. No Registry listing or hosted account is required.

See the [isolated install check](../proof/npm-preview/PROOF.md) to verify each public import.

## Verify

Install Git and use Node from `.nvmrc`. Run `npm ci --ignore-scripts`, `npx playwright install chromium` and `npm test`. The browser tests use disposable storage and an owner receipt double. They exercise an offline attempt, a lost link response, remounting on the phone and reopening on a laptop. Run `npm run model` with Java and `TLA2TOOLS_JAR` pointing at the verified TLC 1.7.4 jar from CI. The finite model explores membership, opening, revocation and unlinking in two projects. It checks that records survive and every open remains authorized.

The history tests create disposable local Git repositories under `runs/`. They inspect actual trees and parent links, race two prepared saves, retry a lost acknowledgement and check revoked or missing resources. The bounded history model checks three advances, two editors and two versions with an atomic branch update, and the bounded recovery model checks conflicting writers, rewind with generation bump, stale-generation rejection and lost-acknowledgement retries. Authorization checks span separate systems and cannot be atomic with Git.

Read the [DinkusKit vision](https://github.com/dinkuskit/.github/blob/main/VISION.md).
