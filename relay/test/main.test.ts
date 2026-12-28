import { expect, test } from "bun:test";
import { randomToken } from "@chauffeur/remote";

const RELAY_ADMIN_TOKEN = randomToken();
const client = "chauffeur.apps.googleusercontent.com";

/** Starts the relay as it is deployed, by its environment: its port, or why it refused to start. */
async function start(env: Record<string, string>) {
  const relay = Bun.spawn([process.execPath, new URL("../src/main.ts", import.meta.url).pathname], {
    env: { PATH: process.env.PATH, RELAY_ADMIN_TOKEN, PORT: "0", ...env }, stdout: "pipe", stderr: "pipe",
  });
  const lines = relay.stdout.pipeThrough(new TextDecoderStream()).getReader();
  const { value } = await lines.read();
  if (value === undefined) return { refused: await new Response(relay.stderr).text() };
  const { event, port } = JSON.parse(value.split("\n")[0]!) as { event: string; port: number };
  expect(event).toBe("relay_started");
  const asOperator = (path: string, method = "POST") => fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { Authorization: `Bearer ${RELAY_ADMIN_TOKEN}` } });
  return { asOperator, stop: async () => { relay.kill(); await relay.exited; } };
}

test("a relay for everyone needs Google's client alone, and takes no operator credential for a Mac's", async () => {
  const relay = await start({ MOBILE_ACCESS: "everyone", MOBILE_GOOGLE_CLIENT_ID: client });
  try {
    expect((await relay.asOperator!("/v1/rooms")).status).toBe(401);
    expect(await (await relay.asOperator!("/v1/accounts", "GET")).json()).toEqual([]);
  } finally { await relay.stop!(); }
}, 15_000);

test("without it, the relay is what it was: the operator's credential opens it", async () => {
  const relay = await start({ MOBILE_GOOGLE_CLIENT_ID: client, MOBILE_GOOGLE_WORKSPACE: "acme.example" });
  try { expect((await relay.asOperator!("/v1/rooms")).status).toBe(201); } finally { await relay.stop!(); }
}, 15_000);

for (const [mistake, env, said] of [
  ["a mode that does not exist", { MOBILE_ACCESS: "all", MOBILE_GOOGLE_CLIENT_ID: client }, "Set MOBILE_ACCESS to everyone"],
  ["everyone without Google's client", { MOBILE_ACCESS: "everyone" }, "set MOBILE_GOOGLE_CLIENT_ID"],
  ["everyone and a Workspace at once", { MOBILE_ACCESS: "everyone", MOBILE_GOOGLE_CLIENT_ID: client, MOBILE_GOOGLE_WORKSPACE: "acme.example" }, "neither MOBILE_GOOGLE_WORKSPACE"],
  ["a list of blocked accounts that is not there", { MOBILE_ACCESS: "everyone", MOBILE_GOOGLE_CLIENT_ID: client, MOBILE_BLOCKED_ACCOUNTS_FILE: "/nowhere/blocked" }, "/nowhere/blocked"],
  ["a limit of zero", { RELAY_MAX_CONNECTIONS: "0" }, "Set RELAY_MAX_CONNECTIONS to a whole number above zero"],
  ["a limit that is not a number", { RELAY_VOICE_PER_DAY: "many" }, "Set RELAY_VOICE_PER_DAY to a whole number above zero"],
] as const) {
  test(`the relay does not start with ${mistake}, and says what to set`, async () => {
    expect((await start(env)).refused).toContain(said);
  }, 15_000);
}
