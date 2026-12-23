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
const { resolveToolPath, toolPathCandidates } = await import("./toolPath.ts");

function makeDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-batch8-"));
}

function createHarness(cwd, { confirm = () => true, sessionId, storeRoot } = {}) {
  const handlers = new Map();
  const tools = new Map();
  const commands = new Map();
  const pi = {
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
    },
    registerTool(def) {
      tools.set(def.name, def);
    },
    registerCommand(name, def) {
      commands.set(name, def);
    },
  };
  checkpointExtension(pi, { storeRoot });
  const notifications = [];
  const prompts = [];
  let calls = 0;
  const ctx = {
    cwd,
    hasUI: true,
    ui: {
      notify: (msg, level) => notifications.push({ msg, level }),
      confirm: async (title, body) => {
        prompts.push({ title, body });
        return confirm();
      },
    },
    ...(sessionId ? { sessionManager: { getSessionFile: () => "session.jsonl", getSessionId: () => sessionId } } : {}),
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
  /** outcome: "ok" writes the file, "fail" runs without changing it, "blocked" never runs. */
  async function writeViaTool(toolName, relPath, newContent, outcome = "ok") {
    const toolCallId = `call-${(calls += 1)}`;
    await emit("tool_call", { toolName, toolCallId, input: { path: relPath } }, ctx);
    if (outcome === "ok") fs.writeFileSync(path.resolve(cwd, relPath), newContent, "utf8");
    if (outcome !== "blocked") await emit("tool_result", { toolName, toolCallId, isError: outcome !== "ok" }, ctx);
    await emit("tool_execution_end", { toolName, toolCallId, isError: outcome !== "ok" }, ctx);
  }
  /** One user request that writes the given files. */
  async function round(files) {
    await emit("before_agent_start");
    for (const [name, content] of Object.entries(files)) await writeViaTool("write", name, content);
    await emit("agent_settled");
  }
  const rewind = async (args) => {
    await commands.get("rewind").handler(args, ctx);
    return notifications.at(-1);
  };
  return { emit, list, restore, writeViaTool, round, rewind, ctx, notifications, prompts };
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

function withDir(name, body) {
  test(name, async () => {
    const dir = makeDir();
    const read = (file) => fs.readFileSync(path.join(dir, file), "utf8");
    const write = (file, content) => fs.writeFileSync(path.join(dir, file), content);
    const exists = (file) => fs.existsSync(path.join(dir, file));
    try {
      await body({ dir, read, write, exists });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

withDir("被拦下或失败的写入不留检查点，用户自建的同名文件不会被删", async ({ dir, read, write }) => {
  const h = createHarness(dir);
  await h.writeViaTool("write", "note.md", "", "blocked");
  await h.writeViaTool("edit", "note.md", "", "fail");
  await h.emit("agent_settled");
  assert.equal((await h.list()).details.count, 0);
  write("note.md", "用户自己写的");
  assert.equal((await h.rewind("last")).level, "warning");
  assert.equal(read("note.md"), "用户自己写的");
});

withDir("写到一半失败的文件照样能回滚", async ({ dir, read, write }) => {
  write("a.txt", "A0");
  const h = createHarness(dir);
  await h.emit("tool_call", { toolName: "write", toolCallId: "x", input: { path: "a.txt" } });
  write("a.txt", "A");
  await h.emit("tool_result", { toolName: "write", toolCallId: "x", isError: true });
  await h.emit("agent_settled");
  await h.rewind("last");
  assert.equal(read("a.txt"), "A0");
});

withDir("回到较早的检查点连同后面的一起回滚，用过的检查点作废，可以撤销", async ({ dir, read, write, exists }) => {
  write("a.txt", "A0");
  const h = createHarness(dir);
  await h.round({ "a.txt": "A1" });
  await h.round({ "a.txt": "A2", "b.txt": "B" });
  await h.rewind("1");
  assert.match(h.prompts[0].body, /后面的 #2 一起回滚/);
  assert.match(h.prompts[0].body, /删除新建文件：b\.txt/);
  assert.equal(read("a.txt"), "A0");
  assert.equal(exists("b.txt"), false);
  assert.equal((await h.rewind("last")).level, "warning", "没有剩下的检查点");
  assert.equal(read("a.txt"), "A0");

  await h.rewind("undo");
  assert.equal(read("a.txt"), "A2");
  assert.equal(read("b.txt"), "B");
  assert.deepEqual((await h.list()).details.ids, [1, 2]);
  await h.rewind("last");
  assert.equal(read("a.txt"), "A1");
  await h.rewind("last");
  assert.equal(read("a.txt"), "A0");
});

withDir("用户手改过的文件会在确认框里点名，回滚后还能找回", async ({ dir, read, write }) => {
  write("a.txt", "A0");
  write("b.txt", "B0");
  const h = createHarness(dir);
  await h.round({ "a.txt": "A1", "b.txt": "B1" });
  write("a.txt", "手改");
  await h.rewind("last");
  assert.match(h.prompts[0].body, /还原：a\.txt（⚠ Agent 改过之后又有别的改动/);
  assert.match(h.prompts[0].body, /还原：b\.txt$/m);
  await h.rewind("undo");
  assert.equal(read("a.txt"), "手改");
});

withDir("两轮之间的手改也会点名", async ({ dir, write }) => {
  write("a.txt", "A0");
  const h = createHarness(dir, { confirm: () => false });
  await h.round({ "a.txt": "A1" });
  write("a.txt", "手改");
  await h.round({ "a.txt": "A2" });
  await h.rewind("1");
  assert.match(h.prompts[0].body, /a\.txt（⚠/);
  await h.rewind("2");
  assert.doesNotMatch(h.prompts[1].body, /⚠/);
});

withDir("等待确认时文件又变了就不回滚", async ({ dir, read, write }) => {
  write("a.txt", "A0");
  const h = createHarness(dir, { confirm: () => { write("a.txt", "刚改的"); return true; } });
  await h.round({ "a.txt": "A1" });
  assert.equal((await h.rewind("last")).level, "warning");
  assert.equal(read("a.txt"), "刚改的");
});

withDir("大文件和命令改动不在检查点里，列表、确认框和结果都说明", async ({ dir, read, write }) => {
  write("big.bin", Buffer.alloc(5 * 1024 * 1024 + 1));
  write("a.txt", "A0");
  const h = createHarness(dir);
  await h.emit("before_agent_start");
  await h.writeViaTool("write", "big.bin", "小了");
  await h.writeViaTool("write", "a.txt", "A1");
  await h.emit("tool_result", { toolName: "bash", toolCallId: "sh", isError: false });
  await h.emit("agent_settled");
  assert.match((await h.list()).content[0].text, /big\.bin \(没有留底：超过 5 MB\)/);
  const notice = await h.rewind("last");
  for (const text of [h.prompts[0].body, notice.msg]) {
    assert.match(text, /不会回滚：big\.bin（超过 5 MB）/);
    assert.match(text, /运行过 1 条命令/);
  }
  assert.equal(read("a.txt"), "A0");
  assert.equal(read("big.bin"), "小了");
});

withDir("路径按 Pi 的写法理解：@、/c/ 和 ~", async ({ dir, read, write }) => {
  write("a.txt", "A0");
  const h = createHarness(dir);
  const shell = path.join(dir, "a.txt").replace(/^([A-Z]):/i, (_all, drive) => `/${drive.toLowerCase()}`).replaceAll("\\", "/");
  for (const spelled of ["@a.txt", ...(process.platform === "win32" ? [shell] : []), "~/" + path.relative(os.homedir(), path.join(dir, "a.txt")).replaceAll("\\", "/")]) {
    await h.emit("tool_call", { toolName: "write", toolCallId: spelled, input: { path: spelled } });
    write("a.txt", "A1");
    await h.emit("tool_result", { toolName: "write", toolCallId: spelled, isError: false });
    await h.emit("agent_settled");
    const notice = await h.rewind("last");
    assert.equal(read("a.txt"), "A0", spelled);
    assert.equal(notice.level, "info");
  }
});

withDir("内容已经一样时按警告提示，不弹确认框", async ({ dir, write }) => {
  write("a.txt", "A0");
  const h = createHarness(dir);
  await h.round({ "a.txt": "A1" });
  write("a.txt", "A0");
  assert.equal((await h.rewind("last")).level, "warning");
  assert.equal(h.prompts.length, 0);
});

withDir("重新打开会话后检查点还在，切换分支不清空，别的会话看不到", async ({ dir, read, write }) => {
  const storeRoot = path.join(dir, "store");
  write("a.txt", "A0");
  const first = createHarness(dir, { sessionId: "s1", storeRoot });
  await first.emit("session_start");
  await first.round({ "a.txt": "A1" });
  await first.emit("session_tree");
  assert.equal((await first.list()).details.count, 1);

  const other = createHarness(dir, { sessionId: "s2", storeRoot });
  await other.emit("session_start");
  assert.equal((await other.list()).details.count, 0);

  const again = createHarness(dir, { sessionId: "s1", storeRoot });
  await again.emit("session_start");
  await again.round({ "a.txt": "A2" });
  assert.deepEqual((await again.list()).details.ids, [1, 2]);
  await again.rewind("1");
  assert.equal(read("a.txt"), "A0");

  const third = createHarness(dir, { sessionId: "s1", storeRoot });
  await third.emit("session_start");
  await third.rewind("undo");
  assert.equal(read("a.txt"), "A2");
});

withDir("留底只保留还用得到的内容", async ({ dir, write }) => {
  const storeRoot = path.join(dir, "store");
  write("a.txt", "0");
  const h = createHarness(dir, { sessionId: "s1", storeRoot });
  await h.emit("session_start");
  for (let i = 1; i <= 33; i += 1) await h.round({ "a.txt": String(i) });
  assert.equal((await h.list()).details.count, 30);
  await h.round({ "a.txt": "x" });
  assert.ok(fs.readdirSync(path.join(storeRoot, "s1", "blobs")).length <= 31);
});

test("路径换算：先认原样的名字，没有再认去掉 @、换成半角空格的", () => {
  const cwd = makeDir();
  const at = (name) => path.join(cwd, name);
  assert.deepEqual(toolPathCandidates("src/a.ts", cwd), [at("src/a.ts")]);
  assert.deepEqual(toolPathCandidates("@a.txt", cwd), [at("@a.txt"), at("a.txt")]);
  assert.equal(resolveToolPath("@a.txt", cwd), at("@a.txt"));
  fs.writeFileSync(at("a.txt"), "");
  assert.equal(resolveToolPath("@a.txt", cwd), at("a.txt"));
  fs.writeFileSync(at("@a.txt"), "");
  assert.equal(resolveToolPath("@a.txt", cwd), at("@a.txt"));
  fs.writeFileSync(at("会议 记录.md"), "");
  assert.equal(resolveToolPath("会议\u3000记录.md", cwd), at("会议 记录.md"));
  fs.writeFileSync(at("会议\u3000记录.md"), "");
  assert.equal(resolveToolPath("会议\u3000记录.md", cwd), at("会议\u3000记录.md"));
  assert.equal(resolveToolPath("@~/x", cwd), at("@~/x"));
  assert.ok(toolPathCandidates("@~/x", cwd).includes(path.join(os.homedir(), "x")));
  fs.rmSync(cwd, { recursive: true, force: true });
});
