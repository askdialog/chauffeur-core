// The file linker of a workspace's chat, board and Files tab, built on its file index from the daemon.

import { useEffect, useMemo, useRef } from "react";
import { exactFileRef, type FileRef, resolveFileRef, resolveWorkspacesPath } from "@/lib/files";
import type { ViewId } from "@/lib/splitLayout";
import { client, loadFileIndex, openFile, revealFile, useApp } from "@/state/app";
import { openFileBeside } from "@/state/split";
import type { FileLinker } from "./FileLinks";

type Options = {
  /** The view naming the files: they open in the Files view beside it (`openFileBeside`). */
  from?: ViewId;
  /** Changes when the agent may have made files (a turn ended): the files are listed again. */
  revision?: number;
};

/** A linker for a workspace's view; null until its files are listed. */
export function useWorkspaceFileLinker(workspaceId: string, workspacePath: string | null, options: Options = {}): FileLinker | null {
  const { from, revision } = options;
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
  return useMemo(
    () =>
      index && {
        resolve: (text: string) => resolveFileRef(text, index, workspacePath),
        resolveFresh: async (text: string) => {
          await loadFileIndex(workspaceId, 0);
          const fresh = useApp.getState().fileIndex[workspaceId]?.index;
          if (!fresh) return null;
          return resolveFileRef(text, fresh, workspacePath) ?? readableFileRef(workspaceId, exactFileRef(text, fresh, workspacePath));
        },
        resolveFolder: (text: string) => (here ? resolveWorkspacesPath(text, workspacePath) : null),
        open: (ref: FileRef) =>
          from ? openFileBeside(workspaceId, from, ref.path, ref.line) : openFile(workspaceId, ref.path, ref.line),
        canReveal: here,
        reveal: (ref: FileRef) => {
          if (here) void revealFile(workspaceId, ref.path);
        },
        revealPath: (path: string) => {
          if (here) void revealFile(workspaceId, path);
        },
      },
    [index, workspaceId, workspacePath, here, from],
  );
}

/**
 * `ref` when the daemon reads a file at its path, which a list cut short or a `.gitignore` kept
 * out of the list; null when it reads none there (a folder, a path that does not exist).
 */
async function readableFileRef(workspaceId: string, ref: FileRef | null): Promise<FileRef | null> {
  if (!ref) return null;
  try {
    await client.call("files.read", { workspace: workspaceId, path: ref.path });
    return ref;
  } catch {
    return null;
  }
}
