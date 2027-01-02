import { expect, type Mock } from "bun:test";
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
  await dom.until(() => line("linear-key")?.textContent === "Linear ticketsLinear refuses your key.Change the key");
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
  await dom.until(() => line("linear-key")?.textContent === "Linear ticketsConnected as Nadia.Manage");
});

domTest("without a key Linear is not asked, and its not answering is no refusal", file, async (dom) => {
  const { client } = await import("@/state/app");
  await settingsWindow(dom, { link: "connections" });
  expect(line("linear-key")?.textContent).toBe("Linear ticketsPick a ticket when you create a workspace.Add a key");
  expect(client.call).not.toHaveBeenCalledWith("linear.viewer", {});
  await settingsWindow(dom, { link: "connections", settings: appSettings({ linear: { ...linear, key_saved: true } }), answers: { "linear.viewer": new Error("Linear: timed out") } });
  expect(client.call).toHaveBeenCalledWith("linear.viewer", {});
  expect(line("linear-key")?.textContent).toBe("Linear ticketsLinear does not answer.Manage");
});

const phone = { enabled: true, relay: "", managed: false, key_saved: true, phase: "ready", error: null, connected_devices: 0, paired_devices: 0 };
const never = new Promise(() => {});

domTest("the page opens on what it last knew, and says that it checks the first time", file, async (dom) => {
  const { useApp } = await import("@/state/app");
  const settings = appSettings({ linear: { ...linear, key_saved: true } });
  const opens = (answers: Record<string, unknown>) => settingsWindow(dom, { link: "connections", settings, answers });
  // What a line is for would read as if nothing were connected.
  await opens({ "linear.viewer": never, "slack.status": never });
  expect(line("linear-key")?.textContent).toBe("Linear ticketsChecking…Manage");
  expect(line("slack-settings")?.textContent).toBe("SlackChecking…Open");
  const justin = { identity: { name: "Justin", user_id: "U1" }, pending: false };
  await opens({ "linear.viewer": { id: "u", name: "Nadia" }, "slack.status": justin });
  await dom.until(() => line("slack-settings")?.textContent === "SlackConnected as Justin.Manage");
  expect(line("linear-key")?.textContent).toBe("Linear ticketsConnected as Nadia.Manage");
  // Opened again while they are asked: the last answers, at once.
  await opens({ "linear.viewer": never, "slack.status": never });
  expect(line("linear-key")?.textContent).toBe("Linear ticketsConnected as Nadia.Manage");
  expect(line("slack-settings")?.textContent).toBe("SlackConnected as Justin.Manage");
  // One that no longer answers is not said to be connected.
  await opens({ "linear.viewer": new Error("timed out"), "slack.status": never });
  await dom.until(() => line("linear-key")?.textContent === "Linear ticketsLinear does not answer.Manage");
  expect(useApp.getState().slackSignedOut).toBe(false);
});

/** Presses the button that says `text`. */
async function press(text: string) {
  const { act } = await import("react");
  const button = [...document.querySelectorAll("button")].find((one) => one.textContent === text);
  if (!button) throw new Error(`no button says ${text}`);
  await act(async () => button.click());
}

domTest("an account signed out in its panel is not said to be connected on the way back", file, async (dom) => {
  const daemon = await settingsWindow(dom, { link: "connections", answers: { "slack.status": { identity: { name: "Justin", user_id: "U1" }, pending: false }, "slack.logout": {} } });
  await dom.until(() => line("slack-settings")?.textContent === "SlackConnected as Justin.Manage");
  await dom.click('button[data-testid="slack-settings"]');
  await dom.until(() => document.body.textContent?.includes("Se déconnecter") === true);
  // Back before the panel heard what the account is now.
  daemon.answers["slack.status"] = never;
  await press("Se déconnecter");
  await dom.click('[data-testid="settings-back"]');
  await dom.until(() => line("slack-settings") !== null);
  expect(line("slack-settings")?.textContent).toBe("SlackChecking…Open");
});

domTest("the answer about a key that was replaced meanwhile is left out", file, async (dom) => {
  let late = (_: unknown) => {};
  const old = new Promise((resolve) => (late = resolve));
  const daemon = await settingsWindow(dom, { link: "connections", settings: appSettings({ linear: { ...linear, key_saved: true } }), answers: { "linear.viewer": old } });
  await dom.click('button[data-testid="linear-key"]');
  await dom.click('[data-testid="linear-key-replace"]');
  daemon.answers["linear.viewer"] = { id: "u", name: "Nadia" };
  await dom.fill('[data-testid="linear-key-field"]', "lin_api_new");
  await dom.click('[data-testid="settings-content"] button[type="submit"]');
  await dom.until(() => document.body.textContent?.includes("It works: you are Nadia.") === true);
  late({ id: "o", name: "Omar" });
  daemon.answers["linear.viewer"] = never;
  await dom.click('[data-testid="settings-back"]');
  await dom.until(() => line("linear-key") !== null);
  expect(line("linear-key")?.textContent).toBe("Linear ticketsConnected as Nadia.Manage");
});

domTest("a key replaced once the user is back on the page takes the place of the one asked about", file, async (dom) => {
  const { act } = await import("react");
  const { client } = await import("@/state/app");
  let late = (_: unknown) => {};
  let saves = () => {};
  const old = new Promise((resolve) => (late = resolve));
  const daemon = await settingsWindow(dom, { link: "connections", settings: appSettings({ linear: { ...linear, key_saved: true } }), answers: { "linear.viewer": old } });
  const call = client.call as unknown as Mock<(method: string, params: unknown) => Promise<unknown>>;
  const answers = call.getMockImplementation()!;
  const saved = new Promise<void>((resolve) => (saves = resolve));
  call.mockImplementation(async (method, params) => {
    if (method === "settings.set") await saved;
    return answers(method, params);
  });
  await dom.click('button[data-testid="linear-key"]');
  await dom.click('[data-testid="linear-key-replace"]');
  await dom.fill('[data-testid="linear-key-field"]', "lin_api_new");
  await dom.click('[data-testid="settings-content"] button[type="submit"]');
  await dom.click('[data-testid="settings-back"]');
  await dom.until(() => line("linear-key")?.textContent === "Linear ticketsChecking…Manage");
  daemon.answers["linear.viewer"] = { id: "u", name: "Nadia" };
  await act(async () => saves());
  await dom.until(() => line("linear-key")?.textContent === "Linear ticketsConnected as Nadia.Manage");
  await act(async () => late({ id: "o", name: "Omar" }));
  expect(line("linear-key")?.textContent).toBe("Linear ticketsConnected as Nadia.Manage");
});

domTest("mobile access turned off in its settings is off on the way back", file, async (dom) => {
  const paired = { ...phone, connected_devices: 1, paired_devices: 1 };
  const off = { ...paired, enabled: false, phase: "disabled", connected_devices: 0 };
  const daemon = await settingsWindow(dom, { link: "connections", answers: { "mobile.status": paired, "mobile.configure": off } });
  await dom.until(() => line("mobile-settings")?.textContent === "Phone1 phone connected.Manage");
  await dom.click('button[data-testid="mobile-settings"]');
  await dom.until(() => document.querySelector('[data-testid="phone-access"]') !== null);
  // Back before anything more is read.
  daemon.answers["mobile.status"] = never;
  await dom.click('[data-testid="phone-access"]');
  await dom.click('[data-testid="settings-back"]');
  await dom.until(() => line("mobile-settings") !== null);
  expect(line("mobile-settings")?.textContent).toBe("PhoneMobile access is off.Manage");
});

domTest("a phone whose app is closed is paired all the same, until it is revoked", file, async (dom) => {
  const { useApp } = await import("@/state/app");
  const { act } = await import("react");
  const paired = { ...phone, paired_devices: 1 };
  const daemon = await settingsWindow(dom, { link: "connections", answers: { "mobile.status": paired } });
  await dom.until(() => line("mobile-settings")?.textContent === "Phone1 phone paired, not connected now.Manage");
  for (const [change, said] of [[{ enabled: false, phase: "disabled" }, "Mobile access is off."], [{ phase: "error" }, "Mobile connection unavailable."], [{ phase: "starting" }, "Starting the mobile connection…"]] as const) {
    daemon.answers["mobile.status"] = { ...paired, ...change };
    await act(async () => useApp.setState((state) => ({ phoneTrust: state.phoneTrust + 1 })));
    await dom.until(() => line("mobile-settings")?.textContent === `Phone${said}Manage`);
  }
  // Revoked from its own window: the old count is not said while the new one is read.
  daemon.answers["mobile.status"] = never;
  await act(async () => useApp.setState((state) => ({ phoneTrust: state.phoneTrust + 1 })));
  expect(line("mobile-settings")?.textContent).not.toContain("Manage");
});

domTest("the phone's state that cannot be read is said and asked again, its settings still within reach", file, async (dom) => {
  const daemon = await settingsWindow(dom, { link: "connections", answers: { "mobile.status": new Error("timed out") } });
  await dom.until(() => line("mobile-settings")?.textContent === "PhoneIts state could not be read.RetryOpen");
  daemon.answers["mobile.status"] = { ...phone, connected_devices: 1, paired_devices: 1 };
  await dom.click('[data-setting="mobile-settings"] [data-control] button');
  await dom.until(() => line("mobile-settings")?.textContent === "Phone1 phone connected.Manage");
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
