import { expect, test } from "bun:test";
import { mobileSetupHint, phoneLink, relaySetupMissing } from "./mobileSetup";

const relay = "wss://relay.example";

test("a managed relay can be enabled without an operator credential", () => {
  expect(relaySetupMissing({ relay, key_saved: false, managed: true })).toBe(false);
});

test("personal setup needs both the relay and a saved key", () => {
  expect(relaySetupMissing({ relay, key_saved: false, managed: false })).toBe(true);
  expect(relaySetupMissing({ relay: "", key_saved: true, managed: false })).toBe(true);
  expect(relaySetupMissing({ relay, key_saved: true, managed: false })).toBe(false);
});

test("an idle host offers pairing while a connected one counts phones", () => {
  const ready = { phase: "ready", refusal: null };
  expect(mobileSetupHint({ ...ready, connected_devices: 0, paired_devices: 0 })).toBe("Ready to connect your phone");
  expect(mobileSetupHint({ ...ready, connected_devices: 0, paired_devices: 1 })).toBe("1 phone paired, not connected now");
  expect(mobileSetupHint({ ...ready, connected_devices: 1, paired_devices: 2 })).toBe("1 phone connected");
  expect(mobileSetupHint({ ...ready, connected_devices: 2, paired_devices: 2 })).toBe("2 phones connected");
});

test("a phone is paired where it can connect, never with mobile access off or refused", () => {
  const paired = { connected_devices: 0, paired_devices: 1, refusal: null };
  expect(phoneLink({ ...paired, phase: "ready" })).toBe("paired");
  expect(phoneLink({ ...paired, connected_devices: 1, phase: "ready" })).toBe("connected");
  for (const phase of ["disabled", "error", "starting"]) expect(phoneLink({ ...paired, phase })).toBeNull();
  expect(phoneLink({ ...paired, paired_devices: 0, phase: "ready" })).toBeNull();
  // The host runs, and its relay takes this account no more.
  const refused = { ...paired, phase: "ready", refusal: "account_blocked" };
  expect(phoneLink(refused)).toBeNull();
  expect(mobileSetupHint(refused)).toBe("Mobile connection refused");
});

test("an unavailable host never claims a phone is ready", () => {
  expect(mobileSetupHint({ phase: "error", connected_devices: 0, paired_devices: 1, refusal: null })).toBe("Mobile connection unavailable");
});
