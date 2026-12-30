// Connecting a phone (docs/adr/pairing-page-opens-from-the-app.md).

import { openMobileConnection } from "@/lib/native";
import { client } from "./app";

/** Opens the pairing page, or brings it back to the front, with a key of its own: one opens it once. */
export async function connectPhone(): Promise<void> {
  const { key } = await client.call("mobile.pairing_key", {});
  await openMobileConnection(key);
}
