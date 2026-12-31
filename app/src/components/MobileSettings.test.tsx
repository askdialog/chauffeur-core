import { expect, spyOn } from "bun:test";
import type { MobileHostStatus } from "@chauffeur/protocol";
import { domTest, type DomTest } from "@/test/dom";

const file = import.meta.path;
const offered = "wss://relay.example";
const managed = { offered, managed: true, relay: offered, key_saved: false, enabled: false,
  phase: "disabled", refusal: null, error: null, connected_devices: 0, paired_devices: 0 };
async function show(dom: DomTest, change: Partial<MobileHostStatus> = {}, email: string | null = "user@example.test") {
  const { client, useApp } = await import("@/state/app");
  const { MobileSettings } = await import("./MobileSettings");
  const identity = { email, team_domain: null, member: false, can_sign_in: true, can_share: false };
  useApp.setState({ identity });
  const call = spyOn(client, "call").mockImplementation((async (method: string) =>
    method === "identity.sign_in" ? identity : { ...managed, ...change }) as never);
  await dom.render(<MobileSettings />);
  return call;
}

domTest("a signed-out user can sign in or choose a personal relay", file, async (dom) => {
  const call = await show(dom, {}, null);
  expect(document.body.textContent).toContain("Sign in with Google to connect it.");
  expect(document.querySelector("details")?.open).toBe(false);
  expect(document.querySelector('[role="switch"]')).toBeNull();
  await dom.click('[data-testid="phone-sign-in"]');
  expect(call).toHaveBeenCalledWith("identity.sign_in", {});
});

for (const [who, email] of [["signed out", null], ["signed in", "user@example.test"]] as const) {
  domTest(`someone ${who} is led to the phone app until a phone is paired`, file, async (dom) => {
    const native = await import("@/lib/native");
    const opened = spyOn(native, "openExternal").mockResolvedValue(undefined);
    await show(dom, {}, email);
    await dom.click('[data-testid="phone-app"]');
    expect(opened).toHaveBeenCalledWith("https://chauffeur.askdialog.com/phone");
  });
}

domTest("a paired phone has the app already, connected now or not", file, async (dom) => {
  await show(dom, { enabled: true, phase: "ready", paired_devices: 1 });
  expect(document.body.textContent).toContain("1 phone paired, not connected now");
  expect(document.querySelector('[data-testid="phone-app"]')).toBeNull();
});

domTest("Connect phone opens the pairing page with a new key each time, or says why it cannot", file, async (dom) => {
  const native = await import("@/lib/native");
  const opened = spyOn(native, "openMobileConnection").mockResolvedValue(undefined);
  const call = await show(dom, { enabled: true, phase: "ready" });
  let keys = 0;
  const status = { ...managed, enabled: true, phase: "ready" };
  call.mockImplementation((async (method: string) => {
    if (method !== "mobile.pairing_key") return status;
    if (++keys > 2) throw new Error("Phones cannot be connected yet.");
    return { key: `key-${keys}` };
  }) as never);
  for (let i = 0; i < 3; i++) await dom.click('[data-testid="connect-phone"]');
  expect(opened.mock.calls).toEqual([["key-1"], ["key-2"]]);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Phones cannot be connected yet.");
});

domTest("a signed-in non-member can turn on the offered relay without a key", file, async (dom) => {
  const call = await show(dom);
  await dom.click('[role="switch"]');
  expect(call).toHaveBeenCalledWith("mobile.configure", { enabled: true, relay: offered, operator_token: null });
});

domTest("without a build relay the personal setup opens even signed out", file, async (dom) => {
  const call = await show(dom, { offered: null, relay: "", managed: false }, null);
  expect(document.querySelector("details")?.open).toBe(true);
  expect(document.querySelector('[role="switch"]')).toBeNull();
  await dom.click('[href="#relay-guide"]');
  expect(document.querySelector("#relay-guide")?.textContent).toContain("Chauffeur relay and local mobile host");
  await dom.fill('[aria-label="Relay address"]', "wss://own.example");
  await dom.fill('[aria-label="Relay credential"]', "test");
  await dom.click('[data-testid="phone-save"]');
  expect(call).toHaveBeenCalledWith("mobile.configure", { enabled: true, relay: "wss://own.example", operator_token: "test" });
});

domTest("access left on without its relay's key can still be turned off", file, async (dom) => {
  const call = await show(dom, { managed: false, relay: "wss://own.example", enabled: true, phase: "error" });
  await dom.click('[role="switch"]');
  expect(call).toHaveBeenCalledWith("mobile.configure", { enabled: false, relay: "wss://own.example", operator_token: null });
});

domTest("returning to the offered relay never sends a personal key", file, async (dom) => {
  const call = await show(dom, { managed: false, relay: "wss://own.example", key_saved: true, enabled: true });
  await dom.fill('[aria-label="Replace relay credential"]', "test");
  await dom.click('[data-testid="phone-default"]');
  expect(call).toHaveBeenCalledWith("mobile.configure", { enabled: true, relay: offered, operator_token: null });
});

for (const refusal of ["account_not_admitted", "account_blocked", "too_many_devices", "too_many_codes", "too_many_connections", "too_much_data", "relay_full", null]) {
  domTest(`the phone explains ${refusal ?? "an outage"} and offers only relevant actions`, file, async (dom) => {
    await show(dom, { enabled: true, phase: "ready", refusal, error: "Try again." });
    expect(document.body.textContent).toContain("Try again.");
    expect(!!document.querySelector('[data-testid="phone-sign-in"]')).toBe(refusal === "account_not_admitted");
    expect(document.querySelector("details")?.open).toBe(refusal === "account_blocked" || refusal === "account_not_admitted");
  });
}

domTest("a refusal while enabling offers another account before a host exists", file, async (dom) => {
  const { RpcCallError } = await import("@/lib/rpc");
  const call = await show(dom);
  call.mockRejectedValueOnce(new RpcCallError("mobile.configure", {
    code: 409, message: "Use another account.", data: { refusal: "account_not_admitted" },
  }));
  await dom.click('[role="switch"]');
  expect(document.body.textContent).toContain("Use another account.");
  expect(document.querySelector("details")?.open).toBe(true);
  await dom.click('[data-testid="phone-sign-in"]');
  expect(call).toHaveBeenCalledWith("identity.sign_in", {});
});
