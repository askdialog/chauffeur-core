import { expect, mock } from "bun:test";
import type { BannerPermission } from "@/lib/native";
import { domTest } from "@/test/dom";

let permission: BannerPermission | null = null;
let answer: BannerPermission = "allowed";
let opened = 0;
let workspaces: Record<string, unknown> = {};

// Declared in the test's own process only, lest the mocks reach other test files.
if (process.env.CHAUFFEUR_DOM_TEST?.startsWith(`${import.meta.path}#`)) {
  mock.module("@/lib/native", () => ({
    bannerPermission: async (ask: boolean) => {
      if (ask) permission = answer;
      return permission;
    },
    openBannerSettings: async () => { opened += 1; },
  }));
  mock.module("@/state/app", () => ({ useApp: (select: (state: unknown) => unknown) => select({ workspaces }) }));
}

const card = () => document.querySelector('[data-testid="banner-permission"]');
const text = () => card()?.textContent ?? "";

domTest("the card says macOS blocks the banners, opens its settings, and goes once they are allowed", import.meta.path, async ({ render, click, until }) => {
  const { BannerPermissionCard } = await import("./BannerPermission");
  permission = "denied";
  workspaces = { w: {} };
  await render(<BannerPermissionCard />);
  await until(() => text().includes("macOS blocks Chauffeur's notifications"));
  await click('[data-testid="banner-permission-allow"]');
  expect(opened).toBe(1);

  // The user allowed them in System Settings and comes back.
  permission = "allowed";
  window.dispatchEvent(new Event("focus"));
  await until(() => !card());
});

domTest("before macOS asked, the card has it ask, with Chauffeur in front", import.meta.path, async ({ render, click, until }) => {
  const { BannerPermissionCard } = await import("./BannerPermission");
  permission = "unasked";
  answer = "denied";
  workspaces = { w: {} };
  await render(<BannerPermissionCard />);
  await until(() => text().includes("Know when an agent needs you"));
  await click('[data-testid="banner-permission-allow"]');
  await until(() => text().includes("macOS blocks"));
  expect(opened).toBe(0);
});

domTest("closing the card holds for that state only", import.meta.path, async ({ render, click, until }) => {
  const { BannerPermissionCard } = await import("./BannerPermission");
  permission = "denied";
  workspaces = { w: {} };
  await render(<BannerPermissionCard />);
  await until(() => !!card());
  await click('[data-testid="banner-permission-close"]');
  expect(card()).toBeNull();
  permission = "hidden";
  window.dispatchEvent(new Event("focus"));
  await until(() => text().includes("macOS hides Chauffeur's banners"));
});

domTest("no card before the first workspace, with banners off, nor anywhere but in the Mac app; Settings always says", import.meta.path, async ({ render, until }) => {
  const { BannerPermissionCard, BannerPermissionRow } = await import("./BannerPermission");
  const { useDesktopNotifications } = await import("@/lib/desktopNotifications");
  const row = () => document.querySelector('[data-testid="banner-permission-row"]')?.textContent ?? "";
  permission = "denied";
  await render(<><BannerPermissionCard /><BannerPermissionRow /></>);
  await until(() => row().includes("macOS blocks"));
  expect(card()).toBeNull();
  workspaces = { w: {} };
  useDesktopNotifications.setState({ banners: false });
  await render(<><BannerPermissionCard /><BannerPermissionRow /></>);
  expect(card()).toBeNull();
  permission = "allowed";
  window.dispatchEvent(new Event("focus"));
  await until(() => row().includes("unless a Focus holds them"));
  permission = null;
  window.dispatchEvent(new Event("focus"));
  await until(() => row() === "");
});
