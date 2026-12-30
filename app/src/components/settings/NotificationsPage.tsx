// Settings › Notifications: how much tells the user, and where. The events are this device's own
// preferences (`desktopNotifications.ts`); the sound and the sites' logins, the daemon's settings.

import { Play } from "lucide-react";
import { useEffect, useState } from "react";
import { BANNER_EVENTS, type BannerCategory, LEVEL_NAMES, LEVELS, levelOf, useDesktopNotifications } from "@/lib/desktopNotifications";
import { sendBanner } from "@/lib/native";
import { errorMessage } from "@/lib/rpc";
import { type Badge, BADGE_TEXT, badgeOf, LEVEL_TEXT, settingOf, soundText } from "@/lib/settings";
import { BUILT_IN_SOUNDS } from "@/lib/sounds";
import { playNotificationSound, toast } from "@/state/app";
import { useSharingOffered } from "@/state/identity";
import { useBannerPermission } from "@/state/bannerPermission";
import { BannerPermissionRow } from "../BannerPermission";
import { Button, cx, inputClass } from "../ui";
import { Choice, Line, Lines, named, OpenPanel, Row, Switch, useSettings } from "./Row";

const change = useDesktopNotifications.setState;

/** Calm, Balanced or Everything; what the user chose apart from them says so. On its page and in Essentials. */
export function HowMuch() {
  const level = levelOf(useDesktopNotifications());
  return (
    <div className="flex rounded-md border border-line-strong bg-panel p-0.5" role="group" {...named("notify-banners")} data-testid="notify-banners">
      {LEVEL_NAMES.map((name) => (
        <button key={name} type="button" aria-pressed={level === name} onClick={() => change({ banners: true, ...LEVELS[name] })} data-testid={`level-${name}`}
          className={cx("h-6 rounded px-2 text-[12px]", level === name ? "bg-hover text-fg" : "text-muted hover:text-fg")}>
          {LEVEL_TEXT[name].name}
        </button>
      ))}
      {(level === "custom" || level === "off") && <span className="flex h-6 items-center rounded bg-hover px-2 text-[12px] text-fg">{LEVEL_TEXT[level].name}</span>}
    </div>
  );
}

/** When the user is told, in a sentence. Nobody writes to them without a share service. */
export function useHowMuchText(): string {
  const level = levelOf(useDesktopNotifications());
  const canShare = useSharingOffered();
  return level === "balanced" && !canShare ? "When an agent waits for you or fails." : LEVEL_TEXT[level].hint;
}

function WhenToTell() {
  const prefs = useDesktopNotifications();
  const permission = useBannerPermission();
  const { apart } = useSettings();
  return (
    <Row id="notify-banners" hint={useHowMuchText()} below={!apart && prefs.banners && permission && <BannerPermissionRow />}>
      <HowMuch />
    </Row>
  );
}

function Sound() {
  const { now, update } = useSettings();
  const { sound, sound_error } = now.settings.notifications;
  const custom = sound !== "" && !BUILT_IN_SOUNDS[sound];
  const [file, setFile] = useState<boolean>(custom);
  const [path, setPath] = useState(custom ? sound : "");
  const [playError, setPlayError] = useState<string | null>(null);
  useEffect(() => {
    setFile(custom);
    if (custom) setPath(sound);
  }, [sound, custom]);
  const play = async (name: string) => {
    setPlayError(null);
    try {
      await playNotificationSound(name);
    } catch (error) {
      setPlayError(errorMessage(error));
    }
  };
  const pick = (name: string) => {
    setPlayError(null);
    setFile(name === "file");
    if (name !== "file") void update({ notifications: { sound: name } }).then((saved) => saved && name && void play(name));
  };
  const savePath = () => {
    if (path.trim() && path.trim() !== sound) void update({ notifications: { sound: path.trim() } });
  };
  const problem = sound_error ?? playError;
  return (
    <Row id="sound-choice" below={(file || problem) && (
      <>
        {file && (
          <input value={path} placeholder="~/Music/jingle.mp3" aria-label="Sound file" onChange={(event) => setPath(event.target.value)} onBlur={savePath}
            onKeyDown={(event) => event.key === "Enter" && savePath()} className={inputClass} data-testid="sound-file" />
        )}
        {file && !problem && <p className="text-[12px] text-muted">MP3, WAV, AIFF, M4A, OGG or FLAC, at most 5 MB.</p>}
        {problem && <p role="alert" className="text-[12px] text-danger selectable">{problem}</p>}
      </>
    )}>
      {sound && <Button onClick={() => void play(sound)} aria-label="Play the sound" data-testid="sound-play"><Play size={12} /></Button>}
      <Choice id="sound-choice" title={settingOf("sound-choice").title} value={file ? "file" : sound} choices={["", ...Object.keys(BUILT_IN_SOUNDS), "file"]}
        text={(name) => (name === "file" ? "A file of yours…" : soundText(name))} width={180} onChange={pick} />
    </Row>
  );
}

function DockBadge() {
  const badge = badgeOf(useDesktopNotifications());
  const choices: Badge[] = ["number", "dot", "none"];
  return (
    <Row id="notify-badge">
      <Choice id="notify-badge" title={settingOf("notify-badge").title} value={badge} choices={choices} text={(name) => BADGE_TEXT[name]} width={150}
        onChange={(name) => change(name === "none" ? { badge: false } : { badge: true, count: name === "number" })} />
    </Row>
  );
}

function SiteLogins() {
  const { now, update } = useSettings();
  return (
    <Row id="notify-sessions">
      <Switch id="notify-sessions" on={now.settings.notifications.sessions} onChange={(sessions) => void update({ notifications: { sessions } })} />
    </Row>
  );
}

const EVENTS: Record<BannerCategory, [title: string, hint: string]> = {
  needs_input: ["Questions and approvals", "An agent needs an answer or your permission."],
  failed: ["Errors", "A turn or an automation failed."],
  comments: ["Mentions and comments", "Someone mentioned you or commented on what you shared."],
  finished: ["Finished work", "An agent ended its turn."],
};

/** Mentions and comments come from shares only. */
function useEvents(): readonly BannerCategory[] {
  const canShare = useSharingOffered();
  return canShare ? BANNER_EVENTS : BANNER_EVENTS.filter((event) => event !== "comments");
}

function ByEvent() {
  const prefs = useDesktopNotifications();
  const events = useEvents();
  const on = prefs.banners ? events.filter((event) => prefs[event]).length : 0;
  return (
    <Row id="notify-kinds" hint={events.includes("comments") ? undefined : "Questions, errors, finished work."}>
      <OpenPanel id="notify-kinds">{`${on} of ${events.length}`}</OpenPanel>
    </Row>
  );
}

function ByEventPanel() {
  const prefs = useDesktopNotifications();
  const events = useEvents();
  const [testing, setTesting] = useState(false);
  const test = async () => {
    setTesting(true);
    try {
      await sendBanner("Chauffeur", "Your notifications are working.");
    } catch (error) {
      toast(errorMessage(error), "error");
    } finally {
      setTesting(false);
    }
  };
  return (
    <div className="space-y-3">
      <Lines>
        <Line id="show-notifications" title="Show notifications" hint="About what happens outside the conversation in view, on this device only.">
          <Switch id="show-notifications" on={prefs.banners} onChange={(banners) => change({ banners })} />
        </Line>
        {events.map((event) => (
          <Line key={event} id={`notify-${event}`} title={EVENTS[event][0]} hint={EVENTS[event][1]}>
            <Switch id={`notify-${event}`} on={prefs[event]} disabled={!prefs.banners} onChange={(on) => change({ [event]: on })} />
          </Line>
        ))}
      </Lines>
      <Button disabled={!prefs.banners} busy={testing} onClick={() => void test()}>Send a test</Button>
    </div>
  );
}

export const notificationsRows = {
  "notify-banners": WhenToTell,
  "sound-choice": Sound,
  "notify-badge": DockBadge,
  "notify-sessions": SiteLogins,
  "notify-kinds": ByEvent,
};

export const notificationsPanels = { "notify-kinds": ByEventPanel };
