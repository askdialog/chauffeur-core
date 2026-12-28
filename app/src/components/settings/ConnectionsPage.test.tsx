import { expect } from "bun:test";
import { domTest } from "@/test/dom";
import { appSettings } from "@/test/settings";
import { settingsWindow } from "@/test/settingsWindow";

const file = import.meta.path;
const { linear } = appSettings();
const line = (id: string) => document.querySelector(`[data-setting="${id}"]`);

domTest("a key Linear refuses is said on its line and where it is given, and another one is tried at once", file, async (dom) => {
  const { RpcCallError } = await import("@/lib/rpc");
  const refused = new RpcCallError("linear.viewer", { code: 401, message: "Linear refuses the API key" });
  const daemon = await settingsWindow(dom, { link: "connections", settings: appSettings({ linear: { ...linear, key_saved: true } }), answers: { "linear.viewer": refused } });
  await dom.until(() => line("linear-key")?.textContent === "LinearLinear refuses your key.Change the key");
  await dom.click('button[data-testid="linear-key"]');
  const status = () => document.querySelector('[data-testid="settings-content"] [role="status"]')?.textContent ?? "";
  await dom.until(() => status().startsWith("Linear refuses this key"));
  await dom.click('[data-testid="linear-key-replace"]');
  daemon.answers["linear.viewer"] = { id: "u", name: "Nadia" };
  await dom.fill('[data-testid="linear-key-field"]', " lin_api_new ");
  await dom.click('[data-testid="settings-content"] button[type="submit"]');
  await dom.until(() => status() === "It works: you are Nadia.");
  expect(daemon.changes).toEqual([{ linear: { api_key: "lin_api_new" } }]);
  await dom.click('[data-testid="settings-back"]');
  await dom.until(() => line("linear-key")?.textContent === "LinearConnected as Nadia.Manage");
});

domTest("without a key Linear is not asked, and its not answering is no refusal", file, async (dom) => {
  const { client } = await import("@/state/app");
  await settingsWindow(dom, { link: "connections" });
  expect(line("linear-key")?.textContent).toBe("LinearPick a ticket when you create a workspace.Add a key");
  expect(client.call).not.toHaveBeenCalledWith("linear.viewer", {});
  await settingsWindow(dom, { link: "connections", settings: appSettings({ linear: { ...linear, key_saved: true } }), answers: { "linear.viewer": new Error("Linear: timed out") } });
  expect(client.call).toHaveBeenCalledWith("linear.viewer", {});
  expect(line("linear-key")?.textContent).toBe("LinearLinear does not answer.Manage");
});

const phone = { enabled: true, relay: "", managed: false, key_saved: true, phase: "ready", error: null, connected_devices: 0 };

domTest("the phone's state that cannot be read is said and asked again, its settings still within reach", file, async (dom) => {
  const daemon = await settingsWindow(dom, { link: "connections", answers: { "mobile.status": new Error("timed out") } });
  await dom.until(() => line("mobile-settings")?.textContent === "PhoneIts state could not be read.RetryOpen");
  daemon.answers["mobile.status"] = { ...phone, connected_devices: 1 };
  await dom.click('[data-setting="mobile-settings"] [data-control] button');
  await dom.until(() => line("mobile-settings")?.textContent?.endsWith("1 phone connected") === true);
});

domTest("signed out without a sharing service, the account and phone both lead to phone setup", file, async (dom) => {
  const { useApp } = await import("@/state/app");
  const { act } = await import("react");
  await settingsWindow(dom, { link: "code", answers: { "mobile.status": { ...phone, enabled: false } } });
  await act(async () => useApp.setState({ identity: { email: null, team_domain: null, member: false, can_sign_in: true, can_share: false } }));
  await dom.click('[data-testid="settings-connections"]');
  await dom.until(() => line("mobile-settings")?.textContent?.endsWith("Set up") === true);
  expect(line("account-settings")?.textContent).toContain("To connect your phone.");
});
