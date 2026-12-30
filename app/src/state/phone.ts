// Connecting a phone (docs/adr/pairing-page-opens-from-the-app.md).

import { openMobileConnection } from "@/lib/native";
import { client } from "./app";

let opening: Promise<void> | undefined;

/**
 * Opens the pairing page, or brings it back to the front, with a key of its own: one opens it once.
 * A second press while it opens is the same one: another key would leave the first without use.
 */
export function connectPhone(): Promise<void> {
  opening ??= open().finally(() => { opening = undefined; });
  return opening;
}

async function open(): Promise<void> {
  const { key } = await client.call("mobile.pairing_key", {});
  await openMobileConnection(key);
}
