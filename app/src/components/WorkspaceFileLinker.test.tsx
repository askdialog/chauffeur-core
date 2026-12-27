import { expect, spyOn } from "bun:test";
import type { FileRoot } from "@chauffeur/protocol";
import { domTest } from "@/test/dom";
import type { FileLinker } from "./FileLinks";

const file = import.meta.path;

domTest("a path the list lacks resolves when the daemon reads a file there", file, async ({ render, until }) => {
  const { client } = await import("@/state/app");
  const { useWorkspaceFileLinker } = await import("./WorkspaceFileLinker");
  // The notes folder holds more files than are listed: the new note is not among them.
  const roots: FileRoot[] = [{ name: ".chauffeur", repo: null, files: ["tickets.md"], truncated: true }];
  const call = spyOn(client, "call").mockImplementation(async (method, params) => {
    if (method === "files.list") return { roots };
    if (method === "files.read" && (params as { path: string }).path === ".chauffeur/artifacts/note/note.md") return {};
    throw new Error("not a file");
  });
  let linker: FileLinker | null = null;
  function Probe() {
    linker = useWorkspaceFileLinker("w1", "/Users/me/chauffeur/workspaces/w1");
    return null;
  }
  try {
    await render(<Probe />);
    await until(() => linker !== null);
    const resolve = (text: string) => (linker as FileLinker).resolveFresh(text);

    expect(await resolve(".chauffeur/artifacts/note/note.md")).toEqual({ path: ".chauffeur/artifacts/note/note.md", line: null });
    // A folder, and a path that does not exist: the daemon reads no file there.
    expect(await resolve(".chauffeur/artifacts/note")).toBeNull();
    // Only the list can place a bare name: the daemon is not asked.
    const reads = () => call.mock.calls.filter(([method]) => method === "files.read").length;
    const before = reads();
    expect(await resolve("note.md")).toBeNull();
    expect(reads()).toBe(before);
    // A listed file needs no read either.
    expect(await resolve(".chauffeur/tickets.md")).toEqual({ path: ".chauffeur/tickets.md", line: null });
    expect(reads()).toBe(before);
  } finally {
    call.mockRestore();
  }
});

/** A daemon with `listed` as each root's files, that reads `readable` too, and shows `shown` in Finder. */
async function daemonWith(listed: Record<string, string[]>, { readable = [], shown = [] }: { readable?: string[]; shown?: string[] } = {}) {
  const { client } = await import("@/state/app");
  const { RpcCallError } = await import("@/lib/rpc");
  const roots: FileRoot[] = Object.entries(listed).map(([name, files]) => ({ name, repo: name === ".chauffeur" ? null : name, files, truncated: false }));
  const there: Record<string, string[]> = { "files.read": readable, "files.reveal": shown };
  return spyOn(client, "call").mockImplementation(async (method, params) => {
    if (method === "files.list") return { roots };
    const { path } = params as { path: string };
    if (there[method]?.includes(path)) return {};
    throw new RpcCallError(method, { code: 404, message: `${path.split("/")[0]} in this workspace not found` });
  });
}

/** The linker of workspace w1's chat, or of its Files tab showing `document`. */
async function linkerOf({ render, until }: Pick<Parameters<Parameters<typeof domTest>[2]>[0], "render" | "until">, text: string, document?: string) {
  const { useWorkspaceFileLinker } = await import("./WorkspaceFileLinker");
  const { FileLinkContext } = await import("./FileLinks");
  const { Markdown } = await import("./Markdown");
  let linker: FileLinker | null = null;
  function Message() {
    linker = useWorkspaceFileLinker("w1", "/Users/me/chauffeur/workspaces/w1", { document });
    return <FileLinkContext.Provider value={linker}><Markdown text={text} /></FileLinkContext.Provider>;
  }
  await render(<Message />);
  await until(() => linker !== null);
  return linker as unknown as FileLinker;
}

domTest("a path written from inside a repo or a deeper folder resolves when one file is so named", file, async (dom) => {
  const call = await daemonWith(
    { api: ["src/a.ts"], web: ["src/b.ts"], ".chauffeur": ["qa/shots/home.png", "qa-1/shots/menu.png", "qa-2/shots/menu.png"] },
    // What git ignores is in no list.
    { readable: ["web/dist/app.js", "api/build/log.txt", "web/build/log.txt"] },
  );
  try {
    const linker = await linkerOf(dom, "");
    expect(await linker.resolveFresh("dist/app.js:12")).toEqual({ path: "web/dist/app.js", line: 12 });
    expect(await linker.resolveFresh("shots/home.png")).toEqual({ path: ".chauffeur/qa/shots/home.png", line: null });
    // Two files are so named: none is opened for the other.
    expect(await linker.resolveFresh("build/log.txt")).toBeNull();
    expect(await linker.resolveFresh("shots/menu.png")).toBeNull();
  } finally { call.mockRestore(); }
});

domTest("a document's links are named from its own folder first", file, async (dom) => {
  const call = await daemonWith({ web: ["README.md", "docs/README.md"], ".chauffeur": ["qa-1/shots/menu.png", "qa-2/shots/menu.png", "plan.md"] });
  try {
    const linker = await linkerOf(dom, "", ".chauffeur/qa-2/report.md");
    expect(linker.resolve("shots/menu.png")).toEqual({ path: ".chauffeur/qa-2/shots/menu.png", line: null });
    expect(linker.resolve("../plan.md")).toEqual({ path: ".chauffeur/plan.md", line: null });
    expect(linker.resolve("web/docs/README.md:3")).toEqual({ path: "web/docs/README.md", line: 3 });
  } finally { call.mockRestore(); }
});

domTest("a click on a link shows in Finder what the app cannot open", file, async (dom) => {
  const log = "/Users/me/chauffeur/workspaces/w1/out/a.log";
  const call = await daemonWith({ web: ["src/b.ts"] }, { shown: ["shots/home.png", log, ".chauffeur/qa/shots/", "web/src"] });
  const { useToasts } = await import("@/state/toasts");
  const asks = async (link: string, paths: string[], document?: string) => {
    call.mockClear();
    await linkerOf(dom, `[it](${link})`, document);
    await dom.click("a");
    const asked = () => call.mock.calls.filter(([method]) => method === "files.reveal").map(([, params]) => (params as { path: string }).path);
    await dom.until(() => asked().length === paths.length);
    expect(asked()).toEqual(paths);
  };
  try {
    await asks("shots/home.png", ["shots/home.png"]);
    // The line it ends with is not of its path.
    await asks(`${log}:12`, [log]);
    // In a document, beside it first, then as written.
    await asks("shots/", [".chauffeur/qa/shots/"], ".chauffeur/qa/report.md");
    await asks("web/src", [".chauffeur/qa/web/src", "web/src"], ".chauffeur/qa/report.md");
    expect(useToasts.getState().toasts).toEqual([]);
  } finally { call.mockRestore(); }
});

domTest("a link to a file that is gone says so in plain words, not as an error", file, async (dom) => {
  const { useToasts, dismissToast } = await import("@/state/toasts");
  const { RpcCallError } = await import("@/lib/rpc");
  const call = await daemonWith({ web: ["src/b.ts"], ".chauffeur": ["qa-1/shots/menu.png", "qa-2/shots/menu.png"] });
  const said = async (link: string) => {
    await linkerOf(dom, `[it](${link})`);
    await dom.click("a");
    await dom.until(() => useToasts.getState().toasts.length > 0);
    const [toast] = useToasts.getState().toasts;
    dismissToast(toast.id);
    return [toast.level, toast.message];
  };
  try {
    expect(await said("shots/home.png")).toEqual(["info", "shots/home.png is no longer in this workspace"]);
    expect(await said("shots/")).toEqual(["info", "shots/ is no longer in this workspace"]);
    expect(await said("/Users/me/chauffeur/workspaces/w2/.chauffeur/notes.md")).toEqual(["info", "notes.md is no longer in its workspace"]);
    // Two are there: which one the agent means is not known, and neither is gone.
    expect(await said("shots/menu.png")).toEqual(["info", "Several files of this workspace are named shots/menu.png: open the one you want from Files"]);
    // Anything else that fails is an error, reported as such.
    call.mockImplementation(async (method) => {
      if (method === "files.list") return { roots: [] };
      throw new RpcCallError(method, { code: -32603, message: "no such program" });
    });
    expect(await said("shots/home.png")).toEqual(["error", "Could not show home.png: no such program"]);
  } finally { call.mockRestore(); }
});
