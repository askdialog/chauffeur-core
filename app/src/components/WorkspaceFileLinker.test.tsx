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
