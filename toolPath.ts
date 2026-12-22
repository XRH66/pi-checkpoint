// Resolves a path argument the way Pi's own write/edit tools do (utils/paths.js is not exported by Pi).
// The same file ships with every extension that needs it; tools/gateway/sharedCopies.test.mjs keeps the copies identical.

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

/** Accepts what Pi accepts: a leading `@`, `~`, Git Bash drive paths and `file://` URLs. */
export function resolveToolPath(raw: string, cwd: string): string {
  let value = raw.replace(UNICODE_SPACES, " ");
  if (value.startsWith("@")) value = value.slice(1);
  value = fromShellPath(value);
  if (value === "~") return os.homedir();
  if (value.startsWith("~/") || (process.platform === "win32" && value.startsWith("~\\"))) return path.join(os.homedir(), value.slice(2));
  if (value.startsWith("file://")) value = fileURLToPath(value);
  return path.resolve(cwd, value);
}
