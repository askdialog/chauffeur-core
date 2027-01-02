import { afterEach, expect, test } from "bun:test";
import { generateIdentity, joinRelay, JsonChannel, parseInvitation, securePairing } from "@chauffeur/remote";
import { PageDoor } from "../src/page-door";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const stop of cleanup.splice(0).reverse()) await stop(); });

async function freePort(): Promise<number> {
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const { port } = reservation;
  await reservation.stop(true);
  return port!;
}

/** What the daemon gives the host it runs, and shows it to ask for a key. */
const CONTROL = "c".repeat(64);
const asDaemon = { method: "POST", headers: { "x-chauffeur-host": CONTROL } };

/** The page's host: run by the daemon, or by its command (`byHand`). */
async function startHost({ port, byHand = false }: { port?: number; byHand?: boolean } = {}) {
  const origin = `http://127.0.0.1:${port ?? (await freePort())}`;
  const env: Record<string, string | undefined> = {
    ...process.env, CHAUFFEUR_PAIRING_PAGE_PORT: new URL(origin).port, CHAUFFEUR_LOCAL_RELAY_PORT: String(await freePort()),
    CHAUFFEUR_HOST_CONTROL_TOKEN: CONTROL,
  };
  delete env.RELAY_ORIGIN;
  if (byHand) delete env.CHAUFFEUR_HOST_CONTROL_TOKEN;
  const host = Bun.spawn([process.execPath, new URL("../src/phone-test.ts", import.meta.url).pathname], { env, stdout: "pipe", stderr: "ignore" });
  const stop = async () => { host.kill("SIGTERM"); await host.exited; };
  cleanup.push(stop);
  let output = "";
  void (async () => { for await (const chunk of host.stdout) output += new TextDecoder().decode(chunk); })();
  const ask = (path: string, init?: RequestInit) => fetch(origin + path, init);
  for (let i = 0; i < 100; i++) { try { await ask("/"); break; } catch { await Bun.sleep(50); } }
  return {
    origin, ask, stop, printed: () => output,
    key: async () => ((await (await ask("/key", asDaemon)).json()) as { key: string }).key,
    /** What the page opened with `key` shows with its requests; nothing when it does not open. */
    open: async (key: string) => /<meta name="chauffeur-page" content="([\w-]{43})">/.exec(await (await ask(`/?key=${key}`)).text())?.[1],
  };
}

test("the page opens once with the key the daemon asked for", async () => {
  const { origin, ask, key, open } = await startHost();
  // Only the daemon gets one.
  for (const headers of [{}, { Origin: origin }, { "x-chauffeur-host": "d".repeat(64) }] as Record<string, string>[]) {
    expect((await ask("/key", { method: "POST", headers })).status).toBe(403);
  }
  const first = await key();
  expect(first).toMatch(/^[\w-]{43}$/);
  const page = await open(first);
  expect(page).toBeDefined();
  expect(page).not.toBe(first);
  expect(await open(first)).toBeUndefined();
  // A wrong one opens nothing, and takes nothing from the good one; a newer one takes its place.
  const replaced = await key();
  const last = await key();
  for (const wrong of ["", "x".repeat(43), first, replaced]) expect(await open(wrong)).toBeUndefined();
  expect(await open(last)).toBeDefined();
}, 20_000);

test("a request without what the page was given is refused, whatever its Origin, and changes nothing", async () => {
  const { origin, ask, key, open } = await startHost();
  const used = await key();
  const page = (await open(used))!;
  const asPage = { "x-chauffeur-page": page };
  const status = async () => (await (await ask("/status", { headers: asPage })).json()) as { generation: number; hasCode: boolean };
  expect((await ask("/new", { method: "POST", headers: { ...asPage, Origin: origin } })).status).toBe(200);
  expect(await status()).toMatchObject({ generation: 1, hasCode: true });
  // Past the two seconds between two codes: a refusal is not that one.
  await Bun.sleep(2100);
  const routes = [
    ["GET", "/status"], ["GET", "/code?generation=1"], ["GET", "/qr?generation=1"], ["GET", "/app.js"], ["GET", "/anything"],
    ["POST", "/new"], ["POST", "/approve?generation=1&peer=p"], ["POST", "/revoke?generation=1&peer=p"], ["POST", "/forget?device=d"],
  ] as const;
  const strangers: Record<string, string>[] = [
    {}, { Origin: origin, "Sec-Fetch-Site": "same-origin" }, { Origin: origin, "x-chauffeur-page": "x".repeat(43) },
    { Origin: origin, "x-chauffeur-page": used }, { Origin: origin, "x-chauffeur-host": CONTROL }, { Origin: origin, Cookie: `x-chauffeur-page=${page}` },
  ];
  for (const [method, path] of routes) {
    for (const headers of strangers) {
      const answer = await ask(path, { method, headers });
      expect([method, path, headers, answer.status, answer.headers.get("set-cookie")]).toEqual([method, path, headers, 401, null]);
    }
  }
  expect(await status()).toMatchObject({ generation: 1, hasCode: true });
  // What it was given is not enough from another site either.
  expect((await ask("/new", { method: "POST", headers: { ...asPage, Origin: "https://elsewhere.example" } })).status).toBe(403);
  expect((await ask("/code?generation=1", { headers: { ...asPage, "Sec-Fetch-Site": "cross-site" } })).status).toBe(403);
  // A page opened since takes its place.
  expect(await open(await key())).toBeDefined();
  expect((await ask("/status", { headers: asPage })).status).toBe(401);
}, 20_000);

test("a page opened before the host started again is no longer its page", async () => {
  const before = await startHost();
  const page = (await before.open(await before.key()))!;
  await before.stop();
  const after = await startHost({ port: Number(new URL(before.origin).port) });
  expect((await after.ask("/status", { headers: { "x-chauffeur-page": page } })).status).toBe(401);
}, 20_000);

test("opened without a key, the page says in English and French to open it from Chauffeur, and nothing else", async () => {
  const { ask } = await startHost();
  for (const path of ["/", `/?key=${"x".repeat(43)}`]) {
    const answer = await ask(path);
    expect(answer.status).toBe(403);
    expect(answer.headers.get("content-type")).toContain("text/html");
    const html = await answer.text();
    expect(html).toContain("Open this page from Chauffeur");
    expect(html).toContain("Ouvrez cette page depuis Chauffeur");
    expect(html).not.toMatch(/<script|<meta name="chauffeur-page"|<button/);
  }
}, 20_000);

test("the page runs its own script and no other, and shows images from memory only", async () => {
  const { ask, key } = await startHost();
  const answer = await ask(`/?key=${await key()}`);
  const script = /<script>([\s\S]*)<\/script>/.exec(await answer.text())![1]!;
  expect(answer.headers.get("content-security-policy")!.split("; ")).toEqual([
    "default-src 'self'", "img-src data:", "style-src 'unsafe-inline'",
    `script-src 'sha256-${new Bun.CryptoHasher("sha256").update(script).digest("base64")}'`, "frame-ancestors 'none'",
  ]);
}, 20_000);

test("a host started by hand says where to open its page, and again once it was opened", async () => {
  const { origin, ask, open, printed } = await startHost({ byHand: true });
  const keys = async (count: number) => {
    const found = () => [...printed().matchAll(/\/\?key=([\w-]{43})/g)].map((match) => match[1]!);
    for (let i = 0; i < 100 && found().length < count; i++) await Bun.sleep(20);
    return found();
  };
  const [first] = await keys(1);
  expect(printed()).toContain(`${origin}/?key=${first}`);
  // Nobody asks it for one: it was given nothing to know the daemon by.
  for (const headers of [{}, { "x-chauffeur-host": "" }, { "x-chauffeur-host": "undefined" }] as Record<string, string>[]) {
    expect((await ask("/key", { method: "POST", headers })).status).toBe(403);
  }
  expect(await open(first!)).toBeDefined();
  const [, second] = await keys(2);
  expect(await open(first!)).toBeUndefined();
  expect(await open(second!)).toBeDefined();
}, 20_000);

test("the page gives its code to a phone that cannot scan, until a phone has used it", async () => {
  const { origin, ask, key, open } = await startHost();
  const headers = { "x-chauffeur-page": (await open(await key()))!, Origin: origin };
  const status = (path: string, init?: RequestInit) => ask(path, { headers, ...init }).then((answer) => answer.status);
  expect(await status("/code?generation=0")).toBe(404);
  expect(await status("/new", { method: "POST" })).toBe(200);
  expect(await status("/code?generation=0")).toBe(404);
  expect(await status("/qr?generation=0")).toBe(404);
  expect((await ask("/qr?generation=1", { headers })).headers.get("content-type")).toBe("image/svg+xml");

  // What the phone does with a pasted code.
  const invitation = parseInvitation(await (await ask("/code?generation=1", { headers })).text());
  const raw = await joinRelay(invitation.relay, invitation.room, "phone", invitation.phoneToken);
  const { connection } = await securePairing(raw, await generateIdentity("Ed25519"), invitation, "phone");
  const channel = new JsonChannel(connection);
  const answer = new Promise((resolve) => { channel.onmessage = resolve; });
  channel.send({ type: "check" });
  expect(await answer).toEqual({ type: "verified" });
  expect(await status("/code?generation=1")).toBe(404);
  expect(await status("/qr?generation=1")).toBe(404);
  await connection.close();
}, 20_000);

test("a key opens the page for a minute, and only once", () => {
  let now = 1_000_000;
  const door = new PageDoor(() => now);
  expect(door.open(null)).toBeUndefined();
  const late = door.newKey();
  now += 60_000;
  expect(door.open(late)).toBeUndefined();
  const key = door.newKey();
  now += 59_999;
  const page = door.open(key);
  expect(door.admits(page!)).toBe(true);
  expect(door.open(key)).toBeUndefined();
  expect(door.admits(page!)).toBe(true);
  expect(door.admits(key)).toBe(false);
  expect(door.admits(null)).toBe(false);
  expect(new PageDoor().admits("")).toBe(false);
});

test("sleep and wake come only from the daemon supervising this host", async () => {
  const { ask } = await startHost();
  for (const route of ["/sleep", "/wake"]) {
    expect((await ask(route, { method: "POST" })).status).toBe(403);
    expect((await ask(route, { headers: asDaemon.headers })).status).toBe(404);
    expect((await ask(route, asDaemon)).status).toBe(204);
  }
});

test("both languages ask for approval on this computer", async () => {
  const { pairingHtml, pairingScript } = await import("../src/pairing-page");
  const page = pairingHtml(true, "key", pairingScript({}));
  expect(page).toContain("Approve on this computer");
  expect(page).toContain("Autoriser sur cet ordinateur");
  expect(page).toContain("Connect a computer");
  expect(page).toContain("Connecter un ordinateur");
  expect(page).not.toMatch(/\bMac\b/);
});
