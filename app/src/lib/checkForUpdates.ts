// The app menu's Check for Updates…: asks for the newest release now, then either says Chauffeur is
// up to date or brings the sidebar's update card back, even where the user hid that version, so that
// the one step (Update now, or When idle) is offered from the menu too.

import { errorMessage } from "./rpc";
import { DISMISSED_KEY, upToDate } from "./update";
import { client, showSidebarCard, toast } from "@/state/app";
import { useUpdate } from "@/state/update";

export async function checkForUpdates(): Promise<void> {
  try {
    const status = await client.call("update.check", {});
    const message = upToDate(status);
    if (message) return void toast(message);
    localStorage.removeItem(DISMISSED_KEY);
    useUpdate.setState({ status, dismissed: null });
    showSidebarCard("update-card");
  } catch (error) {
    toast(`Could not check for updates: ${errorMessage(error)}`, "error");
  }
}
