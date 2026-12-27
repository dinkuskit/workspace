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

test("recover a saved Design link on a phone, then reopen the exact Design on a laptop", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const reviewId = crypto.randomUUID();
  const design = { v: 1, storeId: "shop", owner: "canvas", kind: "design", id: "home", revision: "draft-spring01" };
  let visible = true;
  let attempts = 0;
  let row;
  const storage = {
    getVersioned: () => structuredClone(row),
    compareAndSet(key, revision, value) {
      if (revision !== (row?.revision ?? null)) return { applied: false };
      row = { revision: crypto.randomUUID(), value };
      return { applied: true };
    },
  };
  const bind = () => workspace({
    storeId: "shop", storage, authorize: () => true,
    resolveSaved: id => id === reviewId ? design : null,
    resolve: ref => visible && ref.revision === design.revision,
  });
  const project = await bind().create("Spring launch");
  const source = await readFile("src/projects.js", "utf8");

  async function device(mobile) {
    const tab = await browser.newPage({
      viewport: mobile ? { width: 360, height: 760 } : { width: 1280, height: 800 },
      isMobile: mobile, hasTouch: mobile,
    });
    tab.setDefaultTimeout(5000);
    // A separate Workspace-only bridge on each device. Neither port can save a draft.
    const port = bind();
    await tab.exposeFunction("listProjects", port.list);
    await tab.exposeFunction("openResource", port.open);
    await tab.exposeFunction("attach", async (id, receipt) => {
      attempts++;
      if (attempts === 1) throw new Error("Offline");
      const result = await port.attachSaved(id, receipt);
      if (attempts === 2) throw new Error("Acknowledgement lost");
      return result;
    });
    await tab.setContent('<meta name="viewport" content="width=device-width,initial-scale=1"><main data-workspace></main>');
    await tab.addStyleTag({ path: "src/projects.css" });
    await tab.addScriptTag({ type: "module", content: source + `
      const root = document.querySelector("main");
      root.addEventListener("resource-open", event => window.opened = event.detail);
      const port = { list: listProjects, attachSaved: attach, open: openResource };
      window.mount = id => id ? mountSavedDesign(root, port, id) : mountProjects(root, port);
    ` });
    await tab.waitForFunction(() => !!window.mount);
    await tab.evaluate(id => window.mount(id), mobile ? reviewId : null);
    return tab;
  }

  const phone = await device(true);
  const add = phone.getByRole("button", { name: "Add to project" });
  const retry = phone.getByRole("button", { name: "Retry link" });
  assert.equal(attempts, 0);
  await add.tap();
  await retry.waitFor();
  assert.deepEqual((await bind().list())[0].resources, []);
  await phone.screenshot({ path: "runs/link-retry.png" });
  await retry.tap();
  await phone.waitForFunction(() => !document.querySelector("main > div").inert);
  await retry.waitFor();
  assert.deepEqual((await bind().list())[0].resources, [design]);
  const revision = row.revision;
  await phone.evaluate(id => window.mount(id), reviewId);
  assert.equal(attempts, 2);
  await add.tap();
  await phone.waitForFunction(() => !document.querySelector("main > div").inert);
  assert.equal(await phone.getByRole("status").innerText(), "");
  assert.equal(await phone.getByRole("button", { name: "Design · spring01" }).count(), 1);
  assert.equal(attempts, 3);
  assert.equal(row.revision, revision);
  assert.ok(!JSON.stringify(row).includes(reviewId));
  assert.ok(await phone.evaluate(() => document.body.scrollWidth <= innerWidth));
  await phone.screenshot({ path: "runs/linked-design.png" });

  const laptop = await device(false);
  const link = laptop.getByRole("button", { name: "Design · spring01" });
  await link.click();
  await laptop.waitForFunction(() => window.opened && !document.querySelector("main > div").inert);
  assert.deepEqual(await laptop.evaluate(() => window.opened), design);
  await laptop.evaluate(() => { window.opened = null; });
  visible = false;
  await link.click();
  await laptop.getByText(/Resource unavailable/).waitFor();
  assert.equal(await link.count(), 0);
  await add.tap();
  await phone.getByText(/Resource unavailable/).waitFor();
  assert.equal(await retry.count(), 0);
  assert.equal(await phone.getByRole("button", { name: "Reload projects" }).count(), 1);
  assert.equal(await laptop.evaluate(() => window.opened), null);
  assert.deepEqual((await bind().list())[0].resources, []);
  visible = true;
  await bind().remove(project, design);
  assert.deepEqual((await bind().list())[0].resources, []);
  assert.deepEqual(await bind().attachSaved(project, reviewId), design);
});
