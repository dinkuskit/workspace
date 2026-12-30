import { createHash } from "node:crypto";
import { resource, workspace } from "./index.js";

export function check(ok, message = "Version unavailable") {
  if (!ok) throw new Error(message);
}

function oid(value) {
  check(typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value) && !/^0+$/.test(value));
  return value;
}

// Bind the same request-scoped permissions and resolver as the picker.
// inspect must verify retained source, render and media under current access.
// Only the host chooses the template commit and digest.
export function checkpoints(options, backend) {
  const { storeId, projectId, authorize, inspect } = options;
  const projects = workspace(options);
  check(typeof projectId === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(projectId));
  const scope = createHash("sha256").update(JSON.stringify([storeId, projectId])).digest("hex");
  const branch = "refs/heads/project-" + scope;

  async function access(action) {
    check(await authorize(action, projectId) === true, "Access denied");
  }

  async function head() {
    await access("view");
    const current = await backend.head(branch);
    return current ? oid(current) : null;
  }

  async function manifest(input, template) {
    const ref = resource(storeId, input);
    check(ref.kind === "design");
    await projects.open(projectId, ref);
    const pin = await inspect(ref, projectId, template);
    check(pin && typeof pin.digest === "string" && /^[a-f0-9]{64}$/.test(pin.digest));
    return { v: 1, projectId, design: ref, template: oid(pin.template), digest: pin.digest };
  }

  async function read(commit, stored) {
    const { text, previous } = stored ?? await backend.read(commit);
    if (previous !== null) oid(previous);
    const data = JSON.parse(text);
    check(data.v === 1 && data.projectId === projectId);
    const verified = await manifest(data.design, oid(data.template));
    check(JSON.stringify(verified) === text);
    await projects.open(projectId, verified.design);
    return { commit, previous, ...verified };
  }

  async function open(commit) {
    const current = await head();
    if (commit === undefined) return current && read(current);
    check(current && oid(commit).length === current.length);
    await backend.ancestor(commit, current);
    return read(commit);
  }

  async function save(input, expected, saveOptions = {}) {
    if (expected !== null) oid(expected);
    await access("edit");
    const allowIdentical = saveOptions.allowIdentical === true;
    const pinnedTemplate = saveOptions.template === undefined ? undefined : oid(saveOptions.template);
    const data = await manifest(input, pinnedTemplate);
    const text = JSON.stringify(data);
    const current = await head();
    if (!allowIdentical && current && (await backend.read(current)).text === text) {
      // An acknowledgement can be lost. Identical retries do not append.
      await access("edit");
      return read(current);
    }
    check(current === expected, "History changed. Reopen the project.");
    const staged = await backend.prepare(branch, text, current);
    check(staged.text === text && staged.previous === current);
    const confirmed = await read(oid(staged.commit), staged);
    await access("edit");
    if (typeof saveOptions.beforeAdvance === "function") {
      await saveOptions.beforeAdvance({
        branch,
        commit: confirmed.commit,
        previous: current,
        text,
        record: confirmed,
      });
    }
    try {
      await staged.advance();
    } catch (error) {
      const winner = await head();
      if (!winner || winner === current) throw error;
      if (allowIdentical) {
        check(winner === confirmed.commit, "History changed. Reopen the project.");
      } else {
        check((await backend.read(winner)).text === text, "History changed. Reopen the project.");
      }
      await access("edit");
      return read(winner);
    }
    return confirmed;
  }

  return { head, save, open };
}
