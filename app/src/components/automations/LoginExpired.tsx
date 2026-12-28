// A login automations go without, asked for once for them all: each goes on by itself once the user
// has logged in (docs/adr/a-run-says-what-it-did.md).

import type { RunLogin } from "@chauffeur/protocol";
import type { ComponentProps } from "react";
import { type AwaitedLogin, goWithout } from "@/lib/awaitedLogins";
import { logIn, useStartedLogin } from "@/state/logins";
import { Button } from "../ui";
import { Trouble } from "./common";

type LogInProps = { login: RunLogin; workspace: string; onLogIn?: () => void } & Pick<ComponentProps<typeof Button>, "size" | "variant" | "tabIndex">;

export function LogInButton({ login, workspace, onLogIn, ...props }: LogInProps) {
  const started = useStartedLogin(workspace, login.name);
  const click = () => {
    void logIn(workspace, login.name);
    onLogIn?.();
  };
  return (
    <Button {...props} busy={started?.busy} onClick={click}>
      {started && !started.busy ? "Log in again" : "Log in"}
    </Button>
  );
}

/** What to do once a login has started: what it printed too, the code its page asks for when it asks one. */
export function LoginStarted({ login, workspace }: { login: RunLogin; workspace: string }) {
  const started = useStartedLogin(workspace, login.name);
  if (!started || started.busy) return null;
  return (
    <>
      <p className="mt-1 text-[12.5px] text-muted">Finish the login in your browser.</p>
      {started.printed && (
        <pre className="mt-1.5 max-h-40 overflow-auto rounded bg-panel px-2 py-1.5 font-mono text-[11.5px] whitespace-pre-wrap text-muted selectable" data-testid="login-printed">
          {started.printed}
        </pre>
      )}
    </>
  );
}

export function LoginExpired({ login, routines }: AwaitedLogin) {
  const workspace = routines[0]!.workspace_id;
  return (
    <Trouble what={`${login.label} has expired.`} why={`${goWithout(routines)} and will finish once you have logged in.`} action={<LogInButton login={login} workspace={workspace} />}>
      <LoginStarted login={login} workspace={workspace} />
    </Trouble>
  );
}
