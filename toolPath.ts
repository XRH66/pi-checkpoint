// Finds the file a path argument names, the way Pi's own file tools do (utils/paths.js is not exported by Pi).
// The same file ships with every extension that needs it; tools/gateway/sharedCopies.test.mjs keeps the copies identical.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** `/c/dir`, `/mnt/c/dir` and `/cygdrive/c/dir` name `C:\dir`. */
function fromShellPath(value: string): string {
  if (process.platform !== "win32" || !value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return value;
  const match = value.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
  return match ? `${match[1].toUpperCase()}:\\${(match[2] ?? "").replaceAll("/", "\\")}` : value;
}

function place(spelling: string, cwd: string): string {
  const value = fromShellPath(spelling);
  if (value === "~") return os.homedir();
  if (value.startsWith("~/") || (process.platform === "win32" && value.startsWith("~\\"))) return path.join(os.homedir(), value.slice(2));
  return path.resolve(cwd, value);
}

/** The spellings macOS gives names that are typed otherwise: screenshot times, decomposed accents, curly apostrophes. */
function variants(value: string): string[] {
  const decomposed = value.normalize("NFD");
  return [value, value.replace(/ (AM|PM)\./gi, "\u202F$1."), decomposed, value.replace(/'/g, "\u2019"), decomposed.replace(/'/g, "\u2019")];
}

/**
 * Every place a file tool may take the path for, the path as written first. Most paths have exactly one.
 * Pi 1.11 keeps a leading `@` and Unicode spaces and looks for an existing file under the other spellings;
 * Pi 1.10 always dropped the `@` and turned such spaces into plain ones, so that place comes last.
 */
export function toolPathCandidates(raw: string, cwd: string): string[] {
  const isUrl = raw.startsWith("file://");
  const written = isUrl ? fileURLToPath(raw) : raw;
  const plain = written.replace(UNICODE_SPACES, " ");
  const spellings = [...variants(written), ...variants(plain)];
  if (!isUrl && plain.startsWith("@")) {
    const rest = plain.slice(1);
    spellings.push(rest.startsWith("file://") ? fileURLToPath(rest) : rest);
  }
  return [...new Set(spellings.map((spelling) => place(spelling, cwd)))];
}

/** The first of those places that exists, else the path as written. */
export function resolveToolPath(raw: string, cwd: string): string {
  const candidates = toolPathCandidates(raw, cwd);
  if (candidates.length === 1) return candidates[0];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[0];
}
