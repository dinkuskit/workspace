import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fork } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { chromium } from "@playwright/test";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");

test("two editors reopen multi-section comparisons, download a portable checkpoint, and apply an option after restart", async t => {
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
    const tab = await browser.newPage({ viewport: { width: 1366, height: 880 }, acceptDownloads: true });
    tab.setDefaultTimeout(15000);
    await tab.goto(host.origin + "/" + name);
    await tab.getByText("Northline · Spring collection").waitFor();
    return tab;
  }

  async function save(tab, copy, section = "hero") {
    await tab.getByLabel("Copy").fill(copy);
    await tab.getByLabel("Section").selectOption(section);
    const response = tab.waitForResponse(r => r.url().endsWith("/versions"));
    await tab.getByText("Save version").click();
    const result = await response;
    assert.equal(result.status(), 200);
    const [saved] = (await result.json()).versions;
    await tab.getByText("Saved · " + saved.commit.slice(0, 12)).waitFor();
    return saved;
  }

  async function openHero(tab, saved) {
    await tab.getByText("Design · " + saved.design.revision.slice(-8)).click();
    await tab.getByText("Saved to project", { exact: true }).waitFor();
    for (const [i, text] of ["Find your trail", "Days on the ridge"].entries()) {
      const frame = tab.frameLocator("iframe").nth(i);
      assert.equal(await frame.locator('[data-canvas-block="starter-store-hero"] h1').textContent(), text);
      const img = frame.getByAltText("Sunrise over the ridge");
      assert.equal(await img.evaluate(async node => { await node.decode(); return node.naturalWidth; }), 400);
    }
  }

  async function openSpecs(tab, saved) {
    await tab.getByText("Design · " + saved.design.revision.slice(-8)).click();
    await tab.getByText("Saved to project", { exact: true }).waitFor();
    for (const [i, text] of ["Field specs", "Built to last"].entries()) {
      const frame = tab.frameLocator("iframe").nth(i);
      assert.equal(await frame.locator('[data-canvas-block="starter-specs"] h2').textContent(), text);
    }
  }

  async function move(tab, i, dx, dy) {
    const rect = await tab.locator("article").nth(i).boundingBox();
    await tab.mouse.move(rect.x + 65, rect.y + 80);
    await tab.mouse.down();
    await tab.mouse.move(rect.x + 65 + dx, rect.y + 80 + dy);
    await tab.mouse.up();
  }
  const cards = tab => tab.locator("article").evaluateAll(nodes =>
    nodes.map(n => [n.style.transform, n.querySelector("iframe").srcdoc, n.querySelector("s").textContent]));

  const first = await preview("start");
  const mira = await login(first, "mira");
  const earlier = await save(mira, "A field guide to the outdoors", "hero");
  const jon = await login(first, "jon");
  const current = await save(jon, "Gear specifications", "specs");
  assert.equal(current.previous, earlier.commit);
  assert.notEqual(current.design.revision, earlier.design.revision);
  assert.notEqual(current.digest, earlier.digest);

  // Mira still holds the previous receipt. A stale form must not create a draft.
  await mira.getByLabel("Copy").fill("A stale edit");
  const conflict = mira.waitForResponse(r => r.url().endsWith("/save"));
  await mira.getByText("Save version").click();
  assert.equal((await conflict).status(), 409);
  await mira.getByText("Save unconfirmed. Reopen the project.").waitFor();

  // Move cards on the StoreHero comparison first.
  await mira.reload();
  await openHero(mira, earlier);
  await openHero(jon, earlier);
  await mira.getByText("Mira · Jon").waitFor();
  await move(mira, 0, -12, 20);
  await jon.waitForFunction(() => document.querySelector("article").style.transform.includes("-12px"));
  await move(jon, 1, 20, -46);
  await mira.waitForFunction(() => document.querySelectorAll("article")[1].style.transform.includes("-46px"));
  const heroBefore = await cards(mira);
  assert.deepEqual(heroBefore.map(c => c[0]), ["translate(-12px, 20px)", "translate(540px, -46px)"]);
  assert.equal(heroBefore[0][2], "A field guide to the outdoors");

  // Move cards on the SpecTable comparison and verify placements stay isolated.
  await mira.reload();
  await jon.reload();
  await openSpecs(mira, current);
  await openSpecs(jon, current);
  await mira.getByText("Mira · Jon").waitFor();
  await move(mira, 0, 18, -10);
  await jon.waitForFunction(() => document.querySelector("article").style.transform.includes("18px"));
  const specsBefore = await cards(mira);
  assert.deepEqual(specsBefore.map(c => c[0]), ["translate(18px, -10px)", "translate(520px, 0px)"]);
  assert.equal(specsBefore[0][2], "Gear specifications");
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

  // Sleeping preview keeps the portable checkpoint download available and digest-verified.
  async function downloadBundle(tab, saved) {
    const row = tab.getByRole("button", { name: "Design · " + saved.design.revision.slice(-8) }).locator("..");
    const downloadPromise = tab.waitForEvent("download");
    await row.getByRole("button", { name: "Download design" }).click();
    const download = await downloadPromise;
    return JSON.parse(await readFile(await download.path(), "utf8"));
  }
  const bundle = await downloadBundle(reopened, current);
  assert.equal(bundle.v, 1);
  assert.equal(bundle.commit, current.commit);
  assert.equal(bundle.previous, earlier.commit);
  assert.equal(bundle.template, "84b5946d58aba12e72a47a8dffd62655cb54a86b");
  assert.equal(bundle.blockKey, "starter-specs");
  assert.equal(bundle.field, "heading");
  assert.equal(hash(JSON.stringify(bundle.previews.map(p => p.html))), current.digest);
  const heroBundle = await downloadBundle(reopened, earlier);
  assert.equal(heroBundle.blockKey, "starter-store-hero");
  assert.equal(heroBundle.field, "headline");
  assert.ok(heroBundle.previews[0].html.includes("data:image/svg+xml;base64,"));
  assert.equal(hash(JSON.stringify(heroBundle.previews.map(p => p.html))), earlier.digest);

  await openSpecs(reopened, current);
  await openSpecs(other, current);
  await reopened.getByText("Mira · Jon").waitFor();
  for (const tab of [reopened, other]) assert.deepEqual(await cards(tab), specsBefore);
  await reopened.screenshot({ path: "runs/reopened.png" });

  // Revoking Jon blocks open, download and apply while leaving Mira intact.
  const ack = once(second.child, "message");
  second.child.send("revoke");
  assert.equal((await ack)[0], "revoked");
  await other.getByText("Access removed · check project permissions").waitFor();
  await other.screenshot({ path: "runs/revoked.png" });
  assert.equal(await other.locator("iframe").count(), 0);
  for (const [endpoint, body] of [
    ["/open", [current.projectId, current.commit]],
    ["/download", [current.projectId, current.commit]],
    ["/apply", [current.projectId, current.commit, "specs-a"]],
  ]) {
    const status = await other.evaluate(async ([ep, payload]) => (await fetch(ep, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    })).status, [endpoint, body]);
    assert.equal(status, 403, `expected 403 from ${endpoint}`);
  }
  assert.deepEqual(await cards(reopened), specsBefore);

  // Mira can still reopen the earlier StoreHero comparison with intact SVG and placements.
  await reopened.reload();
  await openHero(reopened, earlier);
  assert.deepEqual(await cards(reopened), heroBefore);

  // Mira applies a saved SpecTable option as a new EmDash draft without touching live.
  const appliedResp = await reopened.evaluate(async saved => {
    const res = await fetch("/apply", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify([saved.projectId, saved.commit, "specs-a"]),
    });
    return { status: res.status, body: res.ok ? await res.json() : null };
  }, current);
  assert.equal(appliedResp.status, 200);
  assert.equal(appliedResp.body.blockKey, "starter-specs");
  assert.equal(appliedResp.body.field, "heading");
  assert.equal(appliedResp.body.value, "Field specs");
  assert.notEqual(appliedResp.body.design.revision, second.live);

  // Applying a stale option against the updated draft base must fail closed.
  const staleApply = await reopened.evaluate(async saved => (await fetch("/apply", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify([saved.projectId, saved.commit, "specs-b"]),
  })).status, current);
  assert.equal(staleApply, 409);

  t.diagnostic(JSON.stringify({
    earlier: earlier.commit,
    current: current.commit,
    bundleDigest: bundle.digest,
    heroPositions: heroBefore.map(c => c[0]),
    specsPositions: specsBefore.map(c => c[0]),
    applied: appliedResp.body,
    staleApply,
  }));
});
