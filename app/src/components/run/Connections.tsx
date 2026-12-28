import type { WorkspaceInfo } from "@chauffeur/protocol";
import { KeyRound } from "lucide-react";
import { useEffect, useState } from "react";
import { openExternal } from "@/lib/native";
import { errorMessage } from "@/lib/rpc";
import { sessionStateText } from "@/lib/sessions";
import { client, toast } from "@/state/app";
import { useWorkspaceSelector, type WorkspaceSession } from "@/state/session";
import { Button, cx } from "../ui";

/**
 * The logins the workspace's repos declare (`[sessions.<name>]` of `.chauffeur/settings.toml`), under
 * their run commands: whether each holds, and Log in, which opens the link the login prints.
 */
export function Connections({ workspace, session }: { workspace: WorkspaceInfo; session: WorkspaceSession }) {
  const sessions = useWorkspaceSelector(session, (s) => s.sessions);
  const [loggingIn, setLoggingIn] = useState<string | null>(null);

  // Checked as the menu opens; what they were is shown meanwhile.
  useEffect(() => {
    client.call("session.list", { workspace: workspace.id }).then(
      (listed) => session.listSessions(listed.sessions),
      (error) => toast(`Could not check the connections: ${errorMessage(error)}`, "error"),
    );
  }, [workspace.id, session]);

  const login = async (name: string) => {
    setLoggingIn(name);
    try {
      const result = await client.call("session.login", { workspace: workspace.id, name, remote: false });
      if (result.url) await openExternal(result.url);
      // The code the page asks for, when it asks one, or what the login said.
      if (result.output) toast(result.output, "info");
    } catch (error) {
      toast(`Could not start the login: ${errorMessage(error)}`, "error");
    } finally {
      setLoggingIn(null);
    }
  };

  const list = Object.values(sessions).sort((a, b) => a.label.localeCompare(b.label));
  return list.map((item) => (
    <div key={item.name} className="flex min-h-9 items-center gap-2 border-t border-line px-3 py-1.5 text-[12px] text-muted" data-testid="run-connection">
      <KeyRound size={13} className="shrink-0" aria-hidden />
      <span className="min-w-0 flex-1 truncate" title={item.repo ? `${item.label} (${item.repo})` : item.label}>
        {item.label}: <span className={cx(item.state === "expired" && !item.logging_in && "text-danger")}>{sessionStateText(item)}</span>
      </span>
      {item.state !== "holds" && (
        <Button size="sm" onClick={() => void login(item.name)} busy={loggingIn === item.name}>
          {item.logging_in ? "Log in again" : "Log in"}
        </Button>
      )}
    </div>
  ));
}
