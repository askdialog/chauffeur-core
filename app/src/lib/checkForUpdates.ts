// The app menu's Check for Updates…: asks for the newest release now, then either says Chauffeur is
// up to date or brings the sidebar's update card back, even where the user hid that version, so that
// the one step (Update now, or When idle) is offered from the menu too. Without an answer it says why,
// never that Chauffeur is up to date. The last check alone speaks: in the place of what the one before said.

import { errorMessage } from "./rpc";
import { DISMISSED_KEY, nothingNewer } from "./update";
import { client, showSidebarCard, toast } from "@/state/app";
import { dismissToast } from "@/state/toasts";
import { useUpdate } from "@/state/update";

let checks = 0;
/** The toast of the last check that said something. */
let said = 0;

export async function checkForUpdates(): Promise<void> {
  const check = ++checks;
  const answer = await client.call("update.check", {}).catch(errorMessage);
  if (check !== checks) return;
  dismissToast(said);
  if (typeof answer === "string") said = failed(answer);
  else if (answer.available) {
    localStorage.removeItem(DISMISSED_KEY);
    useUpdate.setState({ status: answer, dismissed: null });
    showSidebarCard("update-card");
  } else said = answer.check_error ? failed(answer.check_error) : toast(nothingNewer(answer));
}

const failed = (why: string) => toast(`Could not check for updates: ${why}`, "error", { label: "Check again", run: () => void checkForUpdates() });
