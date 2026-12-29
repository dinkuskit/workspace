# DinkusKit Workspace

Keep related work together in [EmDash](https://github.com/emdash-cms/emdash).
For a magazine issue, you can collect the published versions of your cover
page and features in one project. Removing a link leaves the page intact.

## Try a project in EmDash

The standalone [Workspace plugin](https://github.com/dinkuskit/workspace/tree/main/plugin) adds a **Projects** page to the
admin and a **Projects** panel to the page editor. Try it locally on EmDash
1.8.0 using the [plugin setup instructions](https://github.com/dinkuskit/workspace/blob/main/docs/guide.md#emdash-plugin).
You can use it without a store, Canvas, Pi or a hosted Workspace service.

1. Open a published page and create a project called **Autumn issue** in
   **Projects**.
2. Add the page’s published version. Later edits leave that link pointing
   to the revision you selected.
3. Choose **Remove from project**. The page, its drafts and its links in
   other projects stay in place.

Everyone with EmDash’s `content:edit_any` permission shares these projects.
The plugin skips unpublished autosaves. If EmDash prunes a linked revision,
the project marks it unavailable.

## Connect other kinds of work

The separate `@dinkuskit/workspace` library lets an authenticated host group
products, coupons and saved designs. For example, you can [link a coupon to
a sale](https://dinkuskit.com/docs/developers/workspace) and reuse it in a
newsletter. The host checks access each time someone opens a link. The
plugin that owns the coupon still controls the discount.

[Bind a store](https://github.com/dinkuskit/workspace/blob/main/docs/guide.md#bind-a-store) · [Link a saved design](https://github.com/dinkuskit/workspace/blob/main/docs/guide.md#link-a-saved-design) · [Run the checks](https://github.com/dinkuskit/workspace/blob/main/docs/guide.md#verify) · [MIT license](LICENSE)
