const nameHint = "Enter a project name of up to 100 characters.";

// Only translate known operation failures. Transport errors can contain private details.
function guidance(error) {
  switch (error?.message) {
    case "Invalid name": return nameHint;
    case "Projects changed. Reload and try again.": return "Projects changed. Reload and try again.";
    case "Access denied": return "You don’t have access to this action. Reload to check your permissions.";
    case "Project unavailable": return "Project unavailable. Reload your projects.";
    case "Saved Design unavailable": return "Saved Design unavailable. Reopen the design.";
    case "Resource unavailable": return "Resource unavailable. Reload to check your access.";
  }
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

  function button(label, action, retryLink = false) {
    const control = document.createElement("button");
    control.type = "button";
    control.textContent = label;
    control.onclick = () => run(action, retryLink);
    return control;
  }

  async function refresh() {
    list.replaceChildren();
    for (const project of await port.list()) {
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
        }), button("Remove from project", () => port.remove(project.id, ref)));
        section.append(row);
      }
      list.append(section);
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
      list.replaceChildren();
      const message = guidance(error);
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
