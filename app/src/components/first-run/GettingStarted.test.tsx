import { expect } from "bun:test";
import type { IdentityState, RoutineInfo, WorkspaceInfo } from "@chauffeur/protocol";
import { act } from "react";
import { domTest } from "@/test/dom";
import { firstRunDaemon } from "@/test/firstRunDaemon";

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const lines = () => [...document.querySelectorAll("[data-tip]")].map((line) => line.getAttribute("data-tip"));
const press = (label: string) => act(async () => { document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click(); });
const TIPS = { state: { phase: "tips", step: "start", phone_paired: false } } as const;
const workspaces = { w: { id: "w", slug: "w", title: null, state: "ready", worktrees: [], tickets: [] } as unknown as WorkspaceInfo };
const member: IdentityState = { email: "me@acme.test", team_domain: null, member: true, can_sign_in: true, can_share: true };

/** The views' width, which this DOM does not lay out. */
async function wide(px: number) {
  Object.defineProperty(window.HTMLElement.prototype, "clientWidth", { configurable: true, get: () => px });
  return import("./GettingStarted");
}

domTest("Getting started lists what is left, each line gone once done, and goes with the last one", import.meta.path, async ({ render, until }) => {
  const { daemon, useApp, useFirstRun, back } = await firstRunDaemon({ ...TIPS, managedPhone: true }, { workspaces, identity: member });
  const { BesideConversation } = await wide(1200);
  await render(<BesideConversation workspace="w">the conversation</BesideConversation>);
  await until(() => lines().length === 3);
  expect(lines()).toEqual(["phone", "linear", "automation"]);
  expect(document.body.textContent).toContain("Connect Linear or Slack");

  await press("Pair: Pair your phone");
  expect(useApp.getState()).toMatchObject({ settingsOpen: true, settingsSection: "mobile" });
  daemon.state = { ...daemon.state, phone_paired: true };
  await act(async () => useApp.setState({ settingsOpen: false }));
  await until(() => lines().length === 2);
  daemon.linear = true;
  await back();
  await until(() => lines().length === 1);
  await press("Choose: A first automation");
  expect(useApp.getState().page).toBe("automations");
  await act(async () => useApp.setState({ routines: { r: { id: "r" } as RoutineInfo } }));
  await until(() => useFirstRun.getState().state?.phase === "over");
  expect(byId("getting-started")).toBeNull();
});

domTest("closed, Getting started never comes back, nor does its first line on its own", import.meta.path, async ({ render, until }) => {
  const { daemon } = await firstRunDaemon(TIPS, { workspaces });
  const { useDesktopNotifications } = await import("@/lib/desktopNotifications");
  const { BesideConversation } = await wide(1200);
  await render(<BesideConversation workspace="w">the conversation</BesideConversation>);
  await until(() => !!byId("getting-started"));
  // Nothing offered here that this computer cannot do: no phone without a relay, no Slack.
  expect(lines()).toEqual(["linear", "automation"]);
  expect(document.body.textContent).not.toContain("Slack");
  await press("Close for good");
  await until(() => !byId("getting-started"));
  expect(daemon.state.phase).toBe("over");
  expect(useDesktopNotifications.getState().closedPermission).toBe("unasked");
});

domTest("without room beside the conversation, or away from it, the card is at the foot of the sidebar", import.meta.path, async ({ render, until }) => {
  const { useApp } = await firstRunDaemon(TIPS, { workspaces });
  const { BesideConversation, GettingStartedCard } = await wide(700);
  const page = <><GettingStartedCard /><BesideConversation workspace="w">the conversation</BesideConversation></>;
  await render(page);
  await until(() => !!byId("getting-started-card"));
  expect(byId("getting-started")).toBeNull();

  Object.defineProperty(window.HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1200 });
  await render(<></>);
  await render(page);
  await until(() => !!byId("getting-started"));
  expect(byId("getting-started-card")).toBeNull();
  await act(async () => useApp.setState({ tab: { w: "diff" } }));
  await until(() => !!byId("getting-started-card"));
  expect(byId("getting-started")).toBeNull();
});
