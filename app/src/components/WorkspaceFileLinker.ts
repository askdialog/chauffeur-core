// The file linker of a workspace's chat, board and Files tab, built on its file index from the daemon.

import { useEffect, useMemo, useRef } from "react";
import { ErrorCode } from "@chauffeur/protocol";
import { besideDocument, besideFileRef, type FileRef, filesEndingWith, resolveDocumentRef, resolveWorkspacesPath, splitLine, unlistedFileRefs } from "@/lib/files";
import { hasCode } from "@/lib/rpc";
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
    const open = ({ path, line }: FileRef) => (from ? openFileBeside(workspaceId, from, path, line) : openFile(workspaceId, path, line));
    const reveal = (path: string, beside: string | null) => {
      if (!here) return;
      // In full, the daemon looks for it there only: a relative path may also be inside a repo.
      if (beside && workspacePath) void revealFile(workspaceId, `${workspacePath}/${beside}`, path);
      else void revealFile(workspaceId, path);
    };
    return {
      resolve: (text: string) => resolveDocumentRef(text, document, index, workspacePath),
      resolveFresh: async (text: string) => {
        await loadFileIndex(workspaceId, 0);
        const fresh = useApp.getState().fileIndex[workspaceId]?.index;
        if (!fresh) return null;
        const known = resolveDocumentRef(text, document, fresh, workspacePath);
        if (known) return known;
        const beside = besideFileRef(text, document);
        if (beside) {
          const found = await whatIsAt(workspaceId, beside);
          if (found !== "nothing") return found === "file" ? beside : null;
        }
        const unlisted = unlistedFileRefs(text, fresh, workspacePath);
        const kinds = await Promise.all(unlisted.map((ref) => whatIsAt(workspaceId, ref)));
        const files = unlisted.filter((_, i) => kinds[i] === "file");
        return only(files) ?? only(filesEndingWith(text, fresh, workspacePath));
      },
      resolveFolder: (text: string) => (here ? resolveWorkspacesPath(text, workspacePath) : null),
      open: (ref: FileRef) => {
        const { orElse } = ref;
        if (orElse) void whatIsAt(workspaceId, ref).then((found) => open(found === "nothing" ? orElse : ref));
        else open(ref);
      },
      canReveal: here,
      reveal: ({ path, orElse }: FileRef) => (orElse ? reveal(orElse.path, path) : reveal(path, null)),
      revealPath: (path: string) => {
        const written = splitLine(path).path;
        reveal(written, besideDocument(written, document));
      },
    };
  }, [index, workspaceId, workspacePath, here, from, document]);
}

function only(refs: FileRef[]): FileRef | null {
  return refs.length === 1 ? refs[0] : null;
}

/**
 * What the daemon finds at a path that a list cut short or a `.gitignore` kept out of the list: a
 * file, even one it fails to read (opening it says why), nothing, or what only Finder may show (a folder).
 */
async function whatIsAt(workspaceId: string, { path }: FileRef): Promise<"file" | "nothing" | "other"> {
  try {
    await client.call("files.read", { workspace: workspaceId, path });
  } catch (error) {
    if (hasCode(error, ErrorCode.NOT_FOUND)) return "nothing";
    if (hasCode(error, ErrorCode.BAD_REQUEST)) return "other";
  }
  return "file";
}
