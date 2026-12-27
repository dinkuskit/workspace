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
  await tab.getByText("Coupon · summer").waitFor();
  assert.equal(await tab.getByRole("status").innerText(), "");
  await tab.getByText("Coupon · summer").tap();
  await tab.waitForFunction(() => window.opened);
  assert.deepEqual(await tab.evaluate(() => window.opened), coupon);
  assert.ok(await tab.evaluate(() => document.body.scrollWidth <= innerWidth));
  await tab.screenshot({ path: "runs/projects.png" });
  await tab.getByText("Remove from project").tap();
  await tab.getByText("Coupon · summer").waitFor({ state: "detached" });
  await tab.getByText("Summer collection").waitFor();
  assert.equal(await tab.getByRole("status").innerText(), "");
  assert.deepEqual((await port.list())[0].resources, []);
  await tab.getByText("Add to project").tap();
  await tab.getByText("Coupon · summer").waitFor();
});

test("a blank name keeps the list, while conflicts and denied access require a reload", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const tab = await browser.newPage({ viewport: { width: 360, height: 760 }, isMobile: true, hasTouch: true });
  tab.setDefaultTimeout(5000);
  let creates = 0, allowed = true;
  const port = workspace({
    storeId: "shop",
    authorize: action => action !== "create" || allowed,
    storage: {
      getVersioned: () => ({ revision: "old", value: { projects: [
        { id: "spring", name: "Spring", resources: [] },
      ] } }),
      compareAndSet: () => ({ applied: false }),
    },
  });
  await tab.exposeFunction("createProject", name => {
    creates++;
    if (name === "Summer") throw new Error("Private host error");
    return port.create(name);
  });
  await tab.exposeFunction("listProjects", port.list);
  await tab.setContent('<meta name="viewport" content="width=device-width"><main data-workspace></main>');
  await tab.addStyleTag({ path: "src/projects.css" });
  await tab.addScriptTag({ type: "module", content: await readFile("src/projects.js", "utf8") + `
    const root = document.querySelector("main");
    window.mount = () => mountProjects(root, { create: createProject, list: listProjects });
    await window.mount();
  ` });
  const spring = tab.getByRole("heading", { name: "Spring" });
  const status = tab.getByRole("status");
  const create = tab.getByRole("button", { name: "Create" });
  const input = tab.getByLabel("New project");
  await spring.waitFor();
  await input.fill("   ");
  await create.tap();
  await status.filter({ hasText: /./ }).waitFor();
  await tab.screenshot({ path: "runs/name-validation.png" });
  assert.match(await status.innerText(), /Enter a project name/);
  assert.ok(await spring.isVisible());
  assert.equal(creates, 0);
  await input.fill("Autumn");
  await create.tap();
  await status.filter({ hasText: /Projects changed/ }).waitFor();
  assert.equal(await input.inputValue(), "Autumn");
  assert.equal(await spring.count(), 0);
  await tab.evaluate(() => window.mount());
  allowed = false;
  await input.fill("Winter");
  await create.tap();
  await status.filter({ hasText: /access/i }).waitFor();
  assert.equal(await spring.count(), 0);
  assert.equal(creates, 2);
  await tab.evaluate(() => window.mount());
  await input.fill("Summer");
  await create.tap();
  await status.filter({ hasText: /Projects unavailable/ }).waitFor();
  assert.doesNotMatch(await tab.locator("body").innerText(), /Private host error/);
});
