import { expect, spyOn } from "bun:test";
import type { FileRevealParams, FileRoot } from "@chauffeur/protocol";
import type { RevealTarget } from "@/lib/files";
import { domTest } from "@/test/dom";
import type { FileLinker } from "./FileLinks";

const file = import.meta.path;
const W1 = "/Users/me/chauffeur/workspaces/w1";

domTest("a path the list lacks resolves when the daemon reads a file there", file, async ({ render, until }) => {
  const { client } = await import("@/state/app");
  const { RpcCallError } = await import("@/lib/rpc");
  const { useWorkspaceFileLinker } = await import("./WorkspaceFileLinker");
  // The notes folder holds more files than are listed: the new note is not among them.
  const roots: FileRoot[] = [{ name: ".chauffeur", repo: null, files: ["tickets.md"], truncated: true }];
  const call = spyOn(client, "call").mockImplementation(async (method, params) => {
    if (method === "files.list") return { roots };
    const { path } = params as { path: string };
    if (path === ".chauffeur/artifacts/note/note.md") return {};
    if (path === ".chauffeur/artifacts/note") throw new RpcCallError(method, { code: 400, message: `${path} is not a file` });
    throw new RpcCallError(method, { code: 404, message: `${path} not found` });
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
    expect(await resolve(".chauffeur/artifacts/gone.md")).toBeNull();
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

/**
 * A daemon with `listed` as each root's files, that reads `readable` too, and shows `shown` in
 * Finder; it fails on `broken`, by the code and message given.
 */
async function daemonWith(
  listed: Record<string, string[]>,
  { readable = [], shown = [], broken = {} }: { readable?: string[]; shown?: string[]; broken?: Record<string, { code: number; message: string }> } = {},
) {
  const { client } = await import("@/state/app");
  const { RpcCallError } = await import("@/lib/rpc");
  const roots: FileRoot[] = Object.entries(listed).map(([name, files]) => ({ name, repo: name === ".chauffeur" ? null : name, files, truncated: false }));
  const there: Record<string, string[]> = { "files.read": readable, "files.reveal": shown };
  return spyOn(client, "call").mockImplementation(async (method, params) => {
    if (method === "files.list") return { roots };
    const { path } = params as { path: string };
    if (broken[path]) throw new RpcCallError(method, broken[path]);
    if (there[method]?.includes(path)) return {};
    throw new RpcCallError(method, { code: 404, message: `${path.split("/")[0]} in this workspace not found` });
  });
}

/** What the app asked Finder for, in order. */
function askedToShow(call: Awaited<ReturnType<typeof daemonWith>>): RevealTarget[] {
  const asked = call.mock.calls.filter(([method]) => method === "files.reveal");
  return asked.map(([, params]) => {
    const { path, exact } = params as FileRevealParams;
    return { path, exact };
  });
}

/** The linker of workspace w1's chat, or of its Files tab showing `document`. */
async function linkerOf({ render, until }: Pick<Parameters<Parameters<typeof domTest>[2]>[0], "render" | "until">, text: string, document?: string) {
  const { useWorkspaceFileLinker } = await import("./WorkspaceFileLinker");
  const { FileLinkContext } = await import("./FileLinks");
  const { Markdown } = await import("./Markdown");
  let linker: FileLinker | null = null;
  function Message() {
    linker = useWorkspaceFileLinker("w1", W1, { document });
    return <FileLinkContext.Provider value={linker}><Markdown text={text} /></FileLinkContext.Provider>;
  }
  await render(<Message />);
  await until(() => linker !== null);
  return linker as unknown as FileLinker;
}

domTest("a path written from inside a repo or a deeper folder resolves when one file is so named", file, async (dom) => {
  const call = await daemonWith(
    { api: ["src/a.ts"], web: ["src/b.ts"], ".chauffeur": ["qa/shots/home.png", "qa-1/shots/menu.png", "qa-2/shots/menu.png", "old/build/log.txt", "old/build/raw"] },
    // What git ignores is in no list.
    { readable: ["web/dist/app.js", "api/build/log.txt", "web/build/log.txt"], broken: { "web/build/raw": { code: 400, message: "web/build/raw is not a file" } } },
  );
  try {
    const linker = await linkerOf(dom, "");
    expect(await linker.resolveFresh("dist/app.js:12")).toEqual({ path: "web/dist/app.js", line: 12 });
    expect(await linker.resolveFresh("shots/home.png")).toEqual({ path: ".chauffeur/qa/shots/home.png", line: null });
    // Two files are so named: none is opened for the other, nor a third one whose path ends so.
    expect(await linker.resolveFresh("build/log.txt")).toBeNull();
    // A folder is there: Finder shows it.
    expect(await linker.resolveFresh("build/raw")).toBeNull();
    expect(await linker.resolveFresh("shots/menu.png")).toBeNull();
  } finally { call.mockRestore(); }
});

domTest("a document's links are named from its own folder first", file, async (dom) => {
  const call = await daemonWith({ web: ["README.md", "docs/README.md"], ".chauffeur": ["qa-1/shots/menu.png", "qa-2/shots/menu.png", "plan.md"] });
  try {
    const linker = await linkerOf(dom, "", ".chauffeur/qa-2/report.md");
    expect(linker.resolve("shots/menu.png")).toEqual({ path: ".chauffeur/qa-2/shots/menu.png", line: null });
    expect(linker.resolve("../plan.md")).toEqual({ path: ".chauffeur/plan.md", line: null });
    // Named from the workspace's folder, as agents do, unless one is there beside it.
    expect(linker.resolve("web/docs/README.md:3")).toEqual({ path: ".chauffeur/qa-2/web/docs/README.md", line: 3, orElse: { path: "web/docs/README.md", line: 3 } });
  } finally { call.mockRestore(); }
});

domTest("a document's link opens the file beside it, even one no list has, before one so named elsewhere", file, async (dom) => {
  const { useApp } = await import("@/state/app");
  const beside = "web/docs/shots/home.png";
  const opened = async (link: string, options: Parameters<typeof daemonWith>[1]) => {
    const call = await daemonWith({ api: ["shots/home.png"], web: ["docs/report.md"] }, options);
    try {
      useApp.setState({ filesRequest: {}, fileIndex: {} });
      await linkerOf(dom, link, "web/docs/report.md");
      await dom.until(() => !!document.querySelector("[title]"));
      // Which of the two it opens is known once it is asked only.
      expect(document.querySelector<HTMLElement>("[title]")?.title).toBe("Open shots/home.png:3");
      await dom.click("[title]");
      await dom.until(() => !!useApp.getState().filesRequest.w1);
      const { path, line } = useApp.getState().filesRequest.w1 as { path: string; line: number };
      expect(line).toBe(3);
      return path;
    } finally { call.mockRestore(); }
  };
  for (const link of ["[home](shots/home.png:3)", "`shots/home.png:3`"]) {
    expect(await opened(link, { readable: [beside] })).toBe(beside);
    expect(await opened(link, {})).toBe("api/shots/home.png");
    // One that cannot be read is there all the same: the Files tab says why.
    for (const code of [-32603, 400]) expect(await opened(link, { broken: { [beside]: { code, message: "Permission denied" } } })).toBe(beside);
  }
});

domTest("a document's link shows in Finder the file beside it before one so named elsewhere", file, async (dom) => {
  const call = await daemonWith({ api: ["shots/home.png"], web: ["docs/report.md"] }, { shown: ["api/shots/home.png"] });
  try {
    const linker = await linkerOf(dom, "", "web/docs/report.md");
    linker.reveal(linker.resolve("shots/home.png")!);
    await dom.until(() => askedToShow(call).length === 2);
    expect(askedToShow(call)).toEqual([{ path: "web/docs/shots/home.png", exact: true }, { path: "api/shots/home.png", exact: true }]);
  } finally { call.mockRestore(); }
});

domTest("what a document names beside it is never looked for elsewhere when it is there", file, async (dom) => {
  const listed = { web: ["CLAUDE.md", "docs/report.md", "old/docs/shots/home.png", "old/docs/raw"], api: ["src/a.ts"] };
  const call = await daemonWith(listed, {
    readable: ["web/out/a.log"],
    broken: { "web/docs/shots/home.png": { code: -32603, message: "Permission denied" }, "web/docs/docs/raw": { code: 400, message: "web/docs/docs/raw is not a file" } },
  });
  try {
    const linker = await linkerOf(dom, "", "web/docs/report.md");
    // There, though it cannot be read: not the one that ends so elsewhere.
    expect(await linker.resolveFresh("shots/home.png")).toEqual({ path: "web/docs/shots/home.png", line: null });
    // A folder, which Finder shows.
    expect(await linker.resolveFresh("docs/raw")).toBeNull();
    // Beside the repos, not at a repo's root nor in one: Finder shows those too.
    expect(linker.resolve("../../CLAUDE.md")).toBeNull();
    expect(await linker.resolveFresh("../../CLAUDE.md")).toBeNull();
    expect(await linker.resolveFresh("../../out/a.log")).toBeNull();
    // Out of the workspace.
    expect(linker.resolve("../../../api/src/a.ts")).toBeNull();
    expect(await linker.resolveFresh("../../../api/src/a.ts")).toBeNull();
  } finally { call.mockRestore(); }
});

domTest("a document's relative link is never asked for as an absolute path, however it is written", file, async (dom) => {
  const theirs = "/Users/me/chauffeur/workspaces/w2/notes.md";
  const call = await daemonWith({ web: ["docs/report.md"] });
  try {
    // As typed, then as markdown and the link's decoding read it.
    for (const up of ["../..", "%2E%2E/%2e.", "..\\/..", "..&#47;.."]) {
      call.mockClear();
      await linkerOf(dom, `[it](${up}/${theirs})`, "web/docs/report.md");
      await dom.click("a");
      await dom.until(() => askedToShow(call).length === 2);
      expect(askedToShow(call)).toEqual([{ path: theirs.slice(1), exact: true }, { path: `../../${theirs}`, exact: false }]);
    }
  } finally { call.mockRestore(); }
});

domTest("a click on a link shows in Finder what the app cannot open", file, async (dom) => {
  const log = `${W1}/out/a.log`;
  const call = await daemonWith({ web: ["src/b.ts"] }, { shown: ["shots/home.png", log, ".chauffeur/qa/shots", "web/src", "CLAUDE.md"] });
  const { useToasts } = await import("@/state/toasts");
  const asks = async (link: string, targets: RevealTarget[], document?: string) => {
    call.mockClear();
    await linkerOf(dom, `[it](${link})`, document);
    await dom.click("a");
    await dom.until(() => askedToShow(call).length === targets.length);
    expect(askedToShow(call)).toEqual(targets);
  };
  try {
    await asks("shots/home.png", [{ path: "shots/home.png", exact: false }]);
    // The line it ends with is not of its path.
    await asks(`${log}:12`, [{ path: log, exact: false }]);
    // In a document, beside it first and there only: elsewhere, a repo may have one so named.
    await asks("shots/", [{ path: ".chauffeur/qa/shots", exact: true }], ".chauffeur/qa/report.md");
    await asks("../../CLAUDE.md", [{ path: "CLAUDE.md", exact: true }], ".chauffeur/qa/report.md");
    await asks("web/src", [{ path: ".chauffeur/qa/web/src", exact: true }, { path: "web/src", exact: false }], ".chauffeur/qa/report.md");
    expect(useToasts.getState().toasts).toEqual([]);
  } finally { call.mockRestore(); }
});

domTest("a link to a file that is gone says so in plain words, not as an error", file, async (dom) => {
  const { useToasts, dismissToast } = await import("@/state/toasts");
  const { RpcCallError } = await import("@/lib/rpc");
  const call = await daemonWith({ web: ["src/b.ts"], ".chauffeur": ["qa-1/shots/menu.png", "qa-2/shots/menu.png"] });
  const daemon = call.getMockImplementation()!;
  let fails: { code: number; message: string } | null = null;
  call.mockImplementation(async (method, params) => {
    if (method === "files.reveal" && fails) throw new RpcCallError(method, fails);
    return daemon(method, params);
  });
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
    // Two that no list has: the daemon says so.
    fails = { code: 409, message: "dist/a.js is in api and in web: open the one you want from Files" };
    expect(await said("dist/a.js")).toEqual(["info", fails.message]);
    // Anything else that fails is an error, reported as such, however many files are so named.
    for (const code of [-32603, 400]) {
      fails = { code, message: "Finder refused" };
      expect(await said("shots/home.png")).toEqual(["error", "Could not show home.png: Finder refused"]);
      expect(await said("shots/menu.png")).toEqual(["error", "Could not show menu.png: Finder refused"]);
    }
  } finally { call.mockRestore(); }
});
