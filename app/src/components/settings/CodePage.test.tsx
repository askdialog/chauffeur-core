import { expect } from "bun:test";
import { act } from "react";
import { deferred, domTest, press } from "@/test/dom";
import { repo, repoPage } from "@/test/repos";
import { appSettings } from "@/test/settings";
import { settingsWindow } from "@/test/settingsWindow";

const { workspaces } = appSettings();

domTest("the default repos are picked in the app's own picker, and what follows at once starts from what shows", import.meta.path, async (dom) => {
  const { useApp } = await import("@/state/app");
  const repos = ["web", "api", "docs"].map((name) => repo(name));
  const daemon = await settingsWindow(dom, {
    link: "default-repos",
    settings: appSettings({ workspaces: { ...workspaces, default_repos: ["web"] } }),
    answers: { "repos.cached": { repos }, "repos.list": { repos }, "repos.page": repoPage(repos) },
  });
  await act(async () => useApp.setState({ repos }));
  const chips = () => [...document.querySelectorAll("[data-repo-chip]")].map((chip) => chip.getAttribute("data-repo-chip"));
  const pick = (name: string) => dom.click(`[data-testid="repo-popover"] [data-repo="${name}"]`);
  if (!document.querySelector('[data-testid="add-default-repo"]')) await dom.click('[data-testid="default-repos"]');
  await dom.click('[data-testid="add-default-repo"]');
  await dom.until(() => !!document.querySelector('[data-testid="repo-popover"] [data-repo="docs"]'));
  const { promise, resolve } = deferred<void>();
  daemon.slow = promise;
  await pick("api");
  await pick("docs");
  resolve();
  expect(chips()).toEqual(["web", "api", "docs"]);
  await dom.until(() => daemon.settings.workspaces.default_repos.length === 3);
  expect([chips(), daemon.settings.workspaces.default_repos]).toEqual([["web", "api", "docs"], ["web", "api", "docs"]]);
  // ⌫ twice before the daemon answers takes the last two away, not one of them back.
  const again = deferred<void>();
  daemon.slow = again.promise;
  document.querySelector<HTMLElement>('[data-testid="repo-filter"]')!.focus();
  await press("Backspace");
  await press("Backspace");
  expect(chips()).toEqual(["web"]);
  again.resolve();
  await dom.until(() => daemon.settings.workspaces.default_repos.length === 1);
  expect(chips()).toEqual(["web"]);
  await pick("api");
  await dom.until(() => daemon.settings.workspaces.default_repos.length === 2);
  // Another window adds one meanwhile: both are kept.
  daemon.settings = { ...daemon.settings, workspaces: { ...daemon.settings.workspaces, default_repos: ["web", "api", "elsewhere"] } };
  await pick("docs");
  await dom.until(() => chips().length === 4);
  expect(chips()).toEqual(["web", "api", "elsewhere", "docs"]);
  // Escape is the picker's, not the window's.
  await press("Escape");
  expect(["repo-popover", "add-default-repo"].map((id) => !!document.querySelector(`[data-testid="${id}"]`))).toEqual([false, true]);
  await dom.click('[aria-label="Remove web"]');
  expect(chips()).toEqual(["api", "elsewhere", "docs"]);
});
