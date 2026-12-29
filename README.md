# DinkusKit Workspace

Keep related work together in [EmDash](https://github.com/emdash-cms/emdash).
For a magazine issue, you can collect the published versions of your cover
page and features in one project. Removing a link leaves the page intact.

## Choose a starting point

- **EmDash plugin · unreleased.** To add **Projects** to EmDash 1.8.0,
  [build and load the plugin locally](https://github.com/dinkuskit/workspace/blob/main/docs/guide.md#emdash-plugin)
  from the [plugin directory](https://github.com/dinkuskit/workspace/tree/main/plugin).
  It works without a store, Canvas, Pi or a hosted Workspace service.
- **Host library · [available on npm](https://www.npmjs.com/package/@dinkuskit/workspace).** Developers can run
  `npm install @dinkuskit/workspace` to embed a project picker in their own
  application. Installing the library alone leaves the EmDash admin unchanged.

## Try a project in EmDash

With the local plugin installed, open a published page.

1. In **Settings → Projects**, enter **Autumn issue** under **New project**
   and choose **Create and add page**.
2. Open **Projects** in the admin. Check the page title and published
   version date. Later edits leave the link pointing to that revision.
3. Choose **Remove from project**. The page, its drafts and its links in
   other projects stay in place.

Everyone with EmDash’s `content:edit_any` permission shares these projects.
The plugin skips unpublished autosaves. If EmDash prunes a linked revision,
the project marks it unavailable.

## Connect other kinds of work

An authenticated host can use the library to group products, coupons and saved
designs. [Try the host library’s sample coupon picker](https://dinkuskit.com/docs/developers/workspace)
to link a discount to a sale. The host checks access each time someone opens
a link. The coupon plugin still controls the discount.

Repository guides follow `main`. For an installed library, use its [matching tag](https://github.com/dinkuskit/workspace/tags).

[Bind a store](https://github.com/dinkuskit/workspace/blob/main/docs/guide.md#bind-a-store) · [Link a saved design](https://github.com/dinkuskit/workspace/blob/main/docs/guide.md#link-a-saved-design) · [Run the checks](https://github.com/dinkuskit/workspace/blob/main/docs/guide.md#verify) · [MIT license](LICENSE)
