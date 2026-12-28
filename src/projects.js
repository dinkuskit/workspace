const nameHint = "Enter a project name of up to 100 characters.";
const keepListErrors = new Set(["Preview sleeping", "Save unconfirmed"]);

// Only translate known operation failures. Transport errors can contain private details.
function guidance(error) {
  switch (error?.message) {
    case "Invalid name": return nameHint;
    case "Projects changed. Reload and try again.": return "Projects changed. Reload and try again.";
    case "Access denied": return "You don’t have access to this action. Reload to check your permissions.";
    case "Project unavailable": return "Project unavailable. Reload your projects.";
    case "Saved Design unavailable": return "Saved Design unavailable. Reopen the design.";
    case "Resource unavailable": return "Resource unavailable. Reload to check your access.";
    case "Preview sleeping": return "Preview is sleeping. Your last confirmed save is still available.";
    case "Save unconfirmed": return "Save was not confirmed. Your earlier confirmed save was kept.";
  }
}

async function readMeta(port, projectId, ref) {
  if (typeof port.describe !== "function") return null;
  try {
    const info = await port.describe(projectId, ref);
    return info && typeof info === "object" ? info : null;
  } catch {
    return null;
  }
}

function formatMeta(info) {
  const parts = [];
  if (info.state === "sleeping") parts.push("Preview sleeping");
  else if (info.state === "awake") parts.push("Preview awake");
  if (typeof info.receipt === "string") {
    const receipt = info.receipt.trim().slice(0, 80);
    if (receipt) parts.push("Saved · " + receipt);
  }
  if (info.unconfirmed === true) parts.push("Save unconfirmed");
  return parts.join(" · ");
}

// Bind to a request-scoped port. Opening returns identity only. The owner
// must authorize its own view or action again when handling resource-open.
export function mountProjects(root, port, selected) {
  return mount(root, port, selected && (id => port.add(id, selected)));
}

// The host keeps the receipt ID across remounts. Only an explicit click
// links a Design. Retrying the link never invokes a draft operation.
export function mountSavedDesign(root, port, reviewId) {
  return mount(root, port, id => port.attachSaved(id, reviewId), true);
}

async function mount(root, port, attach, saved = false) {
  // A late response from an older selection must not block a remount.
  const view = document.createElement("div");
  root.replaceChildren(view);
  view.innerHTML = `
    <h2>${saved ? "Add saved Design to a project" : "Projects"}</h2>
    <form><label>New project <input required maxlength="100"></label><button>Create</button></form>
    <p role="status"></p><div></div>`;
  const form = view.querySelector("form");
  const input = form.querySelector("input");
  const status = view.querySelector("[role=status]");
  const list = view.querySelector("div");
  const canDownload = typeof port.download === "function";
  let refreshGen = 0;

  function button(label, action, retryLink = false) {
    const control = document.createElement("button");
    control.type = "button";
    control.textContent = label;
    control.onclick = () => run(action, retryLink);
    return control;
  }

  async function refresh() {
    const gen = ++refreshGen;
    const projects = await port.list();
    if (!root.contains(view) || gen !== refreshGen) return;
    const sections = [];
    const pendingMeta = [];
    if (!projects.length) {
      const empty = document.createElement("p");
      empty.textContent = "No projects yet. Create one to group links to saved versions. Removing a link never changes the original item.";
      list.replaceChildren(empty);
      return;
    }
    for (const project of projects) {
      const section = document.createElement("section");
      const name = document.createElement("h3");
      name.textContent = project.name;
      section.append(name);
      if (attach) {
        section.append(button("Add to project", () => attach(project.id), saved));
      }
      for (const ref of project.resources) {
        const row = document.createElement("div");
        const kind = ref.kind[0].toUpperCase() + ref.kind.slice(1);
        row.append(button(kind + " · " + (ref.revision ?? ref.id).slice(-8), async () => {
          const detail = await port.open(project.id, ref);
          if (!root.contains(view)) return;
          root.dispatchEvent(new CustomEvent("resource-open", { detail }));
        }));
        if (canDownload && ref.kind === "design") {
          row.append(button("Download design", () => port.download(project.id, ref)));
        }
        row.append(button("Remove from project", () => port.remove(project.id, ref)));
        if (typeof port.describe === "function") {
          pendingMeta.push({ projectId: project.id, ref, row });
        }
        section.append(row);
      }
      sections.push(section);
    }
    list.replaceChildren(...sections);
    for (const { projectId, ref, row } of pendingMeta) {
      void readMeta(port, projectId, ref).then(info => {
        if (!root.contains(view) || gen !== refreshGen || !list.contains(row)) return;
        const summary = info ? formatMeta(info) : "";
        if (!summary) return;
        const meta = document.createElement("p");
        meta.setAttribute("data-resource-meta", "");
        if (info.state === "sleeping" || info.state === "awake") meta.dataset.state = info.state;
        if (info.unconfirmed === true) meta.dataset.unconfirmed = "true";
        meta.textContent = summary;
        row.append(meta);
      });
    }
  }

  async function run(action, retryLink = false) {
    if (view.inert) return;
    view.inert = true;
    status.textContent = "";
    try {
      await action();
      retryLink = false;
      await refresh();
    } catch (error) {
      const message = guidance(error);
      if (keepListErrors.has(error?.message) && list.childElementCount > 0) {
        status.textContent = message;
        return;
      }
      refreshGen++;
      list.replaceChildren();
      if (retryLink && !message) {
        status.textContent = "Link unconfirmed. Retry without saving the draft again.";
        list.append(button("Retry link", action, true));
      } else {
        status.textContent = message ?? "Projects unavailable. Reload and try again.";
      }
      list.append(button("Reload projects", () => {}));
    } finally {
      view.inert = false;
    }
  }

  form.onsubmit = event => {
    event.preventDefault();
    const name = input.value.trim();
    if (!name || name.length > 100) {
      status.textContent = nameHint;
      input.focus();
      return;
    }
    run(async () => {
      await port.create(name);
      form.reset();
    });
  };
  await run(() => {});
}
