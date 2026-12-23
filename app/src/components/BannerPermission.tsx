// macOS decides whether Chauffeur's banners show, whatever Chauffeur's own switches say: a card at
// the foot of the sidebar and a row in Settings › Notifications tell when it does not, and how to
// change it (docs/adr/banners-say-the-last-message.md).

import { BellOff, Check, X } from "lucide-react";
import { useDesktopNotifications } from "@/lib/desktopNotifications";
import type { BannerPermission } from "@/lib/native";
import { useApp } from "@/state/app";
import { allowBanners, useBannerPermission } from "@/state/bannerPermission";
import { Button, IconButton } from "./ui";

const BLOCKED: Record<Exclude<BannerPermission, "allowed">, { title: string; detail: string; action: string }> = {
  unasked: {
    title: "Know when an agent needs you",
    detail: "macOS asks once whether Chauffeur may send notifications.",
    action: "Allow notifications",
  },
  denied: {
    title: "macOS blocks Chauffeur's notifications",
    detail: "Turn on Allow notifications for Chauffeur in System Settings.",
    action: "Open System Settings",
  },
  hidden: {
    title: "macOS hides Chauffeur's banners",
    detail: "They only reach Notification Center. Show them on the desktop in System Settings.",
    action: "Open System Settings",
  },
};

export function BannerPermissionCard() {
  const permission = useBannerPermission();
  const { banners, closedPermission } = useDesktopNotifications();
  // Nothing can notify before the first workspace.
  const started = useApp((s) => Object.keys(s.workspaces).length > 0);
  if (!started || !banners || !permission || permission === "allowed" || permission === closedPermission) return null;
  const { title, detail, action } = BLOCKED[permission];
  return (
    <div className="mx-2 mb-2 shrink-0 rounded-lg border border-line bg-raised p-2.5 text-[12px] shadow-sm" data-testid="banner-permission">
      <div className="flex items-start gap-2">
        <BellOff size={14} className="mt-px shrink-0 text-attention" />
        <div className="min-w-0 flex-1">
          <div className="font-medium text-fg">{title}</div>
          <div className="mt-0.5 text-muted">{detail}</div>
          <Button size="sm" className="mt-2" onClick={() => void allowBanners(permission)} data-testid="banner-permission-allow">
            {action}
          </Button>
        </div>
        <IconButton title="Close" onClick={() => useDesktopNotifications.setState({ closedPermission: permission })} data-testid="banner-permission-close">
          <X size={12} />
        </IconButton>
      </div>
    </div>
  );
}

/** Settings › Notifications: always there in the Mac app, with the way out when macOS is in the way. */
export function BannerPermissionRow() {
  const permission = useBannerPermission();
  if (!permission) return null;
  if (permission === "allowed") {
    return (
      <p className="flex items-center gap-1.5 text-[12px] text-muted" data-testid="banner-permission-row">
        <Check size={13} className="text-success" /> macOS shows Chauffeur's banners, unless a Focus holds them.
      </p>
    );
  }
  const { title, detail, action } = BLOCKED[permission];
  return (
    <div className="flex items-center justify-between gap-3 rounded-md border border-line bg-raised px-3 py-2" data-testid="banner-permission-row">
      <div className="min-w-0 text-[12px]">
        <p className="flex items-center gap-1.5 text-[12.5px] text-fg"><BellOff size={13} className="shrink-0 text-attention" /> {title}</p>
        <p className="mt-0.5 text-muted">{detail}</p>
      </div>
      <Button size="sm" onClick={() => void allowBanners(permission)}>{action}</Button>
    </div>
  );
}
