import { expect, test } from "bun:test";
import { generateIdentity, joinRelay, JsonChannel, parseInvitation, securePairing } from "@chauffeur/remote";

async function freePort(): Promise<number> {
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const { port } = reservation;
  await reservation.stop(true);
  return port!;
}

test("the page gives its code to a phone that cannot scan, until a phone has used it", async () => {
  const origin = `http://127.0.0.1:${await freePort()}`;
  const env: Record<string, string | undefined> = {
    ...process.env, CHAUFFEUR_PAIRING_PAGE_PORT: new URL(origin).port, CHAUFFEUR_LOCAL_RELAY_PORT: String(await freePort()),
  };
  delete env.RELAY_ORIGIN;
  const host = Bun.spawn([process.execPath, new URL("../src/phone-test.ts", import.meta.url).pathname], { env, stdout: "ignore", stderr: "ignore" });
  const status = (path: string, init?: RequestInit) => fetch(origin + path, init).then((answer) => answer.status, () => 0);
  try {
    for (let i = 0; i < 100 && (await status("/")) !== 200; i++) await Bun.sleep(50);
    expect(await status("/code?generation=0")).toBe(404);
    expect(await status("/new", { method: "POST", headers: { Origin: origin } })).toBe(200);
    expect(await status("/code?generation=1", { headers: { "Sec-Fetch-Site": "cross-site" } })).toBe(403);
    expect(await status("/code?generation=0")).toBe(404);

    // What the phone does with a pasted code.
    const invitation = parseInvitation(await (await fetch(`${origin}/code?generation=1`)).text());
    const raw = await joinRelay(invitation.relay, invitation.room, "phone", invitation.phoneToken);
    const { connection } = await securePairing(raw, await generateIdentity("Ed25519"), invitation, "phone");
    const channel = new JsonChannel(connection);
    const answer = new Promise((resolve) => { channel.onmessage = resolve; });
    channel.send({ type: "check" });
    expect(await answer).toEqual({ type: "verified" });
    expect(await status("/code?generation=1")).toBe(404);
    await connection.close();
  } finally {
    host.kill("SIGTERM");
    await host.exited;
  }
}, 20_000);
