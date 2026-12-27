// The file linker of a workspace's chat, board and Files tab, built on its file index from the daemon.

import { useEffect, useMemo, useRef } from "react";
import { ErrorCode } from "@chauffeur/protocol";
import { besideFileRef, type FileRef, filesEndingWith, type RevealTarget, resolveDocumentRef, resolveWorkspacesPath, revealTargets, unlistedFileRefs } from "@/lib/files";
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
    const reveal = (targets: RevealTarget[]) => {
      if (here) void revealFile(workspaceId, ...targets);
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
        // Several there, or a folder: Finder's answer, not a file deeper in the workspace.
        if (kinds.some((kind) => kind !== "nothing")) return only(unlisted.filter((_, i) => kinds[i] === "file"));
        return only(filesEndingWith(text, fresh, workspacePath));
      },
      resolveFolder: (text: string) => (here ? resolveWorkspacesPath(text, workspacePath) : null),
      open: (ref: FileRef) => {
        const { orElse } = ref;
        if (orElse) void whatIsAt(workspaceId, ref).then((found) => open(found === "nothing" ? orElse : ref));
        else open(ref);
      },
      canReveal: here,
      reveal: ({ path, orElse }: FileRef) => {
        const targets = [{ path, exact: true }];
        if (orElse) targets.push({ path: orElse.path, exact: true });
        reveal(targets);
      },
      revealPath: (path: string) => reveal(revealTargets(path, document)),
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
