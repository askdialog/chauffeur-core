// A crowd on a relay open to everyone, to choose its machine: hundreds of accounts whose Macs and
// phones talk, then one more that takes all it can. Says what the relay's memory comes to, and what
// the others felt of it. Nothing real: the accounts are ours (google.ts), the messages random.
//
//   bun test/load.ts [accounts] [seconds]              the relay and its crowd, on this machine
//   bun test/load.ts relay <keys> [port]               the relay alone, whose accounts `keys` signs
//   bun test/load.ts crowd <keys> <origin> [accounts] [seconds]
import { createLocalJWKSet, exportJWK, generateKeyPair, importJWK, SignJWT, type JWK } from "jose";
import { randomToken } from "@chauffeur/remote";
import { EVERYONE } from "../src/accounts";
import { everyone } from "../src/mobile-access";
import { startRelay } from "../src/server";
import { audience, person } from "./google";

type Keys = { public: JWK; private: JWK };
type Device = { deviceId: string; hostToken: string; phoneToken: string };
type End = WebSocket & { heard?: (bytes: ArrayBuffer) => void };
const MB = 1024 * 1024;

async function relay(path: string, port: number) {
  const pair = await generateKeyPair("RS256", { extractable: true });
  const keys: Keys = { public: { ...await exportJWK(pair.publicKey), kid: "google" }, private: await exportJWK(pair.privateKey) };
  await Bun.write(path, JSON.stringify(keys));
  const relay = startRelay({
    adminToken: randomToken(), port, hostname: port ? "0.0.0.0" : "127.0.0.1", requireGoogle: true,
    mobileAccess: everyone(audience, createLocalJWKSet({ keys: [keys.public] })), accounts: EVERYONE,
    maxRooms: 4000, maxConnections: 4000, pushesPerMinute: 600, push: async () => "ok",
  });
  console.log(JSON.stringify({ port: relay.server.port }));
  setInterval(() => console.log(JSON.stringify({ rss: process.memoryUsage().rss, cpu: process.cpuUsage(), ...relay.usage() })), 1000);
}

async function crowd(path: string, origin: string, people: number, seconds: number, memory: () => string) {
  const { private: key } = await Bun.file(path).json() as Keys;
  const signer = await importJWK(key, "RS256");
  const http = origin.replace(/^ws/, "http");
  const signIn = (name: string) => new SignJWT(person(name)).setProtectedHeader({ alg: "RS256", kid: "google" })
    .setIssuer("https://accounts.google.com").setAudience(audience).setExpirationTime("1h").sign(signer);
  const post = (path: string, token: string, body?: object) => fetch(`${http}${path}`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) });
  const newDevice = (): Device => ({ deviceId: randomToken(16), hostToken: randomToken(), phoneToken: randomToken() });
  const connect = (device: Device, role?: "host" | "phone") => {
    const socket: End = new WebSocket(`${origin}/v1/devices/${device.deviceId}`);
    socket.binaryType = "arraybuffer";
    const opened = new Promise<boolean>((resolve) => {
      socket.onopen = () => { if (role) socket.send(JSON.stringify({ role, token: role === "host" ? device.hostToken : device.phoneToken })); resolve(true); };
      socket.onerror = () => resolve(false);
    });
    const ready = new Promise<void>((resolve) => {
      socket.onmessage = ({ data }) => { if (typeof data === "string") { if (data.includes("ready")) resolve(); } else socket.heard?.(data); };
    });
    return { socket, opened, ready };
  };
  /** `all`, so many at a time. */
  const inTurn = async <T>(all: T[], width: number, work: (one: T, i: number) => Promise<void>) => {
    let next = 0;
    await Promise.all(Array.from({ length: width }, async () => { while (next < all.length) { const i = next++; await work(all[i]!, i); } }));
  };

  // The one that will take all it can comes first: a relay that is full would not have it.
  const greedy = await signIn("greedy");
  const own = newDevice();
  await post("/v1/devices", greedy, own);
  const [flood, reader] = [connect(own, "host"), connect(own, "phone")];
  await Promise.all([flood.ready, reader.ready]);
  const wait = setInterval(() => { for (const { socket } of [flood, reader]) socket.send('{"type":"ping"}'); }, 2000);

  // Each has a Mac and one phone or two; two phones in three are open.
  const began = performance.now();
  const talking: { mac: End; phone: End }[] = [];
  let refused = 0;
  let cut = 0;
  await inTurn(Array.from({ length: people }, (_, i) => `person-${i}`), 24, async (name, i) => {
    const token = await signIn(name);
    for (let j = 0; j <= i % 2; j++) {
      const device = newDevice();
      if (!(await post("/v1/devices", token, device)).ok) { refused++; continue; }
      const mac = connect(device, "host");
      if (!await mac.opened) { refused++; continue; }
      if ((i + j) % 3 === 0) continue;
      const phone = connect(device, "phone");
      if (!await phone.opened) { refused++; continue; }
      await phone.ready;
      for (const end of [mac.socket, phone.socket]) end.onclose = () => { cut++; };
      // The Mac answers a call of a few bytes at once, and one that asks for a page with 200 KB.
      mac.socket.heard = (bytes) => { if (bytes.byteLength > 64) for (let k = 0; k < 13; k++) mac.socket.send(new Uint8Array(16 * 1024)); else mac.socket.send(bytes); };
      talking.push({ mac: mac.socket, phone: phone.socket });
    }
  });
  console.log(`${people} accounts, ${talking.length} phones open, in ${((performance.now() - began) / 1000).toFixed(1)} s; ${refused} refused; ${memory()}`);

  const timers: ReturnType<typeof setInterval>[] = [];
  // What every end does while it is open, then an answer that streams for one in ten.
  for (const { mac, phone } of talking) for (const end of [mac, phone]) timers.push(setInterval(() => end.send('{"type":"ping"}'), 2000));
  for (const { mac } of talking.filter((_, i) => i % 10 === 0)) timers.push(setInterval(() => mac.send(crypto.getRandomValues(new Uint8Array(400))), 50));

  /** Calls from every phone in turn for a while: how long an answer takes. */
  const measure = async (label: string, forSeconds: number) => {
    const times: number[] = [];
    const until = performance.now() + forSeconds * 1000;
    await Promise.all(talking.map(async ({ phone }, i) => {
      await Bun.sleep(i * 1000 / talking.length);
      while (performance.now() < until && phone.readyState === WebSocket.OPEN) {
        const sent = performance.now();
        const page = Math.random() < 0.1;
        let left = page ? 13 : 1;
        await Promise.race([Bun.sleep(5000), new Promise<void>((resolve) => {
          phone.heard = (bytes) => { if (bytes.byteLength !== 400 && !--left) resolve(); };
          phone.send(new Uint8Array(page ? 65 : 32));
        })]);
        times.push(performance.now() - sent);
        await Bun.sleep(1000);
      }
    }));
    times.sort((a, b) => a - b);
    const at = (share: number) => `${times[Math.min(times.length - 1, Math.floor(times.length * share))]!.toFixed(0)} ms`;
    console.log(`${label}: ${times.length} calls, half under ${at(0.5)}, 95% under ${at(0.95)}, 99% under ${at(0.99)}; ${cut} cut; ${memory()}`);
  };
  await measure("Everybody at work", seconds);

  // Then one account asks for everything at once, over and over.
  clearInterval(wait);
  const answers: Record<string, number> = {};
  const count = async (response: Response) => { const said = response.ok ? "given" : await response.text(); answers[said] = (answers[said] ?? 0) + 1; };
  let abusing = true;
  const abuse = Promise.all([
    ...Array.from({ length: 8 }, async () => { while (abusing) await count(await post("/v1/devices", greedy, newDevice())); }),
    ...Array.from({ length: 8 }, async () => { while (abusing) await count(await post("/v1/rooms", greedy)); }),
    ...Array.from({ length: 8 }, async () => { while (abusing) { await connect(own).opened; await Bun.sleep(5); } }),
    (async () => {
      while (abusing) {
        while (flood.socket.readyState === WebSocket.OPEN && flood.socket.bufferedAmount < MB) flood.socket.send(new Uint8Array(64 * 1024));
        await Bun.sleep(1);
      }
    })(),
  ]);
  await measure("With one that takes all it can", seconds);
  abusing = false;
  await abuse;
  console.log(`It was answered: ${JSON.stringify(answers)}`);
  timers.forEach(clearInterval);
}

const [mode, ...rest] = process.argv.slice(2);
if (mode === "relay") await relay(rest[0]!, Number(rest[1] ?? 0));
else if (mode === "crowd") {
  await crowd(rest[0]!, rest[1]!, Number(rest[2] ?? 400), Number(rest[3] ?? 20), () => "its memory is read on its machine");
  process.exit(0);
} else {
  const keys = `${process.env.TMPDIR ?? "/tmp"}/chauffeur-load-${process.pid}.json`;
  const child = Bun.spawn([process.execPath, import.meta.path, "relay", keys], { stdout: "pipe", stderr: "inherit" });
  let last = { rss: 0, cpu: { user: 0, system: 0 }, connections: 0 };
  let peak = 0;
  const port = await new Promise<number>((resolve) => {
    void (async () => {
      let text = "";
      for await (const chunk of child.stdout) {
        text += new TextDecoder().decode(chunk);
        const lines = text.split("\n");
        text = lines.pop()!;
        for (const line of lines) {
          const said = JSON.parse(line);
          if (said.port) resolve(said.port);
          else { last = said; peak = Math.max(peak, said.rss); }
        }
      }
    })();
  });
  await crowd(keys, `ws://127.0.0.1:${port}`, Number(mode ?? 400), Number(rest[0] ?? 20), () =>
    `relay: ${last.connections} connections, ${Math.round(last.rss / MB)} MB (peak ${Math.round(peak / MB)}), ${((last.cpu.user + last.cpu.system) / 1e6).toFixed(1)} s of processor`);
  child.kill();
  await Bun.file(keys).delete();
  process.exit(0);
}
