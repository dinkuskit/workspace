# Reopen a Canvas board after the preview exits

This optional integration test uses two isolated Chromium contexts, real EmDash SQLite storage, the Canvas comparison board, Template Store's keyed StoreHero and SpecTable blocks, and a local Worker with the Cloudflare Artifacts simulator. Everything is synthetic. Only the history adapter runs in the Worker. The owner callbacks and loopback browser host run in Node.

After the Workspace verification setup, run these commands from the Workspace root. Point the first two variables at local Git repositories containing the specified commits. The Canvas revision includes the multi-section comparison work from [Canvas #7](https://github.com/dinkuskit/canvas/pull/7). The Template Store revision is post-[#389](https://github.com/dinkuskit/template-store/pull/389) `main`. Use a fresh staging directory to avoid stale files.

```sh
canvas=/path/to/canvas
store=/path/to/template-store
mkdir -p runs/canvas/runs/store
git -C "$canvas" archive e70b39c6359d30b94e3e1096a2742aa20538fc55 \
  package.json package-lock.json src test/board/render.js test/helpers/store.js | tar -xf - -C runs/canvas
git -C "$store" archive 84b5946d58aba12e72a47a8dffd62655cb54a86b \
  starter/seed/seed.json starter/src/features/store-shell/blocks/StoreHero.astro \
  starter/src/features/store-shell/blocks/SpecTable.astro | tar -xf - -C runs/canvas/runs/store
cp test/canvas/*.js runs/canvas/
cd runs/canvas
npm ci --ignore-scripts
node --test restart.js
```

Mira saves a `StoreHero` `headline` comparison and Jon saves a `SpecTable` `heading` comparison on the same multi-section Home page, chained in Artifacts history. They move cards on both boards. A stale form must fail before creating a draft. The test closes both contexts, stops the process including the Worker and waits for exit. The replacement process receives a storage path and a resume flag. It cannot render or save new previews. The project picker shows two verified receipts with sleeping-preview portable downloads whose SHA-256 digests match their Artifacts checkpoints. Both editors reopen both versions with identical documents, decodable images and card coordinates. Jon then loses access across open, download and apply, while Mira can still open both versions, download the portable bundle and apply a verified `SpecTable` option as a new EmDash draft without touching the live revision.

Screenshots, SQLite and the local simulator state stay under the staged `runs/` directory. This fixture uses a fixed two-editor group and standalone EmDash draft saves. It does not exercise production authentication, native co-editing, external media storage or deployment. Never expose the fixture to a network.
