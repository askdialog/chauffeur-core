import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { Attention } from "./attention";
import type { BannerPermission } from "./native";

export type BannerCategory = Attention | "comments";
export type BannerTarget = { workspace: string; chat?: string } | { mention: string };

const defaults = {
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

export const useDesktopNotifications = create(
  persist(() => defaults, { name: "chauffeur.desktopNotifications" }),
);

export function bannerEnabled(category?: BannerCategory) {
  const prefs = useDesktopNotifications.getState();
  return prefs.banners && (!category || prefs[category]);
}
