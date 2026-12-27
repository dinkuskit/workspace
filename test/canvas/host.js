// Loopback only. Both synthetic editors can edit this one test project.
// Run from the staged Canvas checkout. A fresh process gets only a storage path.
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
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
const blockKey = "starter-store-hero";
const initial = mode === "start";
function setup(home) {
  const hero = home.data.layout.find(b => b._key === blockKey);
  Object.assign(hero, { image: { id: "sunrise", src: "/ridge.svg", alt: "Sunrise over the ridge" }, facts: [],
    eyebrow: "Northline  /  Field goods", deck: "Day packs and layers for the trail ahead.",
    primary_label: "Shop packs", secondary_label: "Explore gear" });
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
function editor(request) {
  return canvas({ db, blockKey, storeId: "demo", entryId: home.id, actor: () => member(request), coEditing: false });
}
const storage = new PluginStorageRepository(db, "dinkus-workspace", "projects", []);
const git = await simulator(resolve(file + ".artifacts"));
const template = "80427cf38a316cb7d70e47c991f571d386b75e39";
const boards = new Map();
const workspace = request => projects(bindings(request));
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
function bindings(request) {
  return {
    storeId: "demo", storage, authorize: async () => !!await member(request),
    resolve: async ref => !!await editor(request).open(ref),
    async inspect(resource, projectId, pinned) {
      const source = await readFile("runs/store/starter/src/features/store-shell/blocks/StoreHero.astro");
      if (pinned && pinned !== template ||
          hash(source) !== "ff60cbf3c18b4e812ebf16831c0bb3b57e6e17e9033efc026e78844dec68b680") return null;
      // Recheck the retained comparison via Canvas. Include both documents
      // and their embedded media, independent of placements or presence.
      const { preview } = await projectComparison({ db, projectId, resource, workspace, member }).resolve(request);
      return { template, digest: hash(JSON.stringify(["ridge", "dawn"].map(preview))) };
    },
  };
}

async function save(request, projectId, headline) {
  if (!initial) throw new Error("Preview sleeping");
  const { renderOptions } = await import("./test/board/render.js");
  const port = editor(request);
  const design = await port.save(await port.review((await port.open()).base, headline));
  const { base, headline: before, blockType, blockVersion } = await port.open(design);
  const target = { design, blockKey, blockType, blockVersion, base, before, field: "headline" };
  const pair = { resource: design, block: blockKey, base, options: [
    { id: "ridge", headline: "Find your trail", label: "Option A", by: "Mira", target },
    { id: "dawn", headline: before.startsWith("Packed") ? "Out here early" : "Days on the ridge", label: "Option B", by: "Jon", target },
  ] };
  const { layout } = (await new RevisionRepository(db).findById(design.revision)).data;
  // A synthetic illustration available only during the initial render.
  const art = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 320" width="400" height="320">
    <path fill="#f0c489" d="M0 0h400v320H0z"/><circle cx="275" cy="92" r="53" fill="#fff4cf"/>
    <path fill="#bc613d" d="M0 210L132 52l120 128 80-63 68 79v124H0"/>
    <path fill="#305d54" d="M0 124l90 67 46-22 100 51 164-82v182H0"/>
    <path fill="#163336" d="M0 254l94-44 130 70 176-62v102H0"/>
  </svg>`;
  const previews = await renderOptions({ ...pair, layout }, true);
  for (const id of Object.keys(previews)) {
    previews[id] = previews[id].replace("/ridge.svg", "data:image/svg+xml;base64," + Buffer.from(art).toString("base64"));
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
      async open(id, ref) {
        const result = await call("open", id, receipt(ref));
        path = "/board/" + result.revision;
        return result;
      },
    });
    if (${initial}) {
      const form = document.createElement("form");
      form.innerHTML = '<label>Headline <input required></label><button>Save version</button>';
      form.onsubmit = async event => {
        event.preventDefault();
        try {
          await call("save", id, head, form.querySelector("input").value);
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
    const [id, value, headline] = await request.json();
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
      async "/save"() {
        const port = history(id);
        if (await port.head() !== value) throw new Error("History changed");
        return port.save(await save(request, id, headline), value);
      },
    };
    const result = await actions[req.url]();
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result ?? null));
  } catch (e) {
    res.writeHead(e.message === "Access denied" ? 403 : e.message === "History changed" ? 409 : 500).end();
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
