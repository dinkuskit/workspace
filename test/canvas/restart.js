import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { chromium } from "@playwright/test";

test("two editors reopen a saved StoreHero in Workspace after the preview process exits", async t => {
  const file = "runs/project-" + crypto.randomUUID() + ".db";
  const browser = await chromium.launch();
  t.after(() => browser.close());

  async function preview(mode) {
    const child = fork("host.js", [file, mode]);
    const exit = once(child, "exit");
    async function stop() {
      if (child.connected) child.send("stop");
      assert.equal((await exit)[0], 0);
    }
    t.after(stop);
    const ready = await Promise.race([once(child, "message"), exit]);
    assert.ok(ready[0]?.origin, "preview failed to start");
    return { ...ready[0], stop, child };
  }

  async function login(host, name) {
    const tab = await browser.newPage({ viewport: { width: 1366, height: 880 } });
    tab.setDefaultTimeout(15000);
    await tab.goto(host.origin + "/" + name);
    await tab.getByText("Northline · Spring collection").waitFor();
    return tab;
  }

  async function save(tab, headline) {
    await tab.getByLabel("Headline").fill(headline);
    const response = tab.waitForResponse(r => r.url().endsWith("/versions"));
    await tab.getByText("Save version").click();
    const result = await response;
    assert.equal(result.status(), 200);
    const [saved] = (await result.json()).versions;
    await tab.getByText("Saved · " + saved.commit.slice(0, 12)).waitFor();
    return saved;
  }

  async function open(tab, saved) {
    await tab.getByText("Design · " + saved.design.revision.slice(-8)).click();
    await tab.getByText("Saved to project", { exact: true }).waitFor();
    const dawn = saved.previous ? "Out here early" : "Days on the ridge";
    for (const [i, text] of ["Find your trail", dawn].entries()) {
      const frame = tab.frameLocator("iframe").nth(i);
      assert.equal(await frame.locator('[data-canvas-block="starter-store-hero"] h1').textContent(), text);
      const img = frame.getByAltText("Sunrise over the ridge");
      assert.equal(await img.evaluate(async node => { await node.decode(); return node.naturalWidth; }), 400);
    }
  }

  async function move(tab, i, dx, dy) {
    const rect = await tab.locator("article").nth(i).boundingBox();
    await tab.mouse.move(rect.x + 65, rect.y + 120);
    await tab.mouse.down();
    await tab.mouse.move(rect.x + 65 + dx, rect.y + 120 + dy);
    await tab.mouse.up();
  }
  const cards = tab => tab.locator("article").evaluateAll(nodes =>
    nodes.map(n => [n.style.transform, n.querySelector("iframe").srcdoc, n.querySelector("s").textContent]));
  const first = await preview("start");
  const mira = await login(first, "mira");
  const earlier = await save(mira, "A field guide to the outdoors");
  const jon = await login(first, "jon");
  const current = await save(jon, "Packed for an early start");
  assert.equal(current.previous, earlier.commit);
  assert.notEqual(current.design.revision, earlier.design.revision);
  assert.notEqual(current.digest, earlier.digest);
  // Mira still holds the previous receipt. A stale form must not create a draft.
  await mira.getByLabel("Headline").fill("A stale edit");
  const conflict = mira.waitForResponse(r => r.url().endsWith("/save"));
  await mira.getByText("Save version").click();
  assert.equal((await conflict).status(), 409);
  await mira.getByText("Save unconfirmed. Reopen the project.").waitFor();
  await mira.reload();
  await open(mira, current);
  await open(jon, current);
  await mira.getByText("Mira · Jon").waitFor();
  await move(mira, 0, -12, 20);
  await jon.waitForFunction(() => document.querySelector("article").style.transform.includes("-12px"));
  await move(jon, 1, 20, -46);
  await mira.waitForFunction(() => document.querySelectorAll("article")[1].style.transform.includes("-46px"));
  await mira.getByText("Saved to project").waitFor();
  const before = await cards(mira);
  assert.deepEqual(before.map(c => c[0]), ["translate(-12px, 20px)", "translate(540px, -46px)"]);
  assert.equal(before[0][2], "Packed for an early start");
  await mira.screenshot({ path: "runs/before-restart.png" });
  await Promise.all([mira.close(), jon.close()]);
  await first.stop();

  const second = await preview("resume");
  assert.equal(second.live, first.live);
  assert.equal(second.draft, current.design.revision);
  assert.notEqual(second.draft, second.live);
  const reopened = await login(second, "mira");
  const other = await login(second, "jon");
  for (const tab of [reopened, other]) {
    await tab.getByText("Preview sleeping · Saved · " + current.commit.slice(0, 12)).waitFor();
    assert.equal(await tab.locator("[data-resource-meta]").count(), 2);
  }
  await reopened.screenshot({ path: "runs/workspace.png" });
  await open(reopened, current);
  await open(other, current);
  await reopened.getByText("Mira · Jon").waitFor();
  for (const tab of [reopened, other]) assert.deepEqual(await cards(tab), before);
  await reopened.screenshot({ path: "runs/reopened.png" });
  const ack = once(second.child, "message");
  second.child.send("revoke");
  assert.equal((await ack)[0], "revoked");
  await other.getByText("Access removed · check project permissions").waitFor();
  await other.screenshot({ path: "runs/revoked.png" });
  assert.equal(await other.locator("iframe").count(), 0);
  const status = await other.evaluate(async saved => (await fetch("/open", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify([saved.projectId, saved.commit]),
  })).status, current);
  assert.equal(status, 403);
  assert.deepEqual(await cards(reopened), before);
  await reopened.reload();
  await open(reopened, earlier);
  assert.equal((await cards(reopened))[0][2], "A field guide to the outdoors");
  t.diagnostic(JSON.stringify({ earlier, current, positions: before.map(c => c[0]), revoked: status }));
});
