import { expect } from "bun:test";
import { act } from "react";
import { domTest } from "@/test/dom";
import { firstRunDaemon, GITHUB, readyOf, usageOf } from "@/test/firstRunDaemon";
import { repo, repoPage } from "@/test/repos";

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const agents = () => [...document.querySelectorAll<HTMLElement>("[data-agent]")].map((row) => [row.dataset.agent, row.dataset.state]);
const OVER = { state: { phase: "over", step: "start", phone_paired: false } } as const;
const RAW = "gh api graphql failed: To get started with GitHub CLI, please run: gh auth login";

domTest("with nothing connected, New workspace says what is missing in plain lines, never GitHub's raw answer", import.meta.path, async ({ render, click, until }) => {
  const { asked } = await firstRunDaemon({ ...OVER, usage: [usageOf("claude"), readyOf("codex"), usageOf("vibe")], page: { ...repoPage([]), github_error: RAW } }, { createOpen: true, repos: [{ ...repo("site"), local: true, owner: "", clone_path: "/c/site" }] });
  const { loadUsage, loadModels } = await import("@/state/app");
  const { CreateWorkspaceDialog } = await import("../CreateWorkspaceDialog");
  await loadUsage();
  await loadModels();
  await render(<CreateWorkspaceDialog />);
  await until(() => !!byId("connect-github-card") && agents().length > 0);
  // The agent chosen, and the one that could take its place.
  expect(agents()).toEqual([["claude", "signed_out"], ["codex", "ready"]]);
  await click('[data-testid="add-repo"]');
  await until(() => !!byId("repos-unconnected"));
  expect(byId("repo-popover")!.textContent).toContain("Connect GitHub to find your repos there. Only the ones on");
  expect(document.body.textContent).not.toContain("gh auth login");
  // Creating one on GitHub would fail.
  expect(byId("new-repo")).toBeNull();

  await act(async () => [...document.querySelectorAll<HTMLButtonElement>("button")].find((one) => one.textContent === "Use this one")!.click());
  await until(() => agents().length === 0);
  expect(byId("model-picker")!.textContent).toContain("astra");
  await click('[data-testid="connect-github"]');
  expect(asked("github.connect")).toHaveLength(1);
});

domTest("New workspace asks for nothing when all is there, nor for GitHub when the repos chosen are here", import.meta.path, async ({ render, until }) => {
  const local = { ...repo("site", true), local: true, owner: "", clone_path: "/c/site" };
  const { daemon, back } = await firstRunDaemon(OVER, { createOpen: true, repos: [local] });
  const { loadUsage } = await import("@/state/app");
  const { CreateWorkspaceDialog } = await import("../CreateWorkspaceDialog");
  await loadUsage();
  await render(<CreateWorkspaceDialog />);
  await until(() => !!byId("github-optional"));
  expect(agents()).toEqual([]);
  expect(byId("connect-github-card")).toBeNull();
  daemon.github = { ...GITHUB, organization: "acme" };
  await back();
  await until(() => !byId("github-optional"));
  expect(byId("github-setup")).toBeNull();
});
