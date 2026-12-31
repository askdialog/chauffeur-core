// Settings › Essentials: what needs the user, then where everything stands, in eight lines at most
// (`lib/essentials.ts`). Its controls are the pages' own.

import { Bell, Code, GitBranch, type LucideIcon, MessageSquare, Moon, Plug, Sparkles, Ticket, WandSparkles } from "lucide-react";
import type { ReactNode } from "react";
import { useDesktopNotifications } from "@/lib/desktopNotifications";
import { agentsSignedOut, agentsText, codeText, connectionsText, type LineId, linesUnder, type Need, needsOf, type Standing } from "@/lib/essentials";
import { phoneLink } from "@/lib/mobileSetup";
import { AGENT_SHORT_NAMES } from "@/lib/models";
import { type PageId, pageName, settingOf } from "@/lib/settings";
import { signIn, useApp } from "@/state/app";
import { allowBanners, useBannerPermission } from "@/state/bannerPermission";
import { Button, cx } from "../ui";
import { DefaultModel } from "./AgentsPage";
import { useForgeAccount } from "./CodePage";
import { useLinearAccount, usePhoneStatus, useSlackStatus } from "./ConnectionsPage";
import { useKeepAwake } from "./MachinePage";
import { HowMuch, useHowMuchText } from "./NotificationsPage";
import { Lines, useSettings } from "./Row";

const NEED_ICONS: Record<Need["id"], LucideIcon> = { agents: Sparkles, code: GitBranch, linear: Ticket, slack: MessageSquare, banners: Bell };

export function Essentials({ go }: { go: (page: PageId) => void }) {
  const { now, open } = useSettings();
  const { workspaces: w, linear } = now.settings;
  const usage = useApp((s) => s.usage);
  const slackSignedOut = useApp((s) => s.slackSignedOut);
  const slack = useSlackStatus();
  const phone = usePhoneStatus();
  const account = useLinearAccount(linear.enabled && (linear.key_saved || linear.key_from_env));
  const permission = useBannerPermission();
  const prefs = useDesktopNotifications();
  const howMuch = useHowMuchText();
  const sleep = useKeepAwake();
  const standing: Standing = {
    usage,
    forge: w.forge,
    forgeAccount: useForgeAccount(w.forge),
    forgeLogin: w.github_login,
    repos: w.default_repos,
    linear: account.answer === "refused" ? "refused" : account.waits ?? (account.answer && "connected"),
    slack: slackSignedOut ? "signed_out" : slack.waits ?? (slack.answer?.identity ? "connected" : null),
    phone: phone.waits ?? (phone.answer && phoneLink(phone.answer)),
    bannersBlocked: prefs.banners && (permission === "denied" || permission === "hidden"),
  };
  const needs = needsOf(standing);
  const acts: Record<Need["id"], ReactNode> = {
    agents: agentsSignedOut(standing).map((agent) => (
      <Button key={agent} variant="primary" onClick={() => void signIn(agent)}>Sign in to {AGENT_SHORT_NAMES[agent]}</Button>
    )),
    code: <Button variant="primary" onClick={() => open("forge-gitlab")}>Connect</Button>,
    linear: <Button variant="primary" onClick={() => open("linear-key")}>Change the key</Button>,
    slack: <Button variant="primary" onClick={() => open("slack-settings")}>Sign in</Button>,
    banners: permission && <Button variant="primary" onClick={() => void allowBanners(permission)}>Open System Settings</Button>,
  };
  const manage = (page: PageId) => <Button onClick={() => go(page)} aria-label={`Manage: ${pageName(page)}`}>Manage</Button>;
  const lines: Record<LineId, ReactNode> = {
    agents: <Stand id="agents" icon={Sparkles} title="Agents" text={agentsText(standing)}>{manage("agents")}</Stand>,
    model: <Stand id="chat-default" icon={WandSparkles} title={settingOf("chat-default").title} text={settingOf("chat-default").hint}><DefaultModel /></Stand>,
    code: <Stand id="code" icon={Code} title="Code" text={codeText(standing)}>{manage("code")}</Stand>,
    connections: <Stand id="connections" icon={Plug} title="Connections" text={connectionsText(standing)}>{manage("connections")}</Stand>,
    notifications: <Stand id="notify-banners" icon={Bell} title="Notifications" text={howMuch}><HowMuch /></Stand>,
    sleep: <Stand id="keep-awake-never" icon={Moon} title={settingOf("keep-awake-never").title} text={settingOf("keep-awake-never").hint} below={sleep.note}>{sleep.control}</Stand>,
  };
  return (
    <div className="space-y-3">
      {needs.length > 0 && (
        <div role="region" aria-label="Needs you" className="divide-y divide-attention/20 rounded-lg border border-attention/40 bg-attention/5" data-testid="needs">
          {needs.map((need) => (
            <Stand key={need.id} id={`need-${need.id}`} icon={NEED_ICONS[need.id]} title={need.title} text={need.text} waits>{acts[need.id]}</Stand>
          ))}
        </div>
      )}
      <Lines>
        {linesUnder(needs).map((line) => <div key={line}>{lines[line]}</div>)}
      </Lines>
    </div>
  );
}

/** One line: how something stands, and what changes it. */
function Stand({ id, icon: Icon, title, text, waits, children, below }: {
  id: string;
  icon: LucideIcon;
  title: string;
  text: string;
  waits?: boolean;
  children?: ReactNode;
  below?: ReactNode;
}) {
  return (
    <div role="group" aria-labelledby={`setting-${id}`} data-line={id}>
      <div className="flex min-h-[58px] items-center gap-3 px-3 py-2">
        <span aria-hidden className={cx("flex h-7 w-7 shrink-0 items-center justify-center rounded-md", waits ? "bg-attention/15 text-attention" : "text-muted")}>
          <Icon size={15} />
        </span>
        <div className="min-w-0 flex-1">
          <div id={`setting-${id}`} className="font-medium text-fg">{title}</div>
          <div id={`setting-${id}-hint`} className="text-[12px] leading-snug text-muted">{text}</div>
        </div>
        <div className="flex max-w-[60%] shrink-0 flex-wrap items-center justify-end gap-2">{children}</div>
      </div>
      {below && <div className="pr-3 pb-3 pl-[52px]">{below}</div>}
    </div>
  );
}
