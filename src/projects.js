// Bind to a request-scoped port. Opening returns identity only. The owner
// must authorize its own view or action again when handling resource-open.
export async function mountProjects(root, port, selected) {
  root.innerHTML = `
    <h2>Projects</h2>
    <form><label>New project <input required maxlength="100"></label><button>Create</button></form>
    <p role="status"></p><div></div>`;
  const form = root.querySelector("form");
  const input = form.querySelector("input");
  const status = root.querySelector("[role=status]");
  const list = root.querySelector("div");

  function button(label, action) {
    const control = document.createElement("button");
    control.type = "button";
    control.textContent = label;
    control.onclick = () => run(action);
    return control;
  }

  async function refresh() {
    list.replaceChildren();
    for (const project of await port.list()) {
      const section = document.createElement("section");
      const name = document.createElement("h3");
      name.textContent = project.name;
      section.append(name);
      if (selected) {
        section.append(button("Add to project", async () => {
          await port.add(project.id, selected);
          status.textContent = "Added to " + project.name;
        }));
      }
      for (const ref of project.resources) {
        const row = document.createElement("div");
        const kind = ref.kind[0].toUpperCase() + ref.kind.slice(1);
        row.append(button(kind + " · " + (ref.revision ?? ref.id).slice(-8), async () => {
          const detail = await port.open(project.id, ref);
          root.dispatchEvent(new CustomEvent("resource-open", { detail }));
        }), button("Remove from project", async () => {
          await port.remove(project.id, ref);
          status.textContent = kind + " removed from this project only.";
        }));
        section.append(row);
      }
      list.append(section);
    }
  }

  async function run(action) {
    if (root.inert) return;
    root.inert = true;
    status.textContent = "";
    try {
      await action();
      await refresh();
    } catch {
      list.replaceChildren();
      status.textContent = "Projects unavailable or changed. Reload to check your access.";
    } finally {
      root.inert = false;
    }
  }

  form.onsubmit = event => {
    event.preventDefault();
    run(async () => {
      await port.create(input.value);
      form.reset();
    });
  };
  await run(() => {});
}
