import { describe, expect, test } from "bun:test";
import { ancestors, besideDocument, besideFileRef, buildIndex, buildTree, exactFileRef, filesEndingWith, filterFiles, imagePath, relativeTo, resolveDocumentRef, resolveFileRef, resolveWorkspacesPath, unlistedFileRefs } from "./files";

const index = buildIndex([
  {
    name: "web",
    repo: "web",
    files: ["README.md", "src/search/facets.ts", "src/search/index.ts", "src/app.tsx", "package.json"],
    truncated: false,
  },
  { name: "api", repo: "api", files: ["README.md", "api/facets.py"], truncated: false },
  { name: ".chauffeur", repo: null, files: ["tickets.md"], truncated: false },
]);

describe("the file tree", () => {
  test("nests folders first, each level sorted", () => {
    const tree = buildTree(index.roots[0]);
    expect(tree.dirs.map((d) => d.path)).toEqual(["web/src"]);
    expect(tree.files).toEqual(["web/package.json", "web/README.md"]);
    const src = tree.dirs[0];
    expect(src.dirs.map((d) => d.name)).toEqual(["search"]);
    expect(src.dirs[0].files).toEqual(["web/src/search/facets.ts", "web/src/search/index.ts"]);
  });

  test("lists the folders to reveal a file", () => {
    expect(ancestors("web/src/search/facets.ts")).toEqual(["web", "web/src", "web/src/search"]);
  });
});

describe("quick open", () => {
  test("ranks base-name matches first", () => {
    expect(filterFiles(index.paths, "facets")).toEqual(["api/api/facets.py", "web/src/search/facets.ts"]);
    expect(filterFiles(index.paths, "srchidx")).toEqual(["web/src/search/index.ts"]);
    expect(filterFiles(index.paths, "zzz")).toEqual([]);
    // "fcts" is in no path as typed: scattered letters then.
    expect(filterFiles(index.paths, "fcts").slice(0, 2)).toEqual(["api/api/facets.py", "web/src/search/facets.ts"]);
    expect(filterFiles(index.paths, "")).toEqual([]);
  });
});

describe("file references in chats", () => {
  const ws = "/Users/me/chauffeur/workspaces/xyz-1";
  test("resolves workspace paths, absolute paths, repo paths and unique names, with their line", () => {
    expect(resolveFileRef("web/src/app.tsx", index, ws)).toEqual({ path: "web/src/app.tsx", line: null });
    expect(resolveFileRef("web/src/app.tsx:42", index, ws)).toEqual({ path: "web/src/app.tsx", line: 42 });
    expect(resolveFileRef(`${ws}/api/api/facets.py:7:3`, index, ws)).toEqual({
      path: "api/api/facets.py",
      line: 7,
    });
    expect(resolveFileRef("src/search/index.ts#L12-L20", index, ws)).toEqual({ path: "web/src/search/index.ts", line: 12 });
    expect(resolveFileRef("./api/facets.py", index, ws)).toEqual({ path: "api/api/facets.py", line: null });
    expect(resolveFileRef("tickets.md", index, ws)).toEqual({ path: ".chauffeur/tickets.md", line: null });
    expect(resolveFileRef("/private/tmp/w/web/src/app.tsx", index, "/tmp/w")).toEqual({
      path: "web/src/app.tsx",
      line: null,
    });
  });

  test("a path spelled in full under a root is exact, in the list or not", () => {
    expect(exactFileRef(".chauffeur/artifacts/note/note.md", index, ws)).toEqual({ path: ".chauffeur/artifacts/note/note.md", line: null });
    expect(exactFileRef("web/dist/app.js:12", index, ws)).toEqual({ path: "web/dist/app.js", line: 12 });
    expect(exactFileRef(`file://${ws}/.chauffeur/plan.md`, index, ws)).toEqual({ path: ".chauffeur/plan.md", line: null });
  });

  test("a path only the list can place is not exact", () => {
    // Inside a repo, a bare name, a root alone, another workspace, a way out of the root.
    for (const text of ["src/app.tsx", "notes.md", "web", "web/", "/Users/me/chauffeur/workspaces/other/web/a.ts", "web/../api/a.py"]) {
      expect(exactFileRef(text, index, ws)).toBeNull();
    }
  });

  test("a path the list lacks may be inside any root, a bare name or a way out in none", () => {
    expect(unlistedFileRefs("web/dist/app.js:12", index, ws)).toEqual([{ path: "web/dist/app.js", line: 12 }]);
    expect(unlistedFileRefs("dist/app.js:12", index, ws)).toEqual([
      { path: "web/dist/app.js", line: 12 },
      { path: "api/dist/app.js", line: 12 },
      { path: ".chauffeur/dist/app.js", line: 12 },
    ]);
    for (const text of ["app.js", "../dist/app.js", "/etc/hosts", "https://example.com/a.js"]) {
      expect(unlistedFileRefs(text, index, ws)).toEqual([]);
    }
  });

  test("a path from a folder inside a repo names the files that end with it, by whole names", () => {
    expect(filesEndingWith("search/facets.ts:4", index, ws)).toEqual([{ path: "web/src/search/facets.ts", line: 4 }]);
    expect(filesEndingWith("README.md", index, ws).map((ref) => ref.path)).toEqual(["web/README.md", "api/README.md"]);
    expect(filesEndingWith("arch/facets.ts", index, ws)).toEqual([]);
    expect(filesEndingWith("search", index, ws)).toEqual([]);
  });

  test("a path in a document is read from the document's folder, inside the workspace", () => {
    expect(besideDocument("shots/a b.png", ".chauffeur/qa/report.md")).toBe(".chauffeur/qa/shots/a b.png");
    expect(besideDocument("./shots/", "web/guide.md")).toBe("web/shots");
    expect(besideDocument("../../api/a.ts", "web/docs/guide.md")).toBe("api/a.ts");
    // An empty part is no folder: neither one to go up from, nor the root of the disk.
    expect(besideDocument("..//../api//a.ts", "web/docs/guide.md")).toBe("api/a.ts");
    expect(besideDocument("../..//Users/me/a.md", "web/docs/guide.md")).toBe("Users/me/a.md");
    for (const path of ["/tmp/a.png", "file:///tmp/a.png"]) expect(besideDocument(path, "web/docs/guide.md")).toBeNull();
    for (const above of ["../../../api/a.ts", "../../..//Users/me/a.md", "..//..//..//a.ts", "a/../../../../a.ts"]) {
      expect(besideDocument(above, "web/docs/guide.md")).toBeNull();
    }
    expect(besideDocument("shots/a.png", null)).toBeNull();
    expect(besideFileRef("`../b.md#L3`", "web/docs/guide.md")).toEqual({ path: "web/b.md", line: 3 });
    expect(besideFileRef("npm run build", "web/docs/guide.md")).toBeNull();
  });

  test("a document's text names the file beside it, else one elsewhere once nothing is there", () => {
    const named = (text: string, document: string | null) => resolveDocumentRef(text, document, index, ws);
    expect(named("facets.ts:4", "web/src/search/notes.md")).toEqual({ path: "web/src/search/facets.ts", line: 4 });
    expect(named("facets.ts:4", "web/docs/notes.md")).toEqual({ path: "web/docs/facets.ts", line: 4, orElse: { path: "web/src/search/facets.ts", line: 4 } });
    expect(named("facets.ts:4", null)).toEqual({ path: "web/src/search/facets.ts", line: 4 });
    expect(named("gone.ts", "web/docs/notes.md")).toBeNull();
    // Beside the repos: not the only repo's root file of that name.
    expect(named("../../package.json", "web/docs/notes.md")).toBeNull();
  });

  test("refuses what is ambiguous, missing or not a path", () => {
    expect(resolveFileRef("README.md", index, ws)).toBeNull();
    expect(resolveFileRef("facets.ts.bak", index, ws)).toBeNull();
    expect(resolveFileRef("/etc/hosts", index, ws)).toBeNull();
    expect(resolveFileRef("https://example.com/a.ts", index, ws)).toBeNull();
    expect(resolveFileRef("npm run build", index, ws)).toBeNull();
    expect(resolveFileRef("useState", index, ws)).toBeNull();
  });
});

describe("paths Finder may show", () => {
  const here = "/Users/j/chauffeur/workspaces/mine";
  const other = "/Users/j/chauffeur/workspaces/merge-check/.chauffeur/recipes/aime";

  test("a folder of another workspace, as a path or a file:// link", () => {
    expect(resolveWorkspacesPath(`${other}/`, here)).toBe(other);
    expect(resolveWorkspacesPath(`file://${other}/`, here)).toBe(other);
    expect(resolveWorkspacesPath(`(${other}).`, here)).toBe(other);
  });

  test("nothing outside the folder of the workspaces", () => {
    expect(resolveWorkspacesPath("/Users/j/Documents", here)).toBeNull();
    expect(resolveWorkspacesPath("/Users/j/chauffeur/workspaces", here)).toBeNull();
    expect(resolveWorkspacesPath("/Users/j/chauffeur/workspaces-old/x", here)).toBeNull();
    expect(resolveWorkspacesPath(`${other}/../../../../../../etc`, here)).toBeNull();
    expect(resolveWorkspacesPath("web/src", here)).toBeNull();
    expect(resolveWorkspacesPath(other, null)).toBeNull();
  });
});

test("an image a document names is read from the document's folder, an absolute path as written", () => {
  expect(imagePath("shots/a.png", ".chauffeur/report.md")).toBe(".chauffeur/shots/a.png");
  expect(imagePath("../a.png", "web/docs/guide.md")).toBe("web/docs/../a.png");
  expect(imagePath("/tmp/a.png", "web/docs/guide.md")).toBe("/tmp/a.png");
  expect(imagePath("file:///tmp/a.png", "web/docs/guide.md")).toBe("file:///tmp/a.png");
});

test("a text names the files of a folder from it, however macOS spells the folder", () => {
  expect(relativeTo("/tmp/ws", "Read /private/tmp/ws/web/a.ts and /tmp/ws/b.md")).toBe("Read web/a.ts and b.md");
  expect(relativeTo("/tmp/ws/", "/tmp/ws2/a.ts")).toBe("/tmp/ws2/a.ts");
  expect(relativeTo(null, "/tmp/ws/a.ts")).toBe("/tmp/ws/a.ts");
});
