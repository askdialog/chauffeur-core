import type { MobileHostStatus } from "@chauffeur/protocol";
import { plural } from "./reviews";

export function relaySetupMissing(status: Pick<MobileHostStatus, "managed" | "relay" | "key_saved">): boolean {
  return !status.managed && (!status.relay || !status.key_saved);
}

type Phones = Pick<MobileHostStatus, "connected_devices" | "paired_devices">;

/** The user's phones, null without any: one whose app is closed is paired all the same. */
export function phonesText({ connected_devices, paired_devices }: Phones): string | null {
  if (connected_devices) return `${plural(connected_devices, "phone")} connected`;
  return paired_devices ? `${plural(paired_devices, "phone")} paired, not connected now` : null;
}

export function mobileSetupHint({ phase, ...phones }: Phones & Pick<MobileHostStatus, "phase">): string {
  switch (phase) {
    case "ready": return phonesText(phones) ?? "Ready to connect your phone";
    case "disabled": return "Mobile access is off";
    case "error": return "Mobile connection unavailable";
    default: return "Starting the mobile connection…";
  }
}
