// What the user does with the tools connected once for every agent (`useApp`'s `agentTools`). Nothing
// is read back from a call: the daemon tells each change, a sign-in that ends in the browser included.

import type { ConnectionLevel, ConnectionLogin, Tool } from "@chauffeur/protocol";
import { openExternal } from "@/lib/native";
import { errorMessage } from "@/lib/rpc";
import { client, toast } from "./app";

/** The last sign-in started for each tool: one the user gave up, or started again, has nothing more to say. */
const signIns = new Map<string, symbol>();

/** Starts a sign-in when the daemon asks for one, in the user's browser; what follows comes as `connections`. */
async function signIn({ id, name }: Tool, failed: string, start: () => Promise<ConnectionLogin>): Promise<void> {
  const mine = Symbol(id);
  signIns.set(id, mine);
  const last = () => signIns.get(id) === mine;
  try {
    const { url } = await start();
    if (!url || !last()) return;
    await openExternal(url).catch((error: unknown) => {
      void client.call("connections.cancel", { id }).catch(() => {});
      throw new Error(`your browser did not open ${name}'s page (${errorMessage(error)})`);
    });
  } catch (error) {
    if (last()) toast(`${failed}: ${errorMessage(error)}`, "error");
  }
}

export const connectTool = (tool: Tool): Promise<void> =>
  signIn(tool, `Could not connect ${tool.name}`, () => client.call("connections.connect", { id: tool.id, level: tool.level }));

/** To do more in it than they could, the tool may ask the user to sign in again. */
export const setToolLevel = (tool: Tool, level: ConnectionLevel): Promise<void> =>
  signIn(tool, `Could not change what agents can do in ${tool.name}`, () => client.call("connections.set_level", { id: tool.id, level }));

export async function cancelTool({ id, name }: Tool): Promise<void> {
  signIns.delete(id);
  try {
    await client.call("connections.cancel", { id });
  } catch (error) {
    toast(`Could not stop waiting for ${name}: ${errorMessage(error)}`, "error");
  }
}

export async function disconnectTool({ id, name }: Tool): Promise<void> {
  signIns.delete(id);
  try {
    await client.call("connections.disconnect", { id });
  } catch (error) {
    toast(`Could not disconnect ${name}: ${errorMessage(error)}`, "error");
  }
}
