import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { chromium } from "@playwright/test";
import workspace from "../dist/index.mjs";
import { reviewer } from "./approval.js";
import { buildSite, contentRows, forgetRevision, freePort, pluginRows, provisionReviewer, setRole, startSite } from "./site.js";

// Inside the package so the built server resolves the package's dependencies.
const runs = fileURLToPath(new URL("../.site/", import.meta.url));

async function until(check, label) {
  for (let left = 100; left; left--) {
    if (await check()) return;
    await new Promise(done => setTimeout(done, 100));
  }
  throw new Error(`Timed out: ${label}`);
}

test("Workspace in a real EmDash site", { timeout: 300_000 }, async t => {
  await mkdir(runs, { recursive: true });
  const data = await mkdtemp(`${runs}site-`);
  const port = await freePort();
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1400, height: 1200 } });
  let site;
  t.after(async () => {
    await browser.close();
    await site?.stop();
    await rm(data, { recursive: true, force: true });
  });

  // Each step builds on the site the previous one left, so the first failure ends the run.
  const step = async (name, run) => {
    let failed = false;
    await t.test(name, () => run().catch(error => { failed = true; throw error; }));
    if (failed) throw new Error(`Stopped after: ${name}`);
  };
  const restart = async options => {
    await site?.stop();
    site = await startSite({ data, port, ...options });
  };
  const settings = page.getByRole("complementary", { name: "Settings" });
  const button = name => settings.getByRole("button", { name, exact: true });
  const live = async () => (await fetch(`${site.url}/`)).text();
  const saved = () => pluginRows(data).flatMap(row => row.projects ?? [])
    .map(project => ({ name: project.name, resources: project.resources }));
  const openEditor = async (collection = "pages", slug = "home") => {
    await page.goto(`${site.url}/_emdash/admin/content/${collection}/${slug}`);
    const welcome = page.getByRole("button", { name: "Get Started" });
    await settings.or(welcome).first().waitFor({ timeout: 60_000 });
    // The welcome dialog can open just after the editor does.
    await page.waitForLoadState("networkidle");
    if (await welcome.isVisible()) await welcome.click();
    await settings.waitFor();
  };
  const openPanel = async (collection = "pages", slug = "home") => {
    await openEditor(collection, slug);
    await button("Projects").click();
    await button(collection === "pages" ? "Create and add page" : "Create and add entry").waitFor();
  };
  const create = async name => {
    await settings.getByLabel("New project").fill(name);
    await button("Create and add page").click();
    await until(() => saved().some(project => project.name === name && project.resources.length), `project ${name}`);
    await until(async () => await settings.getByLabel("New project").inputValue() === "", "cleared name");
  };
  const signIn = () => page.goto(`${site.url}/_emdash/api/auth/dev-bypass?redirect=/_emdash/admin`);

  let link;
  await step("adding a page to two projects stores links and writes no content", async () => {
    await restart({ workspace: true });
    const setup = await fetch(`${site.url}/_emdash/api/setup/dev-bypass`, { method: "POST", headers: { "X-EmDash-Request": "1" } });
    assert.equal(setup.status, 200);
    await signIn();
    const before = contentRows(data);
    await openPanel();
    await create("Spring launch");
    await create("Homepage refresh");
    const [entry] = before.pages;
    link = { v: 1, storeId: "site", owner: "canvas", kind: "design", id: entry.id, revision: entry.live_revision_id };
    assert.deepEqual(saved(), [
      { name: "Spring launch", resources: [link] },
      { name: "Homepage refresh", resources: [link] },
    ]);
    assert.deepEqual(contentRows(data), before);
  });

  await step("a link keeps its exact version when the page is edited and published", async () => {
    await page.getByRole("textbox", { name: "Title", exact: true }).fill("Spring home");
    await page.getByRole("button", { name: "Publish changes" }).click({ timeout: 10_000 });
    await page.getByRole("dialog", { name: "Publish changes?" }).getByRole("button", { name: "Publish changes" }).click();
    await until(async () => /<title>Spring home<\/title>/.test(await live()), "published title");
    assert.deepEqual(saved()[0].resources, [link]);
    await page.goto(`${site.url}/_emdash/admin/plugins/${workspace.id}/projects`);
    await page.getByText(/Home — linked published version from .* \(pages\)\. Live page is now "Spring home"/).first().waitFor();
    assert.equal(await page.getByRole("link", { name: "Open current page" }).count(), 2);
    await page.getByRole("button", { name: "Inspect linked version" }).first().click();
    await page.getByText("Linked version (read-only)").waitFor();
    await page.getByText("Spring home", { exact: true }).waitFor();
    await page.getByText(link.revision, { exact: true }).waitFor();
    await page.getByRole("button", { name: "Close version view" }).click();
  });

  await step("native MCP discovery, scoped dispatch, signed CAS and Editor HTTP denial in workerd", async () => {
    const before = contentRows(data);
    const api = `${site.url}/_emdash/api`;
    const headers = { "X-EmDash-Request": "1" };
    const tokenResponse = await page.request.post(`${api}/admin/api-tokens`, {
      headers, data: { name: "Workspace test", scopes: [`mcp:tools:${workspace.id}`] },
    });
    assert.equal(tokenResponse.status(), 201);
    const { data: { token, info } } = await tokenResponse.json();
    const rpc = async (method, params) => {
      const response = await fetch(`${api}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json, text/event-stream", "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      assert.equal(response.status, 200);
      const text = await response.text();
      const message = JSON.parse(text.split("\n").find(line => line.startsWith("data: "))?.slice(6) ?? text);
      assert.equal(message.error, undefined);
      return message.result;
    };
    const tools = async () => (await rpc("tools/list", {})).tools.map(t => t.name).filter(n => n.startsWith(`${workspace.id}__`));
    const call = async (name, args) => {
      const result = await rpc("tools/call", { name: `${workspace.id}__workspace_${name}`, arguments: args });
      assert.ok(!result.isError, result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    assert.deepEqual(await tools(), []);
    const consent = await page.request.put(`${api}/admin/plugins/${workspace.id}/mcp`, { headers, data: { enabled: true } });
    assert.equal(consent.status(), 200);
    assert.deepEqual((await tools()).sort(), workspace.mcp.tools.map(t => `${workspace.id}__${t.name}`).sort());
    const { projects, revision } = await call("projects_list", {});
    assert.equal(projects.length, 2);
    const shown = await call("project_show", projects[0]);
    assert.deepEqual(shown.resources, [{ collection: "pages", entryId: link.id, pinnedRevision: link.revision,
      state: "different", publishedRevision: before.pages[0].live_revision_id }]);
    const proposal = await call("share_finding", {
      ...projects[0], collection: "pages", entryId: link.id, revision: before.pages[0].live_revision_id,
      finding: "review", audience: "site-editors",
    });
    assert.equal(proposal.proposal.status, "pending");
    const { config, approve } = reviewer();
    const create = approve(info.userId, { name: "Test project", expectedRevision: revision, idempotencyKey: "create" });
    assert.equal((await call("project_create", create)).error, "Not authorized");
    provisionReviewer(data, config);
    const created = await call("project_create", create);
    assert.equal(created.ok, true);
    assert.deepEqual(await call("project_create", create), created);
    const archive = approve(info.userId, { projectId: created.projectId,
      expectedRevision: (await call("projects_list", {})).revision, idempotencyKey: "archive" });
    assert.deepEqual(await call("project_archive", archive), created);
    assert.equal(saved().length, 2);
    assert.deepEqual(contentRows(data), before);
    setRole(data, 40);
    await signIn();
    for (const [operation, input] of [["create", create], ["archive", archive]]) {
      const response = await page.request.post(`${api}/plugins/${workspace.id}/mcp/project/${operation}`, { headers, data: input });
      assert.equal(response.status(), 403);
    }
    assert.equal((await call("projects_list", {})).projects.length, 2);
    setRole(data, 50);
    await signIn();
  });

  await step("a same-slug custom collection entry keeps its own collection, fields and blank value", async () => {
    await openPanel("notes", "home");
    await button("Add published version").click();
    await until(() => saved()[0].resources.length === 2, "custom entry linked");
    await page.goto(`${site.url}/_emdash/admin/plugins/${workspace.id}/projects`);
    await page.getByText(/Same-slug note — linked published version from .* \(notes\)\. Matches the live entry in EmDash\./).waitFor();
    assert.equal(await page.getByRole("link", { name: "Open current entry" }).count(), 1);
    await page.getByRole("button", { name: "Inspect linked version" }).nth(1).click();
    await page.getByText("/media/plate-01.jpg", { exact: true }).waitFor();
    await page.getByText("Blank (empty)", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Close version view" }).click();
    await openPanel("notes", "home");
    await button("Remove from project").click();
    await until(() => saved()[0].resources.length === 1, "custom entry unlinked");
  });

  await step("pins survive restart; losing edit access denies reads and changes until restored", async () => {
    const before = contentRows(data);
    const projects = saved();
    const post = (route, data) => page.request.post(`${site.url}/_emdash/api/plugins/${workspace.id}/${route}`, {
      headers: { "X-EmDash-Request": "1" }, data,
    });
    setRole(data, 10);
    await restart({ workspace: true });
    await signIn();
    for (const route of ["admin", "editor/panel"]) {
      for (const input of [
        { type: "page_load" },
        { type: "block_action", action_id: "inspect", value: { project: "missing", id: link.id, revision: link.revision } },
        { type: "form_submit", action_id: "create", values: { name: "Denied" } },
      ]) {
        const response = await post(route, input);
        assert.equal(response.status(), 403);
        const body = await response.text();
        assert.equal(JSON.parse(body).error.code, "FORBIDDEN");
        assert.ok(!body.includes("Spring home") && !body.includes("plate-01.jpg"));
      }
    }
    assert.deepEqual(saved(), projects);
    setRole(data, 50);
    await signIn();
    assert.equal((await post("admin", { type: "page_load" })).status(), 200);
    await openPanel();
    await settings.getByText(/Live page is now "Spring home"/).first().waitFor();
    assert.deepEqual(saved(), projects);
    assert.deepEqual(contentRows(data), before);
  });

  await step("removing one link leaves the page and the other project alone", async () => {
    const before = contentRows(data);
    await openPanel();
    await button("Remove from project").first().click();
    await until(() => saved()[0].resources.length === 0, "removed link");
    assert.deepEqual(saved()[1].resources, [link]);
    assert.deepEqual(contentRows(data), before);
  });

  await step("a link to a version EmDash no longer keeps is labeled and can be removed", async () => {
    forgetRevision(data, link.revision);
    const before = contentRows(data);
    await openPanel();
    await settings.getByText(/This version is no longer kept by EmDash/).waitFor();
    await button("Inspect linked version").click();
    await settings.getByText("Linked version unavailable").waitFor();
    await settings.getByText(/No newer version or draft was substituted\./).waitFor();
    await button("Close version view").click();
    await button("Remove from project").click();
    await until(() => saved().every(project => project.resources.length === 0), "removed old link");
    assert.deepEqual(contentRows(data), before);
  });

  await step("the production build runs the sandbox on the same data", async () => {
    await buildSite({ data });
    await restart({ workspace: true, mode: "production" });
    await openPanel();
    await create("Made in production");
    assert.equal(saved().length, 3);
  });

  await step("removing Workspace leaves pages, drafts and editing intact", async () => {
    await restart({ workspace: true });
    await signIn();
    await openEditor();
    await page.getByRole("textbox", { name: "Title", exact: true }).fill("Unpublished title");
    const revisions = contentRows(data).revisions.length;
    await until(() => contentRows(data).revisions.length > revisions, "draft before removal");
    await button("Projects").click();
    await settings.getByText(/Still live; the editor has unpublished changes not in this link\./).waitFor();
    const before = contentRows(data);
    await restart({ workspace: false });
    await signIn();
    await openEditor();
    assert.equal(await button("Projects").count(), 0);
    assert.equal(await page.getByRole("textbox", { name: "Title", exact: true }).inputValue(), "Unpublished title");
    assert.deepEqual(contentRows(data), before);
    assert.match(await live(), /<title>Spring home<\/title>/);
  });
});
