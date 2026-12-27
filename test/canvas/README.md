# Reopen a Canvas board after the preview exits

This optional integration test uses two isolated Chromium contexts, real EmDash SQLite storage, the Canvas comparison board, Template Store's keyed StoreHero and a local Worker with the Cloudflare Artifacts simulator. Everything is synthetic. Only the history adapter runs in the Worker. The owner callbacks and loopback browser host run in Node.

After the Workspace verification setup, run these commands from the Workspace root. Point the first two variables at local Git repositories containing the specified commits. The Canvas revision includes the saved comparison work from [Canvas #5](https://github.com/dinkuskit/canvas/pull/5). Use a fresh staging directory to avoid stale files.

```sh
canvas=/path/to/canvas
store=/path/to/template-store
mkdir -p runs/canvas/runs/store
git -C "$canvas" archive 619d9dd6530cc5061f8150000ac91965586f1871 \
  package.json package-lock.json src test/board/render.js test/helpers/store.js | tar -xf - -C runs/canvas
git -C "$store" archive 80427cf38a316cb7d70e47c991f571d386b75e39 \
  starter/seed/seed.json starter/src/features/store-shell/blocks/StoreHero.astro | tar -xf - -C runs/canvas/runs/store
cp test/canvas/*.js runs/canvas/
cd runs/canvas
npm ci --ignore-scripts
node --test restart.js
```

Mira and Jon save two different drafts and move one card each. A stale form must fail before creating a draft. The test closes both contexts, stops the process including the Worker and waits for exit. The replacement process receives a storage path and a resume flag. It cannot render or save new previews. The project picker shows two verified receipts. Both editors reopen the same version with identical documents, decodable images and card coordinates. Jon then loses access, while Mira can still open the earlier revision. The live revision stays unchanged.

Screenshots, SQLite and the local simulator state stay under the staged `runs/` directory. This fixture uses a fixed two-editor group and standalone EmDash draft saves. It does not exercise production authentication, native co-editing, external media storage or deployment. Never expose the fixture to a network.
