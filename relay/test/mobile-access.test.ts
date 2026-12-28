import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { errors } from "jose";
import { everyone, exceptBlocked, googleMobileAccess } from "../src/mobile-access";
import { startRelay } from "../src/server";
import { joinRelay, randomToken } from "@chauffeur/remote";
import { audience, fakeGoogle, person } from "./google";

const member = { sub: "member", email: "person@acme.example", email_verified: true, hd: "acme.example" };
const guest = { sub: "guest", email: "friend@gmail.com", email_verified: true };
let keys: Awaited<ReturnType<typeof fakeGoogle>>["keys"];
let sign: Awaited<ReturnType<typeof fakeGoogle>>["sign"];
let accessWith: (invitations: string[]) => ReturnType<typeof googleMobileAccess>;
let verify: ReturnType<typeof googleMobileAccess>;
let relay: ReturnType<typeof startRelay>;
let origin: string;
const adminToken = randomToken();

beforeAll(async () => {
  ({ keys, sign } = await fakeGoogle());
  accessWith = invitations => googleMobileAccess(audience, "acme.example", invitations, keys);
  verify = accessWith([" Friend@gmail.com "]);
  relay = startRelay({ adminToken, port: 0, mobileAccess: verify });
  origin = `http://127.0.0.1:${relay.server.port}`;
});
afterAll(() => relay?.stop());

test("only verified identities from the Workspace or on the invitation list receive access", async () => {
  expect(await verify(await sign(member))).toMatchObject({ subject: "member" });
  expect(await verify(await sign(guest))).toMatchObject({ subject: "guest" });
  for (const claims of [
    { ...member, hd: "another.com" },
    { ...member, hd: undefined },
    { ...guest, email: "stranger@gmail.com" },
    { ...guest, email_verified: false },
  ]) {
    expect(await verify(await sign(claims))).toBe("account_not_admitted");
  }
  for (const claims of [{ ...guest, azp: "some-other-client" }, { ...guest, exp: 1 }]) {
    expect(await verify(await sign(claims))).toBeNull();
  }
  expect(await verify(await sign(guest, "some-other-client"))).toBeNull();
});

test("a relay for everyone takes any Google account whose address is verified, and no token made for another app", async () => {
  const admits = everyone(audience, keys);
  for (const claims of [member, guest, { sub: "work", email: "someone@other.example", email_verified: true, hd: "other.example" }, { sub: "own", email: "someone@home.example", email_verified: true }]) {
    expect(await admits(await sign(claims))).toMatchObject({ subject: claims.sub });
  }
  expect(await admits(await sign({ ...guest, email_verified: false }))).toBe("account_not_admitted");
  expect(await admits(await sign(guest, "some-other-client"))).toBeNull();
  expect(await admits(await sign({ ...guest, exp: 1 }))).toBeNull();
  expect(await admits("a.b.c")).toBeNull();
});

test("Google out of reach turns nobody away: the relay says that it could not check", async () => {
  for (const failure of [new TypeError("fetch failed"), new errors.JWKSTimeout(), new errors.JOSEError("Expected 200 OK from the JSON Web Key Set HTTP response")]) {
    const unreachable = async () => { throw failure; };
    for (const access of [everyone(audience, unreachable), googleMobileAccess(audience, "acme.example", [], unreachable)]) {
      const relay = startRelay({ adminToken, port: 0, mobileAccess: access });
      try {
        const response = await fetch(`http://127.0.0.1:${relay.server.port}/v1/mobile-access`, { method: "POST", headers: { Authorization: `Bearer ${await sign(member)}` } });
        expect([response.status, await response.text()]).toEqual([503, "sign_in_unchecked"]);
      } finally { relay.stop(); }
    }
  }
});

test("an account added to the blocked list is refused at its next renewal, with no restart", async () => {
  const folder = await mkdtemp(join(tmpdir(), "chauffeur-blocked-"));
  const list = join(folder, "blocked");
  expect(() => exceptBlocked(everyone(audience, keys), list)).toThrow();
  await writeFile(list, "# Nobody yet\n");
  const relay = startRelay({ adminToken, port: 0, requireGoogle: true, mobileAccess: exceptBlocked(everyone(audience, keys), list) });
  const ask = async (path: string, name: string, body?: object) => {
    const response = await fetch(`http://127.0.0.1:${relay.server.port}${path}`, { method: "POST", headers: { Authorization: `Bearer ${await sign(person(name))}` }, body: body && JSON.stringify(body) });
    return [response.status, await response.text()];
  };
  /** As an editor saves: another file takes its place. */
  const save = async (text: string, at: number) => {
    await writeFile(`${list}.new`, text);
    await utimes(`${list}.new`, at, at);
    await rename(`${list}.new`, list);
  };
  const device = { deviceId: randomToken(16), hostToken: randomToken(), phoneToken: randomToken() };
  try {
    expect((await ask("/v1/devices", "tunnel", device))[0]).toBe(200);
    await save("tunnel # 2027-01-12: carries something else than Chauffeur\n\n", 1_800_000_000);
    expect(await ask("/v1/devices", "tunnel", device)).toEqual([401, "account_blocked"]);
    expect(await ask("/v1/mobile-access", "tunnel")).toEqual([403, "account_blocked"]);
    expect((await ask("/v1/mobile-access", "somebody"))[0]).toBe(204);
    // Taken away for a moment, it still says what it said.
    await rm(list);
    expect(await ask("/v1/mobile-access", "tunnel")).toEqual([403, "account_blocked"]);
    await save("", 1_800_000_060);
    expect((await ask("/v1/devices", "tunnel", device))[0]).toBe(200);
  } finally { relay.stop(); await rm(folder, { recursive: true, force: true }); }
});

function request(path: string, credential: string, method = "POST", body?: object) {
  return fetch(`${origin}${path}`, {
    method,
    headers: { Authorization: `Bearer ${credential}`, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
}

test("an invited host can pair and renew its own device while another approved account cannot take it over", async () => {
  const guestToken = await sign(guest);
  const memberToken = await sign(member);
  const stranger = await sign({ ...guest, email: "stranger@gmail.com" });
  expect((await request("/v1/mobile-access", stranger)).status).toBe(403);
  expect((await request("/v1/mobile-access", guestToken)).status).toBe(204);
  expect((await request("/v1/rooms", guestToken)).status).toBe(201);
  expect((await request("/v1/rooms", stranger)).status).toBe(401);
  const device = { deviceId: randomToken(16), hostToken: randomToken(), phoneToken: randomToken() };
  expect((await request("/v1/devices", guestToken, "POST", device)).status).toBe(200);
  expect((await request("/v1/devices", memberToken, "POST", device)).status).toBe(401);
  expect((await request("/v1/devices", adminToken, "POST", device)).status).toBe(401);
  expect((await request("/v1/devices", await sign(guest), "POST", device)).status).toBe(200);
  expect((await request(`/v1/devices/${device.deviceId}`, memberToken, "DELETE")).status).toBe(401);
  expect((await request(`/v1/devices/${device.deviceId}`, guestToken, "DELETE")).status).toBe(200);
});

test("an existing operator pairing can move to Google authorization without creating a new device", async () => {
  const device = { deviceId: randomToken(16), hostToken: randomToken(), phoneToken: randomToken() };
  expect((await request("/v1/devices", adminToken, "POST", device)).status).toBe(200);
  const memberToken = await sign(member);
  expect((await request("/v1/devices", memberToken, "POST", { ...device, phoneToken: randomToken() })).status).toBe(401);
  expect((await request("/v1/devices", memberToken, "POST", device)).status).toBe(200);
});

test("applying a policy without a former guest disconnects a live phone and blocks its return", async () => {
  const guestToken = await sign(guest);
  const device = { deviceId: randomToken(16), hostToken: randomToken(), phoneToken: randomToken() };
  const original = startRelay({ adminToken, port: 0, mobileAccess: verify });
  const address = `127.0.0.1:${original.server.port}`;
  const register = (address: string) => fetch(`http://${address}/v1/devices`, {
    method: "POST",
    headers: { Authorization: `Bearer ${guestToken}` },
    body: JSON.stringify(device),
  });
  try {
    expect((await register(address)).status).toBe(200);
    const signal = AbortSignal.timeout(1000);
    const [, phone] = await Promise.all([
      joinRelay(`ws://${address}`, device.deviceId, "host", device.hostToken, undefined, signal, "devices"),
      joinRelay(`ws://${address}`, device.deviceId, "phone", device.phoneToken, undefined, signal, "devices"),
    ]);
    const disconnected = phone[Symbol.asyncIterator]().next().then(
      () => null,
      (error: unknown) => error,
    );
    original.stop();
    expect(await disconnected).toBeInstanceOf(Error);

    const updated = startRelay({ adminToken, port: 0, mobileAccess: accessWith([]), requireGoogle: true });
    try {
      const updatedAddress = `127.0.0.1:${updated.server.port}`;
      expect((await register(updatedAddress)).status).toBe(401);
      expect((await fetch(`http://${updatedAddress}/v1/devices/${device.deviceId}`)).status).toBe(404);
      const createRoom = (token: string) => fetch(`http://${updatedAddress}/v1/rooms`, {
        method: "POST", headers: { Authorization: `Bearer ${token}` },
      });
      expect((await createRoom(adminToken)).status).toBe(401);
      expect((await fetch(`http://${updatedAddress}/v1/devices`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify(device),
      })).status).toBe(401);
      expect((await createRoom(await sign(member))).status).toBe(201);
    } finally { updated.stop(); }
  } finally { original.stop(); }
});
