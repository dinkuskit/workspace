import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
import { workspace } from "../src/index.js";

test("phone project picker attaches, opens and removes a coupon without deleting it", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const tab = await browser.newPage({ viewport: { width: 360, height: 760 }, hasTouch: true, isMobile: true });
  tab.setDefaultTimeout(5000);
  const coupon = { v: 1, storeId: "shop", kind: "coupon", owner: "coupons", id: "summer" };
  let row;
  const port = workspace({
    storeId: "shop", authorize: () => true, resolve: ref => ref.id === coupon.id,
    storage: {
      getVersioned: () => structuredClone(row),
      compareAndSet(key, rev, value) {
        if (rev !== (row?.revision ?? null)) return { applied: false };
        row = { value, revision: crypto.randomUUID() };
        return { applied: true };
      },
    },
  });
  for (const [name, fn] of Object.entries(port)) await tab.exposeFunction("projects_" + name, fn);
  await tab.setContent('<meta name="viewport" content="width=device-width,initial-scale=1"><main data-workspace></main>');
  await tab.addStyleTag({ path: "src/projects.css" });
  await tab.addScriptTag({ type: "module", content: await readFile("src/projects.js", "utf8") + `
    const root = document.querySelector("main");
    root.addEventListener("resource-open", event => window.opened = event.detail);
    await mountProjects(root, { create: projects_create, add: projects_add, remove: projects_remove,
      open: projects_open, list: projects_list }, ${JSON.stringify(coupon)});
  ` });
  await tab.getByLabel("New project").fill("Summer collection");
  await tab.getByText("Create", { exact: true }).tap();
  await tab.getByText("Add to project").tap();
  await tab.getByText("Coupon · summer").tap();
  await tab.waitForFunction(() => window.opened);
  assert.deepEqual(await tab.evaluate(() => window.opened), coupon);
  assert.ok(await tab.evaluate(() => document.body.scrollWidth <= innerWidth));
  await tab.screenshot({ path: "runs/projects.png" });
  await tab.getByText("Remove from project").tap();
  await tab.getByText("Coupon removed from this project only.").waitFor();
  assert.deepEqual((await port.list())[0].resources, []);
  await tab.getByText("Add to project").tap();
  await tab.getByText("Coupon · summer").waitFor();
});
