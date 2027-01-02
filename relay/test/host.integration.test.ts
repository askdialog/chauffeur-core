import { expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { generateIdentity, peerIdFromPrivateKey, SessionManager, type ConnectionState, type ResumeConfig } from "@chauffeur/remote";
import { startRelay } from "../src/server";
import { connectDaemon } from "../src/daemon";
import type { MobileHostStatus, MobilePairingKey } from "@chauffeur/protocol";

const binary = process.env.CHAUFFEUR_TEST_DAEMON;
const host = process.env.CHAUFFEUR_TEST_MOBILE_HOST;
const integration = binary && host ? test : test.skip;
/** A call of the app's: the daemon's TCP port, with its token. */
async function asApp(home: string, method: string): Promise<unknown> {
  const { port } = JSON.parse(await readFile(join(home, "daemon.json"), "utf8")) as { port: number };
  const token = (await readFile(join(home, "token"), "utf8")).trim();
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
  try {
    return await new Promise((resolve, reject) => {
      socket.onerror = () => reject(new Error("The daemon refused the app's connection"));
      socket.onopen = () => socket.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} }));
      socket.onmessage = ({ data }) => {
        const { result, error } = JSON.parse(String(data)) as { result?: unknown; error?: { message: string } };
        if (error) reject(new Error(error.message)); else resolve(result);
      };
    });
  } finally { socket.close(); }
}
integration("bundled host starts, restarts with daemon, disables, and never exposes its credential", async () => {
  const root = await mkdtemp(join(tmpdir(), "chauffeur-host-"));
  const state = join(root, "home"); await mkdir(state);
  await writeFile(join(state, "settings.toml"), "linear_enabled = false\n");
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = reservation.port!; await reservation.stop(true);
  const key = "a".repeat(64);
  const relay = startRelay({ adminToken: key, port: 0 });
  const env: Record<string,string|undefined> = { ...process.env, CHAUFFEUR_HOME: state, CHAUFFEUR_WORKSPACES_DIR: join(root,"workspaces"), CHAUFFEUR_REPOS_DIR: join(root,"repos"), CHAUFFEUR_PORT_OVERRIDE: "0", CHAUFFEUR_MOBILE_HOST: host!, CHAUFFEUR_PAIRING_PAGE_PORT: String(port) };
  delete env.CHAUFFEUR_WORKSPACE_ID;
  let processHandle: ReturnType<typeof Bun.spawn> | undefined;
  let client: Awaited<ReturnType<typeof connectDaemon>> | undefined;
  async function start() {
    processHandle = Bun.spawn([binary!], { env, stdout: "ignore", stderr: "ignore" });
    for (let i=0;i<200;i++) { try { client = await connectDaemon(join(state,"chauffeurd.sock")); return; } catch { await Bun.sleep(50); } }
    throw new Error("Isolated daemon did not start");
  }
  async function waitForPortRelease() {
    for (let i = 0; i < 50; i++) {
      try { await fetch(`http://127.0.0.1:${port}/`); } catch { return; }
      await Bun.sleep(100);
    }
    throw new Error("The mobile host kept its pairing port");
  }
  async function waitFor(phase: string) {
    for (let i=0;i<100;i++) { const value = await client!.call("mobile.status", {}) as MobileHostStatus; if (value.phase===phase) return value; await Bun.sleep(100); }
    throw new Error(`Mobile host did not become ${phase}`);
  }
  try {
    await start();
    expect((await client!.call("mobile.status", {}) as MobileHostStatus).enabled).toBe(false);
    // The daemon shows nothing to a program that holds the page's port before its host.
    const asked: string[] = [];
    const other = Bun.serve({ hostname: "127.0.0.1", port, fetch: ({ url }) => { asked.push(url); return Response.json({ daemonAvailable: true }); } });
    await client!.call("mobile.configure", { enabled: true, relay: `ws://127.0.0.1:${relay.server.port}`, operator_token: key });
    await waitFor("error"); await other.stop(true);
    expect(asked).toEqual([]);
    const ready = await waitFor("ready"); expect(ready.key_saved).toBe(true); expect(JSON.stringify(ready)).not.toContain(key);
    expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(403);
    // The page opens for the app, once, and for no other program of this machine.
    const origin = `http://127.0.0.1:${port}`;
    expect((await fetch(`${origin}/`)).status).toBe(403);
    await expect(client!.call("mobile.pairing_key", {})).rejects.toThrow("Phones are connected from the Chauffeur app only");
    const openPage = async () => {
      const { key: opens } = await asApp(state, "mobile.pairing_key") as MobilePairingKey;
      const html = await (await fetch(`${origin}/?key=${opens}`)).text();
      expect((await fetch(`${origin}/?key=${opens}`)).status).toBe(403);
      return { "x-chauffeur-page": /<meta name="chauffeur-page" content="([\w-]{43})">/.exec(html)![1]!, Origin: origin };
    };
    const page = await openPage();
    expect((await fetch(`${origin}/new`, { method: "POST", headers: { Origin: origin } })).status).toBe(401);
    expect((await fetch(`${origin}/new`, { method: "POST", headers: page })).status).toBe(200);
    const identity = await generateIdentity("Ed25519");
    let saved: ResumeConfig | null = null;
    const phone = new SessionManager({ identity: async () => identity, load: async () => saved, save: async (value) => { saved = value; },
      onState: (value) => { phoneState = value; }, onClient: () => {}, retryDelay: () => 25 });
    let phoneState: ConnectionState | undefined;
    phone.pair(await (await fetch(`${origin}/code?generation=1`, { headers: page })).text());
    for (let i=0;i<100 && phoneState?.status !== "approval";i++) await Bun.sleep(50);
    const peer = peerIdFromPrivateKey(identity).toString();
    expect(await (await fetch(`${origin}/status`, { headers: page })).json()).toMatchObject({ awaitingApproval: true, peer });
    expect((await fetch(`${origin}/approve?generation=1&peer=${peer}`, { method: "POST", headers: { Origin: origin } })).status).toBe(401);
    expect((await client!.call("remote.devices", {}) as {devices: unknown[]}).devices).toHaveLength(0);
    expect((await fetch(`${origin}/approve?generation=1&peer=${peer}`, { method: "POST", headers: page })).status).toBe(200);
    expect(await client!.call("remote.devices", {})).toMatchObject({ devices: [{ peer_id: peer }] });
    phone.shutdown();
    const children = Bun.spawnSync(["pgrep", "-P", String(processHandle!.pid)]).stdout.toString().trim().split(/\s+/).filter(Boolean);
    expect(children).toHaveLength(1);
    process.kill(Number(children[0]), "SIGKILL");
    await Bun.sleep(1200);
    await waitFor("ready");
    // The host that took its place knows nothing of the page opened before.
    expect((await fetch(`${origin}/status`, { headers: page })).status).toBe(401);
    expect((await fetch(`${origin}/status`, { headers: await openPage() })).status).toBe(200);
    client!.close(); processHandle!.kill("SIGTERM"); await processHandle!.exited;
    await start(); await waitFor("ready");
    client!.close(); processHandle!.kill("SIGKILL"); await processHandle!.exited;
    await waitForPortRelease();
    await start(); await waitFor("ready");
    expect((await fetch(`${origin}/status`, { headers: await openPage() })).status).toBe(200);
    await client!.call("mobile.configure", { enabled: false, relay: `ws://127.0.0.1:${relay.server.port}` }); await waitFor("disabled");
    await waitForPortRelease();
    const grants = await client!.call("remote.devices", {}) as {devices: unknown[]};
    expect(grants.devices).toHaveLength(1);
  } finally {
    client?.close(); processHandle?.kill("SIGTERM"); if (processHandle) await processHandle.exited;
    await relay.stop(); await rm(root, { recursive:true,force:true });
  }
}, 45_000);
