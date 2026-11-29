// Keeps agents' file tools off the workspace's board (docs/adr/workspace-board.md): the daemon
// writes `.chauffeur/board.json`, the agent changes it through `update_board`, which checks each
// change and tells the app. The rest of the notes folder is not concerned. A shell command that
// writes the file is not checked.

import { realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

/** The tools that write a file, and the input naming it. */
const FILE_TOOLS: Record<string, string> = { Write: "file_path", Edit: "file_path", MultiEdit: "file_path" };

export function boardDenial(board: string): string {
  return (
    `${board} is this workspace's board, which Chauffeur keeps: change it with the update_board tool ` +
    "(read_board reads it), never by writing the file."
  );
}

/** The denial for a file tool writing the board (`board`, absolute), or undefined. */
export function boardWriteRefusal(board: string, toolName: string, toolInput: unknown, cwd: string): string | undefined {
  const key = FILE_TOOLS[toolName];
  if (key === undefined || typeof toolInput !== "object" || toolInput === null) return undefined;
  const written: unknown = Reflect.get(toolInput, key);
  if (typeof written !== "string" || !written) return undefined;
  const names = new Set(forms(board));
  return forms(resolve(cwd, written)).some((form) => names.has(form)) ? boardDenial(board) : undefined;
}

/**
 * A path as given and as resolved through its links (`/tmp` is `/private/tmp`, a link to the
 * board), the file's own when it exists, else its folder's; in lower case where the file system
 * ignores case, as macOS's does by default.
 */
function forms(path: string): string[] {
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return undefined;
    }
  };
  const folder = real(dirname(path));
  const all = [path, real(path) ?? (folder === undefined ? path : resolve(folder, basename(path)))];
  return process.platform === "darwin" ? all.map((form) => form.toLowerCase()) : all;
}
