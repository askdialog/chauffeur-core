// What GitHub still needs before its repos can be chosen: git, then an account. In the second step
// of the first launch, and atop "New workspace".

import type { GithubStatus } from "@chauffeur/protocol";
import { Download } from "lucide-react";
import { useState } from "react";
import { isConnecting } from "@/lib/github";
import { errorMessage } from "@/lib/rpc";
import { client } from "@/state/app";
import { refreshGithub } from "@/state/github";
import { GithubConnection } from "../GithubSetup";
import { GithubMark } from "../RepoPicker";
import { Button, Spinner } from "../ui";
import { Stuck } from "./Stuck";

/** `onLater`, when the step can wait for git; `line`, where it has only a line's room, as an agent has. */
export function GithubCard({ status, onLater, line = false }: { status: GithubStatus; onLater?: () => void; line?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [gitAsked, setGitAsked] = useState(false);
  const run = async (method: "git.install" | "github.connect" | "github.cancel", failure: string) => {
    setBusy(true);
    setError(null);
    try {
      await client.call(method, {});
      if (method === "git.install") setGitAsked(true);
      await refreshGithub();
    } catch (e) {
      setError(`${failure}: ${errorMessage(e)}`);
    } finally {
      setBusy(false);
    }
  };
  const failed = error && <p role="alert" className="mt-2 text-[12px] text-danger selectable">{error}</p>;

  if (!status.git) {
    const apple = status.git_install === "xcode";
    return (
      <Stuck
        icon={Download}
        title="One tool is missing: git"
        testId="git-missing"
        detail={apple ? "xcode-select: no developer tools were found" : "git is not on your PATH"}
        actions={
          <>
            {apple && !gitAsked && <Button variant="primary" busy={busy} onClick={() => void run("git.install", "Could not open Apple's installer")}>Install git</Button>}
            {gitAsked && <span role="status" className="flex items-center gap-2 text-[12.5px] text-muted"><Spinner /> In Apple's window, click Install.</span>}
            {onLater && <Button onClick={onLater}>Later</Button>}
          </>
        }
      >
        It keeps your code's history.{" "}
        {apple ? "macOS installs it in a few minutes" : <>Install it with <code className="font-mono text-fg selectable">{status.git_install}</code></>}, and this goes on by itself.
        {failed}
      </Stuck>
    );
  }
  const under = status.connecting && <GithubConnection connecting={status.connecting} onCancel={() => void run("github.cancel", "Could not cancel")} />;
  const connect = !isConnecting(status) && (
    <Button variant={line ? "secondary" : "primary"} className={line ? undefined : "h-8 px-3.5 text-[13px]"} busy={busy} onClick={() => void run("github.connect", "Could not connect GitHub")} data-testid="connect-github">
      {status.connecting?.error ? "Try again" : "Connect GitHub"}
    </Button>
  );
  if (line) {
    return (
      <div className="rounded-[10px] border border-line bg-panel px-4 py-2.5" data-testid="connect-github-card">
        <div className="flex min-h-11 items-center gap-3">
          <span className="flex size-[34px] shrink-0 items-center justify-center rounded-lg border border-line bg-raised"><GithubMark size={18} /></span>
          <div className="min-w-0 flex-1">
            <div className="text-[13.5px] font-semibold text-fg">GitHub</div>
            <p className="text-[12.5px] text-muted">All your repos, and your organizations'</p>
          </div>
          {connect}
        </div>
        {under && <div className="mt-2 pl-[46px]">{under}</div>}
        {failed}
      </div>
    );
  }
  return (
    <div className="rounded-[10px] border border-line bg-panel px-4 py-4.5" data-testid="connect-github-card">
      <GithubMark size={22} />
      <div className="mt-2.5 text-[14px] font-semibold text-fg">All your repos, and your organizations'</div>
      <p className="mt-0.5 mb-3.5 text-[12.5px] text-muted">You sign in in your browser, once.</p>
      <div className="space-y-2">{under}{connect}</div>
      {failed}
    </div>
  );
}
