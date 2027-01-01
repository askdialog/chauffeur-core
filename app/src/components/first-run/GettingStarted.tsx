// "Getting started", after the first conversation opened: what makes Chauffeur more useful, one line
// each, gone once done. Beside the conversation when there is room, else at the foot of the sidebar.
// No tour. Closed, it never comes back (docs/adr/first-launch-in-three-steps.md).

import { Bell, type LucideIcon, Mic, Plug, Repeat, Rocket, Smartphone, X } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { create } from "zustand";
import { useDesktopNotifications } from "@/lib/desktopNotifications";
import { client, designChatShown, mainView, openSettings, showPage, splitOf, useApp } from "@/state/app";
import { allowBanners, useBannerPermission } from "@/state/bannerPermission";
import { downloadDictation, useDictation } from "@/state/dictation";
import { loadFirstRun, setFirstRun, useFirstRun } from "@/state/firstRun";
import { signIn } from "@/state/identity";
import { FootCard } from "../FootCard";
import { Button, IconButton } from "../ui";
import { useAtLeast } from "../useAtLeast";
import { useDictationOffer } from "./DictationOffer";

/** The narrowest a workspace's views are for the card to sit beside a conversation. */
const ROOM = 980;

/** Without `run`, it is under way: `action` is how far. */
type Tip = { id: string; icon: LucideIcon; title: string; detail: string; action: string; run?: () => void };

/** What the daemon says of the lines; null until it did. */
type Links = { phone: boolean; linear: boolean; slack: boolean };

/** The card sits beside the conversation shown, not in the sidebar. */
const useBeside = create<{ beside: boolean }>(() => ({ beside: false }));

export const useTipsShown = (): boolean => useFirstRun((s) => s.state?.phase === "tips");

function close() {
  // Its first line would come back as the sidebar's own card (`BannerPermissionCard`).
  useDesktopNotifications.setState((s) => ({ closedPermission: s.closedPermission ?? "unasked" }));
  void setFirstRun({ tips_closed: true });
}

/** The lines left to do; null until they are known. The last one done closes the card. */
function useTips(): Tip[] | null {
  const paired = useFirstRun((s) => !!s.state?.phone_paired);
  const identity = useApp((s) => s.identity);
  const member = !!identity?.member;
  const settingsOpen = useApp((s) => s.settingsOpen);
  const automated = useApp((s) => Object.keys(s.routines).length > 0);
  const banners = useBannerPermission();
  const dictation = useDictationOffer();
  const dictationRead = useDictation((s) => s.status !== null || s.unread !== null);
  const [links, setLinks] = useState<Links | null>(null);
  useEffect(() => {
    // Read again once the settings close, and when the window comes back from a phone or a browser.
    if (settingsOpen) return;
    let live = true;
    const read = async () => {
      const [mobile, settings, slack] = await Promise.all([
        client.call("mobile.status", {}),
        client.call("settings.get", {}),
        member ? client.call("slack.status", {}) : null,
        loadFirstRun(),
      ]);
      const { enabled, key_saved, key_from_env } = settings.linear;
      if (live) setLinks({ phone: mobile.managed || member, linear: enabled && (key_saved || key_from_env), slack: !!slack?.identity });
    };
    // The card only waits for what it could not read.
    const look = () => void read().catch((error) => console.warn("could not read what is left to set up", error));
    look();
    window.addEventListener("focus", look);
    return () => { live = false; window.removeEventListener("focus", look); };
  }, [settingsOpen, member]);

  const tips: (Tip | false)[] | null = links && dictationRead ? [
    banners === "unasked" && { id: "banners", icon: Bell, title: "Get notified", detail: "When an agent is done, or waits for you.", action: "Turn on", run: () => void allowBanners("unasked") },
    !!dictation && {
      id: "dictation", icon: Mic, title: "Dictate messages",
      ...(dictation.action
        ? { detail: dictation.detail, action: dictation.action, run: () => void downloadDictation() }
        : { detail: dictation.title, action: dictation.percent === undefined ? "…" : `${dictation.percent}%` }),
    },
    links.phone && !paired && {
      id: "phone", icon: Smartphone, title: "Pair your phone", detail: "To answer away from your computer.", action: "Pair",
      run: () => void (async () => { if (identity?.email || (await signIn())) openSettings(true, "mobile"); })(),
    },
    !links.linear && !links.slack && {
      id: "linear", icon: Plug, title: member ? "Connect Linear or Slack" : "Connect Linear", detail: `To start from a ticket${member ? " or a message" : ""}.`, action: "Connect",
      run: () => openSettings(true, "linear"),
    },
    !automated && { id: "automation", icon: Repeat, title: "A first automation", detail: "For instance, sort the morning's tickets.", action: "Choose", run: () => showPage("automations") },
  ] : null;
  const left = tips?.filter((tip) => tip !== false) ?? null;
  const done = left?.length === 0;
  useEffect(() => {
    if (done) close();
  }, [done]);
  return left;
}

/** A workspace's views, with the card beside its conversation while there is room for both. */
export function BesideConversation({ workspace, children }: { workspace: string; children: ReactNode }) {
  const row = useRef<HTMLDivElement>(null);
  const wide = useAtLeast(row, ROOM);
  const alone = useApp((s) => mainView(s, workspace) === "chat" && !splitOf(s, workspace).side && !designChatShown(s, workspace));
  const beside = useTipsShown() && wide && alone;
  useEffect(() => {
    useBeside.setState({ beside });
    return () => useBeside.setState({ beside: false });
  }, [beside]);
  return (
    <div ref={row} className="flex min-h-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col">{children}</div>
      {beside && <Aside />}
    </div>
  );
}

function Aside() {
  const tips = useTips();
  if (!tips?.length) return null;
  return (
    <aside aria-label="Getting started" className="w-[300px] shrink-0 overflow-y-auto pt-4 pr-4" data-testid="getting-started">
      <div className="rounded-[10px] border border-line bg-panel">
        <header className="flex items-center border-b border-line py-1.5 pr-2 pl-3.5">
          <h2 className="flex-1 text-[13px] font-semibold text-fg">Getting started</h2>
          <IconButton title="Close for good" onClick={close}><X size={14} /></IconButton>
        </header>
        <ul className="divide-y divide-line">
          {tips.map(({ id, icon: Icon, title, detail, action, run }) => (
            <li key={id} className="grid grid-cols-[16px_minmax(0,1fr)] gap-2.5 px-3.5 py-2.5" data-tip={id}>
              <Icon size={15} className="mt-0.5 text-muted" />
              <div>
                <div className="text-[13px] font-semibold text-fg">{title}</div>
                <p className="mb-1.5 text-[12.5px] text-muted">{detail}</p>
                {run && <Button size="sm" onClick={run} aria-label={`${action}: ${title}`}>{action}</Button>}
              </div>
            </li>
          ))}
        </ul>
      </div>
    </aside>
  );
}

/** At the foot of the sidebar and on its rail, when it is not beside a conversation: a row a line. */
export function GettingStartedCard() {
  const beside = useBeside((s) => s.beside);
  return useTipsShown() && !beside ? <Card /> : null;
}

function Card() {
  const tips = useTips();
  if (!tips?.length) return null;
  return (
    <FootCard
      id="getting-started-card"
      icon={Rocket}
      tone="accent"
      title="Getting started"
      onClose={close}
      closeTitle="Close for good"
      actions={
        <ul className="mt-1.5 space-y-1">
          {tips.map(({ id, title, detail, action, run }) => (
            <li key={id} className="flex items-center gap-2" title={detail} data-tip={id}>
              <span className="min-w-0 flex-1 text-muted">{title}</span>
              {run ? <Button size="sm" onClick={run} aria-label={`${action}: ${title}`}>{action}</Button> : <span className="text-muted tabular-nums">{action}</span>}
            </li>
          ))}
        </ul>
      }
    />
  );
}
