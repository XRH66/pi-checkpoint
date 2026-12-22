// Saved file contents and the checkpoint list of one session.
// - Sessions with a file on disk keep both under ~/.pi/agent/xh-checkpoints/<sessionId>/, so a reload or restart keeps them.
// - In-memory sessions (no session id/file) keep them in memory only.

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

/** Content hash, or null when the file does not exist. */
export type FileHash = string | null;

export interface FileChange {
  absPath: string;
  relPath: string;
  /** Content before the first change of the turn. */
  before: FileHash;
  /** Content right after the agent's last change of the turn. */
  after: FileHash;
}

export interface TurnCheckpoint {
  id: number;
  createdAt: string;
  files: FileChange[];
  /** Files the agent changed without a saved original, with the reason. */
  unsaved: { relPath: string; reason: string }[];
  /** Shell commands run in the turn; their file changes are never recorded. */
  commands: number;
}

export interface UndoEntry {
  fromId: number;
  /** before = content the rollback replaced, after = content it wrote. */
  files: FileChange[];
  removed: TurnCheckpoint[];
}

export interface CheckpointState {
  seq: number;
  turns: TurnCheckpoint[];
  undo: UndoEntry[];
}

export const MAX_SAVED_BYTES = 5 * 1024 * 1024;
const KEEP_DAYS = 30;

export const emptyState = (): CheckpointState => ({ seq: 0, turns: [], undo: [] });

/** Hash of the file as it is now; small files also return their bytes. Throws when it is not a readable regular file. */
export async function readFileState(absPath: string): Promise<{ hash: FileHash; content?: Buffer; tooLarge?: boolean }> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(absPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { hash: null };
    throw error;
  }
  if (!stat.isFile()) throw new Error("不是普通文件");
  const hash = createHash("sha256");
  if (stat.size <= MAX_SAVED_BYTES) {
    const content = await fs.promises.readFile(absPath);
    return { hash: hash.update(content).digest("hex"), content };
  }
  for await (const chunk of fs.createReadStream(absPath)) hash.update(chunk as Buffer);
  return { hash: hash.digest("hex"), tooLarge: true };
}

export class CheckpointStore {
  private memory = new Map<string, Buffer>();
  private writing: Promise<void> = Promise.resolve();
  private dir: string | undefined;

  constructor(dir: string | undefined) {
    this.dir = dir;
  }

  private blob(hash: string): string {
    return path.join(this.dir!, "blobs", hash);
  }

  async put(hash: string, content: Buffer): Promise<void> {
    if (!this.dir) {
      this.memory.set(hash, content);
      return;
    }
    const file = this.blob(hash);
    if (fs.existsSync(file)) return;
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    await fs.promises.writeFile(tmp, content);
    await fs.promises.rename(tmp, file);
  }

  async get(hash: string): Promise<Buffer> {
    const content = this.dir ? await fs.promises.readFile(this.blob(hash)) : this.memory.get(hash);
    if (!content || createHash("sha256").update(content).digest("hex") !== hash) throw new Error("留底内容已损坏或丢失");
    return content;
  }

  async load(): Promise<CheckpointState> {
    if (!this.dir) return emptyState();
    try {
      const saved = JSON.parse(await fs.promises.readFile(path.join(this.dir, "index.json"), "utf8")) as Partial<CheckpointState>;
      if (typeof saved.seq === "number" && Array.isArray(saved.turns) && Array.isArray(saved.undo)) {
        return { seq: saved.seq, turns: saved.turns, undo: saved.undo };
      }
    } catch {
      // No checkpoints yet, or an unreadable list: start empty.
    }
    return emptyState();
  }

  /** Writes the list, then drops saved contents that nothing refers to any more. Saves run one after another. */
  save(state: CheckpointState): Promise<void> {
    const used = new Set<string>();
    const all = [...state.turns, ...state.undo, ...state.undo.flatMap((entry) => entry.removed)];
    for (const file of all.flatMap((item) => item.files)) if (file.before !== null) used.add(file.before);
    const text = JSON.stringify({ version: 1, ...state });
    const run = async () => {
      if (!this.dir) {
        for (const hash of this.memory.keys()) if (!used.has(hash)) this.memory.delete(hash);
        return;
      }
      await fs.promises.mkdir(this.dir, { recursive: true });
      const file = path.join(this.dir, "index.json");
      await fs.promises.writeFile(`${file}.tmp`, text);
      await fs.promises.rename(`${file}.tmp`, file);
      for (const name of await fs.promises.readdir(path.join(this.dir, "blobs")).catch(() => [] as string[])) {
        if (!used.has(name)) await fs.promises.rm(path.join(this.dir, "blobs", name), { force: true });
      }
    };
    this.writing = this.writing.then(run, run);
    return this.writing;
  }
}

/** Removes the saved checkpoints of sessions untouched for 30 days. */
export async function removeExpired(root: string, now = Date.now()): Promise<void> {
  for (const name of await fs.promises.readdir(root).catch(() => [] as string[])) {
    const index = path.join(root, name, "index.json");
    const stat = await fs.promises.stat(index).catch(() => undefined);
    if (stat && now - stat.mtimeMs > KEEP_DAYS * 86_400_000) await fs.promises.rm(path.join(root, name), { recursive: true, force: true }).catch(() => undefined);
  }
}
