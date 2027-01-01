import { checkRelay, explanations, RelayError } from "./relay-response";
import { closedHtml, pairingHtml, pairingScript } from "./pairing-page";
import { PageDoor } from "./page-door";
// Local host. --daemon enables durable trust owned by chauffeurd, with explicit
// Mac approval after Noise authentication. This client never writes credentials.
import { createHash } from "node:crypto";
import QRCode from "qrcode";
import {
  generateIdentity, joinRelay, peerIdFromPrivateKey, randomToken,
  securePairing, JsonChannel, relayUrl, type Invitation,
} from "@chauffeur/remote";
import { matches, startRelay } from "./server";
import { createBridge } from "./bridge";
import { TrustedHost } from "./trusted-host";
import { hostCredential } from "./host-credential";

function portFromEnvironment(key: string, fallback: number) {
  const port = Number(process.env[key] ?? fallback);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid ${key}`);
  return port;
}
const pagePort = portFromEnvironment("CHAUFFEUR_PAIRING_PAGE_PORT", 41241);
const localPort = portFromEnvironment("CHAUFFEUR_LOCAL_RELAY_PORT", 41240);
const externalRelay = process.env.RELAY_ORIGIN;
const relayOrigin = externalRelay ? relayUrl(externalRelay).origin : `ws://127.0.0.1:${localPort}`;
const adminToken = externalRelay ? process.env.RELAY_ADMIN_TOKEN : randomToken();
if (!hostCredential() && !/^[A-Za-z0-9_-]{43,128}$/.test(adminToken ?? "")) throw new Error("A valid relay credential is required");
const relay = externalRelay ? undefined : startRelay({ adminToken: adminToken!, port: localPort, diagnostic: process.argv.includes("--diagnose") ? (message) => console.info(`[relay] ${message}`) : undefined });
const credential = () => hostCredential() ?? adminToken;
const relayHttpOrigin = relayOrigin.replace(/^ws/, "http");
const origin = `http://127.0.0.1:${pagePort}`;
// The code on screen: its image, and what it says for a phone that cannot scan it.
let shown: { image: string; text: string } | undefined;
let status = "Generate a code when Chauffeur is open on your Pixel.";
let generation = 0;
let cancel = () => {};
let lastIssued = 0;
let expiresAt = 0;
/** The code while it is good, whatever becomes of the connection that waits for its phone. */
const goodCode = () => (Date.now() < expiresAt ? shown : undefined);
const daemonMode = process.argv.includes("--daemon");
const trusted = daemonMode ? new TrustedHost({ relay: relayOrigin, credential }) : undefined;
trusted?.start();
let bridge: ReturnType<typeof createBridge> | undefined;
let peer = "";
let authorized = false;
let paired = false;
let pairingError: RelayError | undefined;

async function invite() {
  if (Date.now() - lastIssued < 2000) throw new Error("Please wait before generating another code");
  lastIssued = Date.now();
  pairingError = undefined;
  cancel();
  bridge = undefined; peer = ""; authorized = false; paired = false;
  const current = ++generation;
  const controller = new AbortController();
  let close = () => {};
  let endReason = "transport_closed";
  cancel = () => { controller.abort(); close(); };
  shown = undefined;
  status = "Preparing your code…";
  const identity = trusted ? await trusted.hostIdentity() : await generateIdentity("Ed25519");
  const token = credential();
  if (!token) throw new Error("Mobile access is unavailable. Check your Google sign-in.");
  const response = await fetch(`${relayHttpOrigin}/v1/rooms`, {
    method: "POST", headers: { Authorization: `Bearer ${token}` },
    redirect: "error", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
  }).catch(() => { throw new RelayError("sign_in_unchecked"); });
  await checkRelay(response);
  const room = await response.json() as { room: string; hostToken: string; phoneToken: string; expiresAt: number };
  const invitation: Invitation = {
    version: 1, relay: relayOrigin, room: room.room,
    phoneToken: room.phoneToken, hostPeerId: peerIdFromPrivateKey(identity).toString(),
    pairingKey: randomToken(), expiresAt: room.expiresAt,
  };
  const text = JSON.stringify(invitation);
  const image = await QRCode.toString(text, {
    type: "svg", width: 480, margin: 4, errorCorrectionLevel: "M",
  });
  // Another code was asked for meanwhile: the page shows that one.
  if (current !== generation) return;
  expiresAt = room.expiresAt;
  shown = { image, text };
  status = "Scan this code in Chauffeur on your Pixel. It expires in five minutes.";
  void (async () => {
    const timer = setTimeout(() => controller.abort(), 5 * 60_000);
    try {
      const raw = await joinRelay(invitation.relay, room.room, "host", room.hostToken, undefined, controller.signal);
      close = () => { void raw.close(); };
      const secure = await securePairing(raw, identity, invitation, "host", controller.signal);
      close = () => { void secure.connection.close(); };
      if (current !== generation) { close(); return; }
      secure.connection.addEventListener("close", () => {
        if (current === generation) { shown = undefined; peer = ""; authorized = false; bridge = undefined; status = paired ? "Phone paired. It reconnects automatically; revoke its access below." : `Session ended (${endReason}). Generate a new code to try again.`; }
      }, { once: true });
      if (daemonMode) {
        const channel = new JsonChannel(secure.connection, "host");
        bridge = createBridge(channel, undefined, (reason) => {
          endReason = reason;
          console.info(`[remote] Session closed: ${reason}`);
        });
        peer = secure.remotePeer.toString();
        shown = undefined;
        status = "Phone authenticated. Compare its identity below with your phone, then approve access.";
        return;
      }
      const channel = new JsonChannel(secure.connection);
      channel.onmessage = (value) => {
        if ((value as { type?: string })?.type !== "check") {
          secure.connection.abort(new Error("Unexpected check"));
          return;
        }
        channel.send({ type: "verified" });
        shown = undefined;
        status = "Encrypted connection verified with your Pixel.";
        console.info("Encrypted phone connection verified.");
      };
    } catch {
      close();
      if (current === generation) { shown = undefined; peer = ""; authorized = false; bridge = undefined; status = "Connection ended or code expired. Generate a fresh code."; }
    } finally {
      clearTimeout(timer);
    }
  })();
}

const script = pairingScript(explanations);
const scriptHash = createHash("sha256").update(script).digest("base64");
const door = new PageDoor();
/** What the daemon that runs this host shows it; none for a host started by hand. */
const control = process.env.CHAUFFEUR_HOST_CONTROL_TOKEN;
/** Nobody asks a host started by hand for a key: it prints one, that lasts until it is used. */
const printAddress = () => console.info(`Open the pairing page, once: ${origin}/?key=${door.newKey(Infinity)}`);

const page = Bun.serve({
  hostname: "127.0.0.1", port: pagePort,
  async fetch(request) {
    const url = new URL(request.url);
    const headers = {
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Content-Security-Policy": `default-src 'self'; img-src data:; style-src 'unsafe-inline'; script-src 'sha256-${scriptHash}'; frame-ancestors 'none'`,
    };
    const forbidden = () => new Response("Forbidden", { status: 403, headers });
    if (url.origin !== origin || request.headers.get("sec-fetch-site") === "cross-site") return forbidden();
    if (["/health", "/key", "/sleep", "/wake"].includes(url.pathname)) {
      if (!control || !matches(request.headers.get("x-chauffeur-host") ?? "", control)) return forbidden();
      if (request.method === "POST" && (url.pathname === "/sleep" || url.pathname === "/wake")) {
        await trusted?.powerChange(url.pathname === "/sleep");
        return new Response(null, { status: 204, headers });
      }
      if (url.pathname === "/key" && request.method === "POST") return Response.json({ key: door.newKey() }, { headers });
      if (url.pathname === "/health" && request.method === "GET") return Response.json(trusted?.health() ?? { daemonAvailable: false, connectedDevices: 0 }, { headers });
      return new Response("Not found", { status: 404, headers });
    }
    if (url.pathname === "/" && request.method === "GET") {
      const opened = door.open(url.searchParams.get("key"));
      const html = { ...headers, "Content-Type": "text/html; charset=utf-8" };
      if (!opened) return new Response(closedHtml, { status: 403, headers: html });
      if (!control) printAddress();
      return new Response(pairingHtml(daemonMode, opened, script), { headers: html });
    }
    if (!door.admits(request.headers.get("x-chauffeur-page"))) return new Response("Open this page from Chauffeur", { status: 401, headers });
    if (request.method === "POST" && request.headers.get("origin") !== origin) return forbidden();
    if ((url.pathname === "/approve" || url.pathname === "/revoke") && request.method === "POST") {
      if (url.searchParams.get("generation") !== String(generation) || !peer || url.searchParams.get("peer") !== peer) return forbidden();
      if (url.pathname === "/revoke") { bridge?.close(); cancel(); return new Response("ok", { headers }); }
      if (!bridge || authorized) return new Response("No pending phone", { status: 409, headers });
      const approvingSession = bridge; const approvingGeneration = generation;
      const approvingPeer = peer;
      try {
        const resume = trusted ? await trusted.approve(approvingPeer, "Phone") : undefined;
        if (bridge !== approvingSession || generation !== approvingGeneration) return new Response("Session changed", { status: 409, headers });
        await approvingSession.approve(resume ? { resume } : {});
        pairingError = undefined;
        authorized = true; paired = Boolean(resume); status = "Phone approved. It can now reconnect automatically.";
        return new Response("ok", { headers });
      } catch (error) {
        if (generation === approvingGeneration) {
          pairingError = error instanceof RelayError ? error : undefined;
          status = "Could not connect to the Chauffeur daemon. Generate a fresh code.";
        }
        return new Response("Approval failed", { status: 503, headers });
      }
    }
    if (url.pathname === "/forget" && request.method === "POST" && trusted) {
      const id = url.searchParams.get("device") ?? "";
      if (!trusted.publicDevices().some((device) => device.id === id)) return new Response("Unknown device", { status: 404, headers });
      try { await trusted.revoke(id); return new Response("ok", { headers }); }
      catch { return new Response("Daemon unavailable", { status: 503, headers }); }
    }
    if (url.pathname === "/new" && request.method === "POST") {
      const before = generation;
      try { await invite(); return new Response("ok", { headers }); }
      catch (error) {
        // Nor does its failure say anything of a code asked for since.
        if (generation <= before + 1) {
          if (error instanceof RelayError) pairingError = error;
          status = "Could not create code. Try again.";
        }
        return new Response("Could not create code", { status: 503, headers });
      }
    }
    if (request.method !== "GET") return new Response("Not found", { status: 404, headers });
    if (url.pathname === "/status") return Response.json({ refused: pairingError?.refused, retryAt: pairingError?.retryAt, status: trusted?.availabilityError() ?? status, hasCode: Boolean(goodCode()), generation, expiresAt, peer, awaitingApproval: Boolean(bridge && !authorized), authorized, devices: trusted?.publicDevices() ?? [] }, { headers });
    const code = url.searchParams.get("generation") === String(generation) ? goodCode() : undefined;
    if (url.pathname === "/code" && code) return new Response(code.text, { headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" } });
    if (url.pathname === "/qr" && code) return new Response(code.image, { headers: { ...headers, "Content-Type": "image/svg+xml" } });
    return new Response("Not found", { status: 404, headers });
  },
});

// The port is this host's: its daemon shows it `control` from now on (`LISTENING` in `mobile.rs`).
if (control) console.info("listening");
else printAddress();
console.info(externalRelay ? "External TLS relay configured. The pairing page stays on Mac loopback." : "Use wireless ADB to reverse tcp:41240 and the Metro port; no LAN plaintext listener is opened.");
function stop() { cancel(); trusted?.stop(); page.stop(true); relay?.stop(); }
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
