// Whether macOS shows Chauffeur's banners, for the sidebar's card and Settings › Notifications.
// It changes in System Settings only: read when one of them shows and when the window comes back.

import { useEffect } from "react";
import { create } from "zustand";
import { type BannerPermission, bannerPermission, openBannerSettings } from "@/lib/native";
import { errorMessage } from "@/lib/rpc";
import { toast } from "./toasts";

const usePermission = create<{ permission: BannerPermission | null }>(() => ({ permission: null }));

async function read(ask = false) {
  try {
    usePermission.setState({ permission: await bannerPermission(ask) });
  } catch (error) {
    // The card and the row keep their last state; the next look asks again.
    console.warn("could not read the notification permission", error);
  }
}

/** Null while unknown, and anywhere but in the installed Mac app. */
export function useBannerPermission(): BannerPermission | null {
  useEffect(() => {
    const look = () => void read();
    look();
    window.addEventListener("focus", look);
    return () => window.removeEventListener("focus", look);
  }, []);
  return usePermission((s) => s.permission);
}

/** macOS puts its question once; past it, only System Settings changes the answer. */
export async function allowBanners(permission: BannerPermission): Promise<void> {
  if (permission === "unasked") return read(true);
  try {
    await openBannerSettings();
  } catch (error) {
    toast(`Could not open System Settings: ${errorMessage(error)}`, "error");
  }
}
