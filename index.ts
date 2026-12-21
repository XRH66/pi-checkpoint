// starter-slice1/extensions/checkpoint/index.ts
// Lightweight per-turn file checkpoint & rewind extension for Pi 1.10+ on Win11 x64
// - Snapshots original file bytes right before write/edit tool calls (grouped by turn)
// - Exposes /rewind command + checkpoint_list / checkpoint_restore tools with confirmation

import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

interface FileSnapshot {
  absPath: string;
  relPath: string;
  existed: boolean;
  content: Buffer | null;
}

interface TurnCheckpoint {
  id: number;
  createdAt: string;
  cwd: string;
  files: Map<string, FileSnapshot>;
}

const MAX_CHECKPOINTS = 30;
const MAX_SNAPSHOT_BYTES = 5 * 1024 * 1024; // 5 MB safety cap

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toTimeString().slice(0, 8);
}

export default function checkpointExtension(pi: ExtensionAPI) {
  let seq = 0;
  let currentTurn: TurnCheckpoint | null = null;
  const history: TurnCheckpoint[] = [];

  function resetSession(): void {
    seq = 0;
    currentTurn = null;
    history.length = 0;
  }

  function ensureCurrentTurn(cwd: string): TurnCheckpoint {
    if (currentTurn !== null) return currentTurn;
    seq += 1;
    currentTurn = {
      id: seq,
      createdAt: new Date().toISOString(),
      cwd: path.resolve(cwd),
      files: new Map(),
    };
    return currentTurn;
  }

  function commitTurnIfModified(): void {
    if (currentTurn !== null && currentTurn.files.size > 0) {
      history.push(currentTurn);
      while (history.length > MAX_CHECKPOINTS) history.shift();
    }
    currentTurn = null;
  }

  function restoreCheckpoint(cp: TurnCheckpoint): { restored: string[]; deleted: string[]; errors: string[] } {
    const restored: string[] = [];
    const deleted: string[] = [];
    const errors: string[] = [];
    for (const snap of cp.files.values()) {
      try {
        if (!snap.existed) {
          if (fs.existsSync(snap.absPath)) {
            fs.unlinkSync(snap.absPath);
            deleted.push(snap.relPath);
          }
        } else if (snap.content !== null) {
          fs.mkdirSync(path.dirname(snap.absPath), { recursive: true });
          fs.writeFileSync(snap.absPath, snap.content);
          restored.push(snap.relPath);
        }
      } catch (err) {
        errors.push(`${snap.relPath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { restored, deleted, errors };
  }

  function summarizeHistory(): string {
    const all = [...history, ...(currentTurn && currentTurn.files.size > 0 ? [currentTurn] : [])];
    if (all.length === 0) return "当前会话还没有可回滚的文件改动。";
    return all
      .slice()
      .reverse()
      .map((cp) => {
        const names = Array.from(cp.files.values()).map((f) => (f.existed ? f.relPath : `${f.relPath} (新建)`));
        return `#${cp.id} [${formatTime(cp.createdAt)}] · ${names.length} 个文件: ${names.join(", ")}`;
      })
      .join("\n");
  }

  pi.on("session_start", async () => resetSession());
  pi.on("session_tree", async () => resetSession());
  // One user request = one snapshot, even when the settle gate makes the agent continue mid-request.
  // before_agent_start only reuses/creates the open turn; agent_end no longer commits.
  pi.on("before_agent_start", async (_event, ctx) => {
    ensureCurrentTurn(ctx.cwd);
  });
  pi.on("agent_settled", async () => {
    commitTurnIfModified();
  });

  // Capture original bytes right before write/edit executes
  pi.on("tool_call", async (event, ctx) => {
    const toolName = String(event.toolName ?? "");
    if (toolName !== "write" && toolName !== "edit") return undefined;
    const input = (event.input ?? {}) as Record<string, unknown>;
    const rawTarget = String(input.path ?? input.file_path ?? "").trim();
    if (!rawTarget) return undefined;

    const absPath = path.resolve(ctx.cwd, rawTarget);
    const key = absPath.toLowerCase();
    const turn = ensureCurrentTurn(ctx.cwd);
    if (turn.files.has(key)) return undefined; // Already captured pre-turn state

    const relPath = path.relative(ctx.cwd, absPath).replace(/\\/g, "/");
    try {
      if (fs.existsSync(absPath)) {
        const stat = fs.statSync(absPath);
        if (!stat.isFile() || stat.size > MAX_SNAPSHOT_BYTES) return undefined;
        turn.files.set(key, { absPath, relPath, existed: true, content: fs.readFileSync(absPath) });
      } else {
        turn.files.set(key, { absPath, relPath, existed: false, content: null });
      }
    } catch {
      // Never block tool execution if snapshot read fails
    }
    return undefined;
  });

  pi.registerCommand("rewind", {
    description: "查看或回滚最近轮次的文件改动：/rewind [list | last | <编号>]",
    handler: async (args, ctx) => {
      const arg = (args ?? "").trim().toLowerCase();
      const all = [...history, ...(currentTurn && currentTurn.files.size > 0 ? [currentTurn] : [])];
      if (arg === "" || arg === "list") {
        ctx.ui?.notify?.(`文件检查点：\n${summarizeHistory()}`, "info");
        return;
      }
      const target =
        arg === "last"
          ? all[all.length - 1]
          : all.find((cp) => cp.id === Number(arg.replace(/^#/, "")));
      if (!target) {
        ctx.ui?.notify?.(`未找到检查点「${arg}」。可用 /rewind list 查看编号。`, "warning");
        return;
      }
      const fileList = Array.from(target.files.values())
        .map((f) => (f.existed ? `- 还原：${f.relPath}` : `- 删除新建文件：${f.relPath}`))
        .join("\n");
      const ok = ctx.hasUI && typeof ctx.ui?.confirm === "function"
        ? await ctx.ui.confirm(`确认回滚检查点 #${target.id}`, `将恢复以下文件到该轮修改前的状态：\n\n${fileList}`, { blockedKind: "permission" })
        : false;
      if (!ok) return;
      const result = restoreCheckpoint(target);
      ctx.ui?.notify?.(
        `已回滚检查点 #${target.id}：还原 ${result.restored.length} 个，删除新建 ${result.deleted.length} 个` +
          (result.errors.length > 0 ? `，失败 ${result.errors.length} 个` : ""),
        result.errors.length > 0 ? "warning" : "info",
      );
    },
  });

  pi.registerTool({
    name: "checkpoint_list",
    label: "List Checkpoints",
    executionMode: "parallel",
    promptSnippet: "List recent per-turn file modification checkpoints available for rewind",
    description: "List recent per-turn file snapshots recorded before write/edit operations in this session.",
    parameters: Type.Object({}),
    async execute() {
      const all = [...history, ...(currentTurn && currentTurn.files.size > 0 ? [currentTurn] : [])];
      return {
        content: [{ type: "text", text: summarizeHistory() }],
        details: { count: all.length, ids: all.map((c) => c.id) },
      };
    },
  });

  pi.registerTool({
    name: "checkpoint_restore",
    label: "Restore Checkpoint",
    promptSnippet: "Restore workspace files back to a specific pre-turn checkpoint (requires user confirmation)",
    description: "Restore files modified in a recorded checkpoint back to their pre-turn state. Always requires user confirmation.",
    parameters: Type.Object({
      checkpointId: Type.Optional(Type.Number({ description: "Checkpoint ID from checkpoint_list (defaults to most recent)" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx: ExtensionContext) {
      const all = [...history, ...(currentTurn && currentTurn.files.size > 0 ? [currentTurn] : [])];
      const target =
        typeof params.checkpointId === "number"
          ? all.find((cp) => cp.id === params.checkpointId)
          : all[all.length - 1];
      if (!target) {
        return { content: [{ type: "text", text: "未找到对应的文件检查点。" }], details: { ok: false } };
      }
      if (!ctx.hasUI || typeof ctx.ui?.confirm !== "function") {
        return { content: [{ type: "text", text: "当前无交互确认界面，已拒绝自动回滚文件。" }], details: { ok: false } };
      }
      const fileList = Array.from(target.files.values())
        .map((f) => (f.existed ? `- 还原：${f.relPath}` : `- 删除新建：${f.relPath}`))
        .join("\n");
      const approved = await ctx.ui.confirm(
        `确认回滚检查点 #${target.id}`,
        `Agent 请求将以下文件恢复到修改前的状态：\n\n${fileList}`,
        { blockedKind: "permission" },
      );
      if (!approved) {
        return { content: [{ type: "text", text: "用户取消了文件回滚。" }], details: { ok: false, cancelled: true } };
      }
      const result = restoreCheckpoint(target);
      return {
        content: [
          {
            type: "text",
            text:
              `已回滚检查点 #${target.id}：\n` +
              (result.restored.length > 0 ? `已还原：${result.restored.join(", ")}\n` : "") +
              (result.deleted.length > 0 ? `已删除新建：${result.deleted.join(", ")}\n` : "") +
              (result.errors.length > 0 ? `失败：${result.errors.join("; ")}` : ""),
          },
        ],
        details: { ok: result.errors.length === 0, checkpointId: target.id, ...result },
      };
    },
  });
}
