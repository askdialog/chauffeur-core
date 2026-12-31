import type { MobileHostStatus } from "@chauffeur/protocol";
import { plural } from "./reviews";

export function relaySetupMissing(status: Pick<MobileHostStatus, "managed" | "relay" | "key_saved">): boolean {
  return !status.managed && (!status.relay || !status.key_saved);
}

type Phones = Pick<MobileHostStatus, "connected_devices" | "paired_devices" | "phase">;

/** Whether a phone is connected, or paired and able to be: its app is closed, say. */
export function phoneLink({ connected_devices, paired_devices, phase }: Phones): "connected" | "paired" | null {
  return connected_devices ? "connected" : paired_devices && phase === "ready" ? "paired" : null;
}

export function mobileSetupHint({ phase, connected_devices, paired_devices }: Phones): string {
  switch (phase) {
    case "ready":
      if (connected_devices) return `${plural(connected_devices, "phone")} connected`;
      return paired_devices ? `${plural(paired_devices, "phone")} paired, not connected now` : "Ready to connect your phone";
    case "disabled": return "Mobile access is off";
    case "error": return "Mobile connection unavailable";
    default: return "Starting the mobile connection…";
  }
}
