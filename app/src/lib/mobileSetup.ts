import type { MobileHostStatus } from "@chauffeur/protocol";
import { plural } from "./reviews";

export function relaySetupMissing(status: Pick<MobileHostStatus, "managed" | "relay" | "key_saved">): boolean {
  return !status.managed && (!status.relay || !status.key_saved);
}

export function mobileSetupHint({ phase, connected_devices }: Pick<MobileHostStatus, "phase" | "connected_devices">): string {
  switch (phase) {
    case "ready": return connected_devices ? `${plural(connected_devices, "phone")} connected` : "Ready to connect your phone";
    case "disabled": return "Mobile access is off";
    case "error": return "Mobile connection unavailable";
    default: return "Starting the mobile connection…";
  }
}
