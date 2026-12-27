// The files of a workspace as the browser shows them: a tree per root, a quick-open filter, and
// the file references agents write in chats (`web/src/a.ts:42`, absolute paths…).
// Paths are under the workspace folder: `<root>/<path>`, a root being a repo or `.chauffeur`.

import type { FileRevealParams, FileRoot } from "@chauffeur/protocol";

export type FileIndex = {
  roots: FileRoot[];
  /** Every file, under the workspace folder. */
  paths: string[];
  set: Set<string>;
  /** Files by their path inside their root, for references that leave the repo out. */
  byInnerPath: Map<string, string[]>;
  /** Files by base name. */
  byName: Map<string, string[]>;
};

export function buildIndex(roots: FileRoot[]): FileIndex {
  const paths: string[] = [];
  const byInnerPath = new Map<string, string[]>();
  const byName = new Map<string, string[]>();
  for (const root of roots) {
    for (const file of root.files) {
      const path = `${root.name}/${file}`;
      paths.push(path);
      push(byInnerPath, file, path);
      push(byName, basename(file), path);
    }
  }
  return { roots, paths, set: new Set(paths), byInnerPath, byName };
}

function push(map: Map<string, string[]>, key: string, value: string) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

export function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

export function dirname(path: string): string {
  const index = path.lastIndexOf("/");
  return index >= 0 ? path.slice(0, index) : "";
}

/** The path of an image a document names (`![](shots/a.png)`), from the document's folder; an absolute path stays as written. */
export function imagePath(src: string, document: string): string {
  return /^(\/|file:\/\/)/.test(src) ? src : `${dirname(document)}/${src}`;
}

export type TreeDir = { name: string; path: string; dirs: TreeDir[]; files: string[] };

/** A root's files as nested folders, folders first, each level sorted. */
export function buildTree(root: FileRoot): TreeDir {
  const top: TreeDir = { name: root.name, path: root.name, dirs: [], files: [] };
  const dirs = new Map<string, TreeDir>([["", top]]);
  const dirOf = (inner: string): TreeDir => {
    const existing = dirs.get(inner);
    if (existing) return existing;
    const parent = dirOf(dirname(inner));
    const dir: TreeDir = { name: basename(inner), path: `${root.name}/${inner}`, dirs: [], files: [] };
    parent.dirs.push(dir);
    dirs.set(inner, dir);
    return dir;
  };
  for (const file of root.files) dirOf(dirname(file)).files.push(`${root.name}/${file}`);
  const sort = (dir: TreeDir) => {
    dir.dirs.sort((a, b) => a.name.localeCompare(b.name));
    dir.files.sort((a, b) => basename(a).localeCompare(basename(b)));
    dir.dirs.forEach(sort);
  };
  sort(top);
  return top;
}

/** The folders leading to `path`, for revealing it in the tree. */
export function ancestors(path: string): string[] {
  const parts = path.split("/");
  const out: string[] = [];
  for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join("/"));
  return out;
}

/**
 * Quick open: files whose path contains the query, or else its characters in order, best first.
 * A match in the base name, contiguous runs and short paths rank higher.
 */
export function filterFiles(paths: string[], query: string, limit = 100): string[] {
  const q = query.toLowerCase().replace(/\s+/g, "");
  if (!q) return [];
  let scored: Array<{ path: string; score: number; whole: boolean }> = [];
  for (const path of paths) {
    const lower = path.toLowerCase();
    const score = matchScore(lower, q);
    if (score !== null) scored.push({ path, score, whole: lower.includes(q) });
  }
  // Scattered letters only when nothing contains the query as typed.
  if (scored.some((s) => s.whole)) scored = scored.filter((s) => s.whole);
  scored.sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path));
  return scored.slice(0, limit).map((s) => s.path);
}

function matchScore(path: string, query: string): number | null {
  const nameStart = path.lastIndexOf("/") + 1;
  const name = path.slice(nameStart);
  let score = 0;
  if (name.includes(query)) score += 100 + (name.startsWith(query) ? 50 : 0) + (name === query ? 50 : 0);
  else if (path.includes(query)) score += 60;
  // Characters in order, rewarding runs and base-name hits.
  let position = 0;
  let run = 0;
  for (const char of query) {
    const found = path.indexOf(char, position);
    if (found < 0) return null;
    run = found === position ? run + 1 : 0;
    score += run * 2 + (found >= nameStart ? 3 : 0);
    position = found + 1;
  }
  return score - path.length / 50;
}

export type FileRef = {
  path: string;
  line: number | null;
  /** The file meant when none is at `path`, which no list holds: only asking the daemon tells. */
  orElse?: FileRef;
};

/** macOS resolves /tmp and /var to /private/tmp and /private/var: agents may report either. */
export function withoutPrivate(path: string): string {
  return path.replace(/^\/private(?=\/(?:tmp|var)\/)/, "");
}

/** The path a reference spells and the line it ends with (`:42`, `:42:7`, `#L42`). */
export function splitLine(ref: string): FileRef {
  const end = /#L(\d+)(?:-L?\d+)?$/.exec(ref) ?? /:(\d+)(?::\d+)?(?:-\d+)?$/.exec(ref);
  return end ? { path: ref.slice(0, end.index), line: Number(end[1]) } : { path: ref, line: null };
}

/**
 * The path `path` names from the folder of the `document` that writes it, as its images do. Null
 * for an absolute path, one that leads out of the workspace, or a text of no document (a chat's).
 */
export function besideDocument(path: string, document: string | null): string | null {
  if (!document || /^(\/|file:\/\/)/.test(path)) return null;
  const beside: string[] = [];
  for (const part of `${dirname(document)}/${path}`.split("/")) {
    // An empty part (`a//b`) names no folder: kept first, it would make the path absolute.
    if (part === "" || part === ".") continue;
    if (part !== "..") beside.push(part);
    else if (beside.pop() === undefined) return null;
  }
  return beside.join("/");
}

/** A path Finder is asked to show: under the workspace folder and nowhere else when `exact`. */
export type RevealTarget = Omit<FileRevealParams, "workspace">;

/**
 * What to ask Finder for, in order, to show the path a piece of a document's text spells: the one
 * beside the document, then as written, which may be inside a repo. A relative path stays so: an
 * absolute one may be in another workspace.
 */
export function revealTargets(text: string, document: string | null): RevealTarget[] {
  const { path } = splitLine(text);
  const beside = besideDocument(path, document);
  const written = { path, exact: false };
  return beside ? [{ path: beside, exact: true }, written] : [written];
}

/** `besideDocument` for a piece of the document's text, which may end with a line. */
export function besideFileRef(text: string, document: string | null): FileRef | null {
  const parsed = parseFileRef(text, null);
  const path = parsed && besideDocument(parsed.path, document);
  return path ? { path, line: parsed.line } : null;
}

/** `text` with the files under `folder` named from it, for the reader; as it is without a folder. */
export function relativeTo(folder: string | null, text: string): string {
  if (!folder) return text;
  const prefix = `${withoutPrivate(folder.replace(/\/$/, ""))}/`;
  return text.split(`/private${prefix}`).join("").split(prefix).join("");
}

/**
 * The path a piece of chat text spells, relative to the workspace folder when it is absolute, with
 * its line. Null for a URL, a text with a space or a path outside the workspace.
 */
function parseFileRef(text: string, workspacePath: string | null): FileRef | null {
  const spelled = splitLine(text.trim().replace(/^file:\/\//, "").replace(/^["'`(<]+|[)"'`>.,;:]+$/g, ""));
  const { line } = spelled;
  let ref = spelled.path;
  if (!ref || ref.includes(" ") || /^[a-z]+:\/\//i.test(ref)) return null;
  if (ref.startsWith("/")) {
    const base = workspacePath && withoutPrivate(workspacePath.replace(/\/$/, ""));
    ref = withoutPrivate(ref);
    if (!base || !ref.startsWith(`${base}/`)) return null;
    ref = ref.slice(base.length + 1);
  }
  return { path: ref.replace(/^\.\//, ""), line };
}

/**
 * The file a piece of chat text names, if it names exactly one: a path under the workspace
 * (`web/src/a.ts`), an absolute path inside it, a path inside one repo (`src/a.ts`), or a
 * unique base name with an extension. `:42`, `:42:7` and `#L42` give the line.
 */
export function resolveFileRef(text: string, index: FileIndex, workspacePath: string | null): FileRef | null {
  const parsed = parseFileRef(text, workspacePath);
  if (!parsed) return null;
  const { path: ref, line } = parsed;
  if (index.set.has(ref)) return { path: ref, line };
  const inner = index.byInnerPath.get(ref);
  if (inner?.length === 1) return { path: inner[0], line };
  if (!ref.includes("/") && /\.\w+$/.test(ref)) {
    const named = index.byName.get(ref);
    if (named?.length === 1) return { path: named[0], line };
  }
  return null;
}

/**
 * The file a piece of a `document`'s text names: the one beside the document, else as in a chat
 * (`resolveFileRef`). One that no list has beside it may be there all the same: the other is then
 * its `orElse`.
 */
export function resolveDocumentRef(text: string, document: string | null, index: FileIndex, workspacePath: string | null): FileRef | null {
  const elsewhere = resolveFileRef(text, index, workspacePath);
  const beside = besideFileRef(text, document);
  if (!beside) return elsewhere;
  if (index.set.has(beside.path)) return beside;
  return elsewhere && { ...beside, orElse: elsewhere };
}

/**
 * The path a piece of chat text spells in full, under one of the workspace's roots
 * (`web/src/a.ts`, `.chauffeur/notes.md`, an absolute path inside the workspace), whether or not
 * the list of files holds it: the list stops at a number of files per root and leaves out what
 * git ignores. Null for a path inside a repo or a bare name, which only the list can place.
 */
export function exactFileRef(text: string, index: FileIndex, workspacePath: string | null): FileRef | null {
  const parsed = parseFileRef(text, workspacePath);
  if (!parsed) return null;
  const [root, ...rest] = parsed.path.split("/");
  const isUnderRoot = rest.length > 0 && index.roots.some((r) => r.name === root);
  return isUnderRoot && rest.every((part) => part !== "" && part !== "..") ? parsed : null;
}

/**
 * Where a path the list lacks may be: as spelled when that is in full (`exactFileRef`), else inside
 * each root, as an agent names a file from the repo it works in. None for a bare name.
 */
export function unlistedFileRefs(text: string, index: FileIndex, workspacePath: string | null): FileRef[] {
  const exact = exactFileRef(text, index, workspacePath);
  if (exact) return [exact];
  const parsed = parseFileRef(text, workspacePath);
  if (!parsed?.path.includes("/") || parsed.path.split("/").includes("..")) return [];
  return index.roots.map((root) => ({ path: `${root.name}/${parsed.path}`, line: parsed.line }));
}

/** The listed files whose path ends with the one `text` spells, as an agent names a file from a folder inside a repo. */
export function filesEndingWith(text: string, index: FileIndex, workspacePath: string | null): FileRef[] {
  const parsed = parseFileRef(text, workspacePath);
  if (!parsed) return [];
  const named = index.byName.get(basename(parsed.path)) ?? [];
  return named.filter((path) => `/${path}`.endsWith(`/${parsed.path}`)).map((path) => ({ path, line: parsed.line }));
}

/**
 * The absolute path of a file or folder inside the folder holding the workspaces, for showing it in
 * Finder: a link to another workspace's notes (`file://` accepted, a trailing `/` and punctuation
 * dropped). `workspacePath` tells where that folder is.
 */
export function resolveWorkspacesPath(text: string, workspacePath: string | null): string | null {
  if (!workspacePath) return null;
  const ref = text
    .trim()
    .replace(/^file:\/\//, "")
    .replace(/^["'`(<]+|[)"'`>.,;:]+$/g, "")
    .replace(/\/+$/, "");
  if (!ref.startsWith("/") || ref.split("/").includes("..")) return null;
  const base = dirname(withoutPrivate(workspacePath.replace(/\/$/, "")));
  return base && withoutPrivate(ref).startsWith(`${base}/`) ? ref : null;
}
