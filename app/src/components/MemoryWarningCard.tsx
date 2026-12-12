// The memory guard's card at the foot of the sidebar (docs/adr/memory-guard.md): what Chauffeur's
// processes use past the limit, what the guard closed, and who uses the most, each opening its chat
// or workspace. It goes when memory comes back under the limit, or when the user closes it.

import { MemoryStick, X } from "lucide-react";
import { workspaceName } from "@/lib/format";
import { culpritText, warningDetail, warningTitle } from "@/lib/memoryGuard";
import { dismissMemoryWarning, selectChat, selectWorkspace, useApp } from "@/state/app";
import { IconButton } from "./ui";

export function MemoryWarningCard() {
  const warning = useApp((s) => s.memoryWarning);
  const workspaces = useApp((s) => s.workspaces);
  if (!warning) return null;
  const nameOf = (id: string) => {
    const workspace = workspaces[id];
    return workspace && workspaceName(workspace);
  };
  return (
    <div className="mx-2 mb-2 shrink-0 rounded-lg border border-line bg-raised p-2.5 text-[12px] shadow-sm" data-testid="memory-warning">
      <div className="flex items-start gap-2">
        <MemoryStick size={14} className="mt-px shrink-0 text-attention" />
        <div className="min-w-0 flex-1">
          <div className="font-medium text-fg">{warningTitle(warning)}</div>
          <div className="mt-0.5 text-muted">{warningDetail(warning)}</div>
          {warning.culprits.length > 0 && (
            <ul className="mt-1.5 space-y-0.5">
              {warning.culprits.map((culprit) => {
                const workspaceId = culprit.workspace_id;
                const known = workspaceId !== null && workspaces[workspaceId] !== undefined;
                const text = culpritText(culprit, nameOf);
                const open = () => {
                  if (!workspaceId) return;
                  if (culprit.chat_id) selectChat(workspaceId, culprit.chat_id);
                  else selectWorkspace(workspaceId);
                };
                return (
                  <li key={`${culprit.what}:${workspaceId ?? ""}`} className="break-words">
                    {known ? (
                      <button type="button" onClick={open} className="text-left text-accent hover:underline" title={text} data-testid="memory-culprit">
                        {text}
                      </button>
                    ) : (
                      <span className="text-fg" title={text} data-testid="memory-culprit">{text}</span>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        <IconButton title="Close" onClick={dismissMemoryWarning} data-testid="memory-warning-dismiss">
          <X size={12} />
        </IconButton>
      </div>
    </div>
  );
}
