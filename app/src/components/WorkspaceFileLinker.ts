// The file linker of a workspace's chat, board and Files tab, built on its file index from the daemon.

import { useEffect, useMemo, useRef } from "react";
import { type FileIndex, type FileRef, filesEndingWith, readings, resolveFileRef, resolveWorkspacesPath, splitLine, unlistedFileRefs } from "@/lib/files";
import type { ViewId } from "@/lib/splitLayout";
import { client, loadFileIndex, openFile, revealFile, useApp } from "@/state/app";
import { openFileBeside } from "@/state/split";
import type { FileLinker } from "./FileLinks";

type Options = {
  /** The view naming the files: they open in the Files view beside it (`openFileBeside`). */
  from?: ViewId;
  /** Changes when the agent may have made files (a turn ended): the files are listed again. */
  revision?: number;
  /** The file naming the files, whose folder they are named from first; none for a chat or the board's note. */
  document?: string | null;
};

/** A linker for a workspace's view; null until its files are listed. */
export function useWorkspaceFileLinker(workspaceId: string, workspacePath: string | null, options: Options = {}): FileLinker | null {
  const { from, revision, document = null } = options;
  const index = useApp((s) => s.fileIndex[workspaceId]?.index ?? null);
  // Moved to another machine: its files are there, Finder shows none of them.
  const here = useApp((s) => !s.workspaces[workspaceId]?.moved_to);
  useEffect(() => {
    void loadFileIndex(workspaceId);
  }, [workspaceId]);
  // A file the agent wrote during a turn is named in its answer as code, which the list taken
  // before it would leave as plain text: once the turn ends, the files are listed again.
  const seen = useRef(revision);
  useEffect(() => {
    if (revision === seen.current) return;
    seen.current = revision;
    void loadFileIndex(workspaceId, 0);
  }, [workspaceId, revision]);
  return useMemo(() => {
    if (!index) return null;
    const listed = (text: string, files: FileIndex) =>
      readings(text, document).map((name) => resolveFileRef(name, files, workspacePath)).find((ref) => ref !== null) ?? null;
    return {
      resolve: (text: string) => listed(text, index),
      resolveFresh: async (text: string) => {
        await loadFileIndex(workspaceId, 0);
        const fresh = useApp.getState().fileIndex[workspaceId]?.index;
        if (!fresh) return null;
        const known = listed(text, fresh);
        if (known) return known;
        for (const name of readings(text, document)) {
          const unlisted = await onlyReadable(workspaceId, unlistedFileRefs(name, fresh, workspacePath));
          if (unlisted) return unlisted;
        }
        const ending = filesEndingWith(text, fresh, workspacePath);
        return ending.length === 1 ? ending[0] : null;
      },
      resolveFolder: (text: string) => (here ? resolveWorkspacesPath(text, workspacePath) : null),
      open: (ref: FileRef) =>
        from ? openFileBeside(workspaceId, from, ref.path, ref.line) : openFile(workspaceId, ref.path, ref.line),
      canReveal: here,
      reveal: (ref: FileRef) => {
        if (here) void revealFile(workspaceId, ref.path);
      },
      revealPath: (path: string) => {
        if (here) void revealFile(workspaceId, ...readings(splitLine(path).path, document));
      },
    };
  }, [index, workspaceId, workspacePath, here, from, document]);
}

/**
 * The one of `refs` the daemon reads a file at, which a list cut short or a `.gitignore` kept out
 * of the list; null when it reads none (a folder, a path that does not exist) or several.
 */
async function onlyReadable(workspaceId: string, refs: FileRef[]): Promise<FileRef | null> {
  const read = refs.map((ref) => client.call("files.read", { workspace: workspaceId, path: ref.path }).then(() => ref, () => null));
  const found = (await Promise.all(read)).filter((ref) => ref !== null);
  return found.length === 1 ? found[0] : null;
}
