// Loopback only. Both synthetic editors can edit this one test project.
// Run from the staged Canvas checkout. A fresh process gets only a storage path.
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { Kysely } from "kysely";
import { createDialect } from "emdash/db/sqlite";
import { ContentRepository, RevisionRepository, PluginStorageRepository } from "emdash";
import { canvas } from "./src/index.js";
import { projectBoard } from "./src/board/host.js";
import { store } from "./test/helpers/store.js";
import { projectComparison } from "./src/board/project.js";
import { workspace as projects } from "../../src/index.js";
import { simulator } from "../../test/artifacts-host.js";

const [, , file, mode] = process.argv;
const db = new Kysely({ dialect: createDialect({ url: "file:" + file }) });
const heroKey = "starter-store-hero";
const specsKey = "starter-specs";
const initial = mode === "start";
function setup(home) {
  const hero = home.data.layout.find(b => b._key === heroKey);
  Object.assign(hero, { image: { id: "sunrise", src: "/ridge.svg", alt: "Sunrise over the ridge" }, facts: [],
    eyebrow: "Northline  /  Field goods", deck: "Day packs and layers for the trail ahead.",
    primary_label: "Shop packs", secondary_label: "Explore gear" });
  home.data.layout.push({
    _type: "spec_table",
    _version: 1,
    _key: specsKey,
    heading: "Specifications",
    rows: [
      { label: "Weight", value: "420 g" },
      { label: "Volume", value: "24 L" },
    ],
  });
}
if (initial) await store({ after() {} }, db, { seed: "store", setup });
const pages = new ContentRepository(db);
const home = await pages.findBySlug("pages", "home");
const editors = new Map([["fixture=mira", "merchant"], ["fixture=jon", "other-editor"]]);
async function member(request) {
  const id = editors.get(request.headers.get("cookie"));
  if (!id) return null;
  const user = await db.selectFrom("users").select(["role", "disabled"]).where("id", "=", id).executeTakeFirst();
  return user && !user.disabled && { storeId: "demo", id, role: user.role, name: id === "merchant" ? "Mira" : "Jon" };
}
function editor(request, blockKey = heroKey, field = "headline", resolveOption) {
  return canvas({ db, blockKey, field, storeId: "demo", entryId: home.id, actor: () => member(request), coEditing: false, resolveOption });
}
const storage = new PluginStorageRepository(db, "dinkus-workspace", "projects", []);
const comparisons = new PluginStorageRepository(db, "dinkus-canvas", "comparisons", []);
const git = await simulator(resolve(file + ".artifacts"));
const template = "84b5946d58aba12e72a47a8dffd62655cb54a86b";
const blockHashes = {
  "runs/store/starter/src/features/store-shell/blocks/StoreHero.astro": "844006e36d9f8fe6691c8f2d270a8a2fa21edd5fc34c5464fbba949073c2ce68",
  "runs/store/starter/src/features/store-shell/blocks/SpecTable.astro": "61ff1d665ba1887c619bec8608f372b0af1c0ff1422a277bc77411e895f1cf74",
};
const boards = new Map();
const workspace = request => projects(bindings(request));
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

async function readVerified(request, projectId, resource) {
  // Recheck workspace access and Canvas SHA-256 checksum before reading stored pair metadata.
  const { preview } = await projectComparison({ db, projectId, resource, workspace, member }).resolve(request);
  const key = JSON.stringify([resource.storeId, projectId, resource.id, resource.revision]);
  const saved = await comparisons.get(key);
  if (saved?.data?.v !== 1 || !saved.data.pair?.options?.length) throw new Error("Comparison unavailable");
  return { pair: saved.data.pair, preview };
}

function bindings(request) {
  return {
    storeId: "demo", storage, authorize: async () => !!await member(request),
    resolve: async ref => !!await editor(request).open(ref),
    async inspect(resource, projectId, pinned) {
      if (pinned && pinned !== template) return null;
      for (const [path, expected] of Object.entries(blockHashes)) {
        if (hash(await readFile(path)) !== expected) return null;
      }
      // Recheck the retained comparison via Canvas. Include both documents
      // and their embedded media, independent of placements or presence.
      const { pair, preview } = await readVerified(request, projectId, resource);
      return { template, digest: hash(JSON.stringify(pair.options.map(o => preview(o.id)))) };
    },
  };
}

async function renderSpecTable(pair, layout) {
  const { transform } = await import("@astrojs/compiler-rs");
  const { experimental_AstroContainer } = await import("astro/container");
  const file = "runs/store/starter/src/features/store-shell/blocks/SpecTable.astro";
  const { css, code } = await transform(await readFile(file, "utf8"), {
    filename: "SpecTable.astro", internalURL: "astro/compiler-runtime", resolvePath: path => path,
  });
  const module = `runs/BoardSpecTable-${process.pid}.mjs`;
  await writeFile(module, code.replace(/^import "SpecTable\.astro\?astro&type=style.*$/gm, ""));
  const { default: SpecTable } = await import(`./${module}`);
  const astro = await experimental_AstroContainer.create();
  const index = layout.findIndex(block => block._key === pair.block);
  if (index === -1) throw new Error("Expected keyed spec_table");
  const previews = {};
  for (const option of pair.options) {
    const value = { ...layout[index], heading: option.value };
    const markup = await astro.renderToString(SpecTable, { props: { index, value, blockKey: pair.block } });
    previews[option.id] = `<!doctype html><html lang="en"><style>body{margin:16px 24px;color:#192b34;font-family:system-ui}${css.join("\n")}</style>${markup}</html>`;
  }
  return previews;
}

async function save(request, projectId, value, section = "hero") {
  if (!initial) throw new Error("Preview sleeping");
  const isSpecs = section === "specs";
  const blockKey = isSpecs ? specsKey : heroKey;
  const field = isSpecs ? "heading" : "headline";
  const port = editor(request, blockKey, field);
  const design = await port.save(await port.review((await port.open()).base, value));
  const { base, value: before, blockType, blockVersion } = await port.open(design);
  const target = { design, blockKey, blockType, blockVersion, base, before, field };
  const pair = isSpecs
    ? { resource: design, block: blockKey, field, base, options: [
      { id: "specs-a", value: "Field specs", label: "Option A", by: "Mira", target },
      { id: "specs-b", value: "Built to last", label: "Option B", by: "Jon", target },
    ] }
    : { resource: design, block: blockKey, base, options: [
      { id: "ridge", headline: "Find your trail", label: "Option A", by: "Mira", target },
      { id: "dawn", headline: "Days on the ridge", label: "Option B", by: "Jon", target },
    ] };
  const { layout } = (await new RevisionRepository(db).findById(design.revision)).data;
  let previews;
  if (isSpecs) {
    previews = await renderSpecTable(pair, layout);
  } else {
    const { renderOptions } = await import("./test/board/render.js");
    // A synthetic illustration available only during the initial render.
    const art = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 320" width="400" height="320">
      <path fill="#f0c489" d="M0 0h400v320H0z"/><circle cx="275" cy="92" r="53" fill="#fff4cf"/>
      <path fill="#bc613d" d="M0 210L132 52l120 128 80-63 68 79v124H0"/>
      <path fill="#305d54" d="M0 124l90 67 46-22 100 51 164-82v182H0"/>
      <path fill="#163336" d="M0 254l94-44 130 70 176-62v102H0"/>
    </svg>`;
    previews = await renderOptions({ ...pair, layout }, true);
    for (const id of Object.keys(previews)) {
      previews[id] = previews[id].replace("/ridge.svg", "data:image/svg+xml;base64," + Buffer.from(art).toString("base64"));
    }
  }
  const board = projectBoard({ db, projectId, resource: design, origin, workspace, member });
  return board.save(request, pair, previews);
}

const text = path => readFile(path, "utf8");
const html = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
  <style>body{margin:0}${await text("../../src/projects.css")}${await text("src/board/view.css")}</style>
  <div data-workspace></div><div id="canvas"></div>
  <script type="module">
    ${await text("../../src/projects.js")}
    ${await text("src/board/view.js")}
    const picker = document.querySelector("[data-workspace]");
    const call = async (op, ...params) => {
      const result = await fetch("/" + op, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(params) });
      if (!result.ok) throw new Error("Project unavailable");
      return result.json();
    };
    let path;
    picker.addEventListener("resource-open", () => {
      picker.hidden = true;
      mountBoard(document.querySelector("#canvas"), connectBoard(path));
    });
    const { id, head, versions } = await call("versions");
    const receipt = ref => versions.find(v => v.design.revision === ref.revision)?.commit;
    await mountProjects(picker, {
      list: () => call("list"), create: name => call("create", name),
      remove: (...args) => call("remove", ...args),
      describe: (_, ref) => ({ state: "${initial ? "awake" : "sleeping"}", receipt: receipt(ref)?.slice(0, 12) }),
      async download(projectId, ref) {
        const bundle = await call("download", projectId, receipt(ref));
        const blob = new Blob([JSON.stringify(bundle)], { type: "application/json" });
        const link = Object.assign(document.createElement("a"), {
          href: URL.createObjectURL(blob),
          download: "checkpoint-" + bundle.commit.slice(0, 12) + ".json",
        });
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      },
      async open(projectId, ref) {
        const result = await call("open", projectId, receipt(ref));
        path = "/board/" + result.revision;
        return result;
      },
    });
    if (${initial}) {
      const form = document.createElement("form");
      form.innerHTML = '<label>Copy <input required></label><select aria-label="Section"><option value="hero">Hero headline</option><option value="specs">Specs heading</option></select><button>Save version</button>';
      form.onsubmit = async event => {
        event.preventDefault();
        try {
          await call("save", id, head, form.querySelector("input").value, form.querySelector("select").value);
          location.reload();
        } catch {
          picker.querySelector("[role=status]").textContent = "Save unconfirmed. Reopen the project.";
        }
      };
      picker.append(form);
    }
  </script>`;

const server = createServer(async (req, res) => {
  if (req.headers.host !== new URL(origin).host) return res.writeHead(403).end();
  res.setHeader("Cache-Control", "private, no-store");
  if (req.url === "/mira" || req.url === "/jon") {
    res.setHeader("Set-Cookie", "fixture=" + req.url.slice(1) + "; SameSite=Strict; HttpOnly; Path=/");
    return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
  }
  if (req.method !== "POST" || req.headers.origin !== origin ||
      req.headers["content-type"] !== "application/json") return res.writeHead(403).end();
  const request = new Request(origin + req.url, { method: "POST", headers: req.headers, body: req, duplex: "half" });
  try {
    if (req.url.startsWith("/board/")) {
      const result = await boards.get(req.url.slice(7)).handle(request);
      return res.writeHead(result.status, Object.fromEntries(result.headers)).end(await result.text());
    }
    const ws = workspace(request);
    const [id, value, copy, section] = await request.json();
    const history = projectId => git.bind({ ...bindings(request), projectId });
    const actions = {
      "/list": ws.list, "/create": () => ws.create(id), "/remove": () => ws.remove(id, value),
      async "/versions"() {
        const [project] = await ws.list();
        const port = history(project.id);
        const versions = [];
        for (let v = await port.open(); v; v = v.previous && await port.open(v.previous)) versions.push(v);
        return { id: project.id, head: versions[0]?.commit ?? null, versions };
      },
      async "/open"() {
        const { design } = await history(id).open(value);
        if (!boards.has(design.revision)) boards.set(design.revision,
          projectBoard({ db, projectId: id, resource: design, origin, workspace, member }));
        return design;
      },
      async "/download"() {
        const checkpoint = await history(id).open(value);
        const { pair, preview } = await readVerified(request, id, checkpoint.design);
        return {
          v: 1,
          projectId: id,
          design: checkpoint.design,
          commit: checkpoint.commit,
          previous: checkpoint.previous,
          template: checkpoint.template,
          digest: checkpoint.digest,
          blockKey: pair.block,
          field: pair.field ?? "headline",
          options: pair.options,
          previews: pair.options.map(o => ({ id: o.id, html: preview(o.id) })),
        };
      },
      async "/apply"() {
        // Apply a verified comparison option directly as a new EmDash draft without the renderer.
        const checkpoint = await history(id).open(value);
        const { pair } = await readVerified(request, id, checkpoint.design);
        const optionId = copy;
        const port = editor(
          request,
          pair.block,
          pair.field ?? "headline",
          wanted => pair.options.find(o => o.id === wanted) ?? null,
        );
        const current = await port.open();
        const review = await port.reviewOption(current.base, optionId);
        const saved = await port.save(review);
        const updated = await port.open(saved);
        return { design: saved, blockKey: updated.blockKey, field: updated.field, value: updated.value };
      },
      async "/save"() {
        const port = history(id);
        if (await port.head() !== value) throw new Error("History changed");
        return port.save(await save(request, id, copy, section), value);
      },
    };
    const result = await actions[req.url]();
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result ?? null));
  } catch (e) {
    const status = e.message === "Access denied" ? 403
      : e.message === "History changed" || e.message.includes("Option changed") ? 409
        : 500;
    res.writeHead(status).end();
  }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = "http://127.0.0.1:" + server.address().port;
if (initial) {
  await git.create();
  const mira = new Request(origin, { headers: { cookie: "fixture=mira" } });
  await workspace(mira).create("Northline · Spring collection");
}
process.send({ origin, live: home.liveRevisionId, draft: home.draftRevisionId });
process.on("message", async command => {
  if (command === "revoke") {
    await db.updateTable("users").set({ disabled: 1 }).where("id", "=", "other-editor").execute();
    return process.send("revoked");
  }
  server.close();
  server.closeAllConnections();
  await git.close();
  await db.destroy();
  process.disconnect();
});