# DinkusKit Workspace

Group a store's work into optional projects. A merchant can add the same Coupon to two projects, remove it from one, and keep the coupon and the other link intact. A store starts with one empty Workspace and no projects.

This is an embeddable first implementation. It requires an authenticated merchant host. It has no hosted service or Registry release.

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
- Expose only the bound `list`, `create`, `add`, `open` and `remove` operations through the host's protected transport. A reference conveys no authority. Owners recheck access before rendering or acting. Removing a link requires project edit permission and never calls an owner mutation.

For the optional phone view, load `@dinkuskit/workspace/projects.css` and call `mountProjects(root, port, selectedResource)` from `@dinkuskit/workspace/projects` on a dedicated `data-workspace` element. Omit the selection to browse projects. A selection enables **Add to project**. The host can listen on the root for `resource-open` and ask the owning plugin to open the returned reference. Remount when the selection changes.

## Verify

Use Node from `.nvmrc`, run `npm ci --ignore-scripts`, `npx playwright install chromium` and `npm test`. The browser test uses a disposable storage double. Run `npm run model` with Java and `TLA2TOOLS_JAR` pointing at the verified TLC 1.7.4 jar from CI. The finite model explores membership, opening, revocation and unlinking in two projects. It checks that records survive and every open remains authorized.

Read the [DinkusKit vision](https://github.com/dinkuskit/.github/blob/main/VISION.md).
