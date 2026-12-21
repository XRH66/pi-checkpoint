// starter-slice1/extensions/checkpoint/checkpoint.test.mjs
// Batch 8 tests: one snapshot per user request (gate continuations), aborted turns commit at agent_settled.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { registerHooks } from "node:module";

const typeboxSource = `
const leaf = (kind, extra = {}) => ({ kind, ...extra });
export const Type = {
  Object: (properties) => ({ kind: "object", properties }),
  Array: (items, opts = {}) => ({ kind: "array", items, ...opts }),
  Union: (anyOf) => ({ kind: "union", anyOf }),
  Literal: (value) => ({ kind: "literal", value }),
  Optional: (schema) => ({ ...schema, optional: true }),
  String: (opts) => leaf("string", opts),
  Number: (opts) => leaf("number", opts),
  Boolean: (opts) => leaf("boolean", opts),
};
`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "typebox") {
      return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(typeboxSource) };
    }
    return nextResolve(specifier, context);
  },
});
const { default: checkpointExtension } = await import("./index.ts");

function makeDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-batch8-"));
}

function createHarness(cwd) {
  const handlers = new Map();
  const tools = new Map();
  const pi = {
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
    },
    registerTool(def) {
      tools.set(def.name, def);
    },
    registerCommand() {},
  };
  checkpointExtension(pi);
  const notifications = [];
  const ctx = {
    cwd,
    hasUI: true,
    ui: {
      notify: (msg, level) => notifications.push({ msg, level }),
      confirm: async () => true,
    },
  };
  async function emit(event, payload = {}, useCtx = ctx) {
    let result;
    for (const handler of handlers.get(event) ?? []) {
      const r = await handler(payload, useCtx);
      if (r !== undefined) result = r;
    }
    return result;
  }
  async function list() {
    const tool = tools.get("checkpoint_list");
    assert.ok(tool, "checkpoint_list should be registered");
    return tool.execute();
  }
  async function restore(checkpointId, useCtx = ctx) {
    const tool = tools.get("checkpoint_restore");
    assert.ok(tool, "checkpoint_restore should be registered");
    return tool.execute("restore", { checkpointId }, undefined, () => {}, useCtx);
  }
  async function writeViaTool(toolName, relPath, newContent) {
    await emit("tool_call", { toolName, input: { path: relPath } }, ctx);
    fs.writeFileSync(path.join(cwd, relPath), newContent, "utf8");
  }
  return { emit, list, restore, writeViaTool, ctx, notifications };
}

test("门禁续跑：同一用户请求内多次 agent_end 只产生一个快照", async () => {
  const dir = makeDir();
  try {
    fs.writeFileSync(path.join(dir, "a.txt"), "A0", "utf8");
    fs.writeFileSync(path.join(dir, "b.txt"), "B0", "utf8");
    const h = createHarness(dir);
    await h.emit("session_start", {}, h.ctx);
    await h.emit("before_agent_start", { messageType: "user", message: { content: "go" } }, h.ctx);
    await h.writeViaTool("write", "a.txt", "A1");
    await h.emit("agent_end", { type: "agent_end" }, h.ctx);
    // Gate continuation re-enters the agent loop for the same user request.
    await h.emit("before_agent_start", { messageType: "custom", message: { content: "[SETTLE_GATE 1/3]" } }, h.ctx);
    await h.writeViaTool("edit", "b.txt", "B1");
    await h.emit("agent_end", { type: "agent_end" }, h.ctx);
    await h.emit("agent_settled", { type: "agent_settled", aborted: false }, h.ctx);

    const listed = await h.list();
    assert.equal(listed.details.count, 1, "one user request must produce exactly one snapshot");
    assert.deepEqual(listed.details.ids, [1]);
    const text = listed.content.map((b) => b.text).join("\n");
    assert.match(text, /#1 /);
    assert.match(text, /2 个文件/);
    assert.match(text, /a\.txt/);
    assert.match(text, /b\.txt/);

    const restored = await h.restore(1);
    assert.equal(restored.details.ok, true);
    assert.equal(fs.readFileSync(path.join(dir, "a.txt"), "utf8"), "A0");
    assert.equal(fs.readFileSync(path.join(dir, "b.txt"), "utf8"), "B0");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("agent_end 不再提交：中间 agent_end 不切分快照", async () => {
  const dir = makeDir();
  try {
    fs.writeFileSync(path.join(dir, "a.txt"), "A0", "utf8");
    fs.writeFileSync(path.join(dir, "b.txt"), "B0", "utf8");
    const h = createHarness(dir);
    await h.emit("session_start", {}, h.ctx);
    await h.emit("before_agent_start", { messageType: "user", message: { content: "go" } }, h.ctx);
    await h.writeViaTool("write", "a.txt", "A1");
    await h.emit("agent_end", { type: "agent_end" }, h.ctx);
    await h.writeViaTool("edit", "b.txt", "B1");
    await h.emit("agent_end", { type: "agent_end" }, h.ctx);
    const beforeSettled = await h.list();
    assert.equal(beforeSettled.details.count, 1, "agent_end must not split the snapshot");
    assert.match(beforeSettled.content.map((b) => b.text).join("\n"), /2 个文件/);
    await h.emit("agent_settled", { type: "agent_settled", aborted: false }, h.ctx);
    const afterSettled = await h.list();
    assert.equal(afterSettled.details.count, 1);
    assert.deepEqual(afterSettled.details.ids, [1]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("中止的一轮也提交：agent_settled 带 aborted 仍提交快照并关闭当前轮", async () => {
  const dir = makeDir();
  try {
    fs.writeFileSync(path.join(dir, "a.txt"), "A0", "utf8");
    fs.writeFileSync(path.join(dir, "b.txt"), "B0", "utf8");
    const h = createHarness(dir);
    await h.emit("session_start", {}, h.ctx);
    await h.emit("before_agent_start", { messageType: "user", message: { content: "go" } }, h.ctx);
    await h.writeViaTool("write", "a.txt", "A1");
    await h.emit("agent_settled", { type: "agent_settled", aborted: true }, h.ctx);
    // After the aborted request settled, a later file edit starts a new snapshot instead of joining #1.
    await h.writeViaTool("edit", "b.txt", "B1");
    await h.emit("agent_settled", { type: "agent_settled", aborted: false }, h.ctx);
    const listed = await h.list();
    assert.equal(listed.details.count, 2);
    assert.deepEqual(listed.details.ids, [1, 2]);
    const text = listed.content.map((b) => b.text).join("\n");
    assert.match(text, /#1 [^\n]*1 个文件: a\.txt/);
    assert.match(text, /#2 [^\n]*1 个文件: b\.txt/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("session_start 与 session_tree 重置轮次快照", async () => {
  const dir = makeDir();
  try {
    fs.writeFileSync(path.join(dir, "a.txt"), "A0", "utf8");
    const h = createHarness(dir);
    await h.emit("session_start", {}, h.ctx);
    await h.emit("before_agent_start", { messageType: "user", message: { content: "go" } }, h.ctx);
    await h.writeViaTool("write", "a.txt", "A1");
    await h.emit("agent_settled", { type: "agent_settled", aborted: false }, h.ctx);
    assert.equal((await h.list()).details.count, 1);
    await h.emit("session_tree", {}, h.ctx);
    assert.equal((await h.list()).details.count, 0);
    await h.emit("session_start", {}, h.ctx);
    assert.equal((await h.list()).details.count, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
