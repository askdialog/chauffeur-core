// Keeps agents' file tools off the workspace's board (docs/adr/workspace-board.md): the daemon
// writes `.chauffeur/board.json`, the agent changes it through `update_board`, which checks each
// change and tells the app. Claude's Write, Edit and MultiEdit name their file; Codex's
// `apply_patch` names its files in the patch's headers, also when the patch comes as a shell
// command (`apply_patch <<'EOF'`), which Codex applies itself. The rest of the notes folder is not
// concerned. Any other shell command that writes the file is not checked.

import { realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { PLAN_WRITE_TOOLS } from "./plan-guard.ts";

export function boardDenial(board: string): string {
  return (
    `${board} is this workspace's board, which Chauffeur keeps: change it with the update_board tool ` +
    "(read_board reads it), never by writing the file."
  );
}

/** The denial for a file tool writing the board (`board`, absolute), or undefined. */
export function boardWriteRefusal(board: string, toolName: string, toolInput: unknown, cwd: string): string | undefined {
  // Write, Edit and MultiEdit, each naming its file in `file_path`.
  if (!PLAN_WRITE_TOOLS.includes(toolName) || typeof toolInput !== "object" || toolInput === null) return undefined;
  const written: unknown = Reflect.get(toolInput, "file_path");
  if (typeof written !== "string" || !written) return undefined;
  return boardPathsRefusal(board, [written], cwd);
}

/**
 * The denial for a Codex patch (`apply_patch`'s text, or a shell command carrying one) that adds,
 * updates, deletes or moves to the board, or undefined.
 */
export function boardPatchRefusal(board: string, patch: string, cwd: string): string | undefined {
  return boardPathsRefusal(board, patchedFiles(patch), cwd);
}

/** The denial when one of `paths` (relative to `cwd`, or absolute) is the board, else undefined. */
export function boardPathsRefusal(board: string, paths: string[], cwd: string): string | undefined {
  return paths.some((path) => isBoard(board, path, cwd)) ? boardDenial(board) : undefined;
}

function isBoard(board: string, path: string, cwd: string): boolean {
  if (!path) return false;
  const names = new Set(forms(board));
  return forms(resolve(cwd, path)).some((form) => names.has(form));
}

/** Codex's patch headers that name a file (codex-rs/apply-patch's grammar). */
const PATCH_HEADERS = ["*** Add File: ", "*** Update File: ", "*** Delete File: ", "*** Move to: "];

/**
 * The files a patch names in its headers. Read on every line, trimmed as Codex reads them: a
 * line of a file's content that looks like a header only makes the guard stricter.
 */
function patchedFiles(patch: string): string[] {
  return patch.split(/\r?\n/).flatMap((line) => {
    const trimmed = line.trim();
    const header = PATCH_HEADERS.find((marker) => trimmed.startsWith(marker));
    return header ? [trimmed.slice(header.length)] : [];
  });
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
