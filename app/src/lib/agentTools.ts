// The tools connected once for every agent (docs/adr/one-connection-per-tool.md), in words.

import type { ConnectionLevel, Tool, WorkspaceInfo } from "@chauffeur/protocol";
import { relativeTime, workspaceName } from "./format";

/** What agents can do in a tool. Chauffeur asks nothing itself: each agent does, as with its own tools. */
export const LEVELS: Record<ConnectionLevel, { name: string; detail: string }> = {
  write: { name: "Read and write", detail: "They ask first when their mode says." },
  read: { name: "Read only", detail: "They look things up and change nothing." },
};

/** Where a tool stands, in a sentence: what it brings while it is not connected, why it stopped working once it did. */
export function toolState({ name, about, status, level, account, error }: Tool): string {
  switch (status) {
    case "off":
      return `${about}.`;
    case "connecting":
      return `Waiting for ${name}…`;
    case "expired":
      return error ?? `${name} signed you out: your agents can no longer use it.`;
    case "failed":
      return error ?? `Could not connect ${name}.`;
    case "on":
      // A sign-in for more than it has went wrong: it still works as before.
      if (error) return `${error} It is still ${LEVELS[level].name.toLowerCase()}.`;
      return account ? `Connected as ${account}.` : "Connected.";
  }
}

/** Whether a tool waits for the user. */
export const toolNeedsUser = ({ status, error }: Tool): boolean => status === "expired" || status === "failed" || (status === "on" && !!error);

/** "Used 12m ago in Fix the login.": the workspace by its name, or by its folder's once it is gone. Null when it was not used, as far as the daemon remembers. */
export function lastUse({ status, last_used: used }: Tool, workspaces: Pick<WorkspaceInfo, "slug" | "title">[], now: number): string | null {
  if (status !== "on" || !used) return null;
  const workspace = workspaces.find(({ slug }) => slug === used.workspace);
  return `Used ${relativeTime(used.at, now)} in ${workspace ? workspaceName(workspace) : used.workspace}.`;
}
