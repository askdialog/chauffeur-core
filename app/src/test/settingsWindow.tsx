// The Settings window over a daemon of the test's own (`settingsDaemon`), opened as a link opens it.
import { spyOn } from "bun:test";
import type { AppSettings } from "@chauffeur/protocol";
import { act, type ReactNode } from "react";
import type { DomTest } from "./dom";
import { appSettings, settingsDaemon } from "./settings";

export async function settingsWindow(
  { render, until }: Pick<DomTest, "render" | "until">,
  { link = null, settings = appSettings(), answers, beside }: { link?: string | null; settings?: AppSettings; answers?: Record<string, unknown>; beside?: ReactNode } = {},
) {
  const { client, openSettings, useApp } = await import("@/state/app");
  const { SettingsDialog } = await import("@/components/SettingsDialog");
  const daemon = settingsDaemon(settings, answers);
  spyOn(client, "call").mockImplementation(daemon.call as never);
  spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  useApp.setState({ identity: { email: "user@team.example", team_domain: "team.example", member: true, can_sign_in: true, can_share: true } });
  await act(async () => openSettings(false));
  await render(<><SettingsDialog />{beside}</>);
  await act(async () => openSettings(true, link));
  await until(() => !!document.querySelector('[data-testid="settings-content"] h2') || !useApp.getState().settingsOpen);
  return daemon;
}

/** The settings drawn, in their order. */
export const drawn = () => [...document.querySelectorAll('[data-testid="settings-content"] [data-setting]')].map((line) => line.getAttribute("data-setting"));

export const focused = () => document.activeElement?.getAttribute("data-testid");
