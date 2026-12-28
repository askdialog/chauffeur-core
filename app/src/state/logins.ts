// Logging in to what automations go without (docs/adr/a-run-says-what-it-did.md): the login its repo
// declares runs on this computer, and the link it prints opens in the browser.

import { create } from "zustand";
import { openExternal } from "@/lib/native";
import { errorMessage } from "@/lib/rpc";
import { type AppState, client, toast, useApp } from "./app";

/** `printed` is what the login said, the code its page asks for when it asks one. */
type Started = { busy: boolean; printed: string };

/** The logins started here, by workspace and name, wherever they were asked for. */
const useStarted = create<Record<string, Started>>(() => ({}));
const keyOf = (workspace: string, name: string) => `${workspace}:${name}`;

export const useStartedLogin = (workspace: string, name: string): Started | undefined => useStarted((s) => s[keyOf(workspace, name)]);

/** Starts a login, in place of the one under way when its page was closed. */
export async function logIn(workspace: string, name: string) {
  const key = keyOf(workspace, name);
  const forget = () => useStarted.setState(({ [key]: _, ...others }) => others, true);
  useStarted.setState({ [key]: { busy: true, printed: "" } });
  try {
    const { url, output } = await client.call("session.login", { workspace, name, remote: false });
    if (!isAwaited(useApp.getState(), workspace, name)) return forget();
    useStarted.setState({ [key]: { busy: false, printed: output } });
    // Done, it is forgotten: the next time it expires is another login.
    const unfollow = useApp.subscribe((s) => {
      if (isAwaited(s, workspace, name)) return;
      unfollow();
      forget();
    });
    if (url) await openExternal(url);
  } catch (error) {
    forget();
    toast(`Could not start the login: ${errorMessage(error)}`, "error");
  }
}

const isAwaited = ({ routines }: AppState, workspace: string, name: string): boolean =>
  Object.values(routines).some((routine) => routine.workspace_id === workspace && routine.last_run?.logins?.some((login) => login.name === name));
