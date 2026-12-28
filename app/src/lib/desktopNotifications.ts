import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { Attention } from "./attention";
import type { BannerPermission } from "./native";

export type BannerCategory = Attention | "comments";
export type BannerTarget = { workspace: string; chat?: string } | { mention: string };

/** What each is until the user changes it. */
export const DESKTOP_DEFAULTS = {
  banners: true,
  finished: true,
  needs_input: true,
  failed: true,
  comments: true,
  badge: true,
  count: true,
  /** The state of macOS's permission whose card the user closed: another state shows again. */
  closedPermission: null as BannerPermission | null,
};

export type DesktopPrefs = typeof DESKTOP_DEFAULTS;

export const useDesktopNotifications = create(
  persist(() => DESKTOP_DEFAULTS, { name: "chauffeur.desktopNotifications" }),
);

/** The events that notify, and three ready choices of them (docs/adr/settings-in-nine-pages.md). */
export const BANNER_EVENTS = ["needs_input", "failed", "comments", "finished"] as const satisfies readonly BannerCategory[];
export const LEVEL_NAMES = ["calm", "balanced", "everything"] as const;
export type Level = (typeof LEVEL_NAMES)[number];
export const LEVELS: Record<Level, Record<BannerCategory, boolean>> = {
  calm: { needs_input: true, failed: false, comments: false, finished: false },
  balanced: { needs_input: true, failed: true, comments: true, finished: false },
  everything: { needs_input: true, failed: true, comments: true, finished: true },
};

/** The ready choice the preferences amount to: `custom` for any other, `off` when nothing notifies. */
export function levelOf(prefs: DesktopPrefs): Level | "custom" | "off" {
  if (!prefs.banners) return "off";
  return LEVEL_NAMES.find((level) => BANNER_EVENTS.every((event) => LEVELS[level][event] === prefs[event])) ?? "custom";
}

export function bannerEnabled(category?: BannerCategory) {
  const prefs = useDesktopNotifications.getState();
  return prefs.banners && (!category || prefs[category]);
}
