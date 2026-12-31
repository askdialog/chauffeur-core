// What Settings › Essentials says (docs/adr/settings-in-nine-pages.md): what needs the user first,
// then where each thing stands, in eight lines at most.

import type { AgentKind, AgentUsage, Forge, GithubStatus } from "@chauffeur/protocol";
import { isLost } from "./connectors";
import { forgeName } from "./forge";
import { AGENT_SHORT_NAMES } from "./models";

export type ForgeAccount = Pick<GithubStatus, "account" | "unanswered">;

/** Connected, or not known: still asked, or it does not answer. Null when there is none. */
export type Link = "connected" | "asking" | "silent" | null;

/** What the lines are about; null, or absent, while it is not known. */
export interface Standing {
  usage: AgentUsage[] | null;
  forge: Forge;
  forgeAccount: ForgeAccount | null;
  /** The account the forge had before, when it has none now. */
  forgeLogin: string | null;
  repos: string[];
  linear: Link | "refused";
  slack: Link | "signed_out";
  /** Whether a phone is connected now, or paired and able to be. */
  phone: Link | "paired";
  /** macOS keeps from the user the notifications they asked for. */
  bannersBlocked: boolean;
}

export const LINES = ["agents", "model", "code", "connections", "notifications", "sleep"] as const;
export type LineId = (typeof LINES)[number];

/** Something that waits for the user, and the line it takes the place of when they are many. */
export type Need = { id: "agents" | "code" | "linear" | "slack" | "banners"; line: LineId; title: string; text: string };

/** As the sidebar's foot tells them. */
export const agentsSignedOut = ({ usage }: Pick<Standing, "usage">): AgentKind[] =>
  (usage ?? []).filter(isLost).map(({ agent }) => agent);
const names = (agents: AgentKind[]) => agents.map((agent) => AGENT_SHORT_NAMES[agent]);

/** "Claude", "Claude and Codex", "Claude, Codex and Vibe". */
export function together(things: string[]): string {
  return things.length < 2 ? (things[0] ?? "") : `${things.slice(0, -1).join(", ")} and ${things.at(-1)}`;
}
const are = (things: string[]) => (things.length === 1 ? "is" : "are");
/** "Claude is connected. Linear and Slack do not answer."; nothing of what there is none of. */
function standText(connected: string[], silent: string[]): string {
  const said = [
    connected.length && `${together(connected)} ${are(connected)} connected.`,
    silent.length && `${together(silent)} ${silent.length === 1 ? "does" : "do"} not answer.`,
  ];
  return said.filter((text) => text !== 0).map((text) => text.charAt(0).toUpperCase() + text.slice(1)).join(" ");
}

export function needsOf(standing: Standing): Need[] {
  const { forge, forgeAccount, forgeLogin, linear, slack, bannersBlocked } = standing;
  const out = names(agentsSignedOut(standing));
  const needs: (Need | false)[] = [
    out.length > 0 && {
      id: "agents",
      line: "agents",
      title: `${together(out)} ${are(out)} signed out`,
      text: `${out.length > 1 ? "Their" : "Its"} chats cannot run until you sign in again.`,
    },
    // Never connected, it is a choice: who works on local repos needs none.
    !!forgeAccount && !forgeAccount.account && !forgeAccount.unanswered && !!forgeLogin && {
      id: "code",
      line: "code",
      title: `${forgeName(forge)} is disconnected`,
      text: "Your repos and their pull requests no longer update.",
    },
    linear === "refused" && { id: "linear", line: "connections", title: "Linear refuses your key", text: "Your tickets no longer update." },
    slack === "signed_out" && { id: "slack", line: "connections", title: "Slack is signed out", text: "Its messages no longer reach this computer." },
    bannersBlocked && { id: "banners", line: "notifications", title: "macOS hides Chauffeur's notifications", text: "Nothing tells you that an agent waits." },
  ];
  return needs.filter((need) => need !== false);
}

/** The lines under what needs the user: all of them, or those it does not already speak of when it is long. */
export function linesUnder(needs: Need[]): LineId[] {
  if (needs.length <= 8 - LINES.length) return [...LINES];
  return LINES.filter((line) => !needs.some((need) => need.line === line));
}

export function agentsText({ usage }: Standing): string {
  if (!usage) return "Asking them…";
  const those = (is: (one: AgentUsage) => boolean) => names(usage.filter(is).map(({ agent }) => agent));
  // One that is not on this machine is unknown too, without an error.
  return standText(those(({ account }) => account === "signed_in"), those(({ account, error }) => account === "unknown" && !!error)) || "None is connected.";
}

export const forgeText = (forge: Forge, { account, unanswered }: ForgeAccount): string =>
  `${forgeName(forge)} ${account ? "is connected" : unanswered ? "does not answer" : "is not connected"}`;

export function codeText({ forge, forgeAccount, repos }: Standing): string {
  const shown = repos.length > 3 ? [...repos.slice(0, 2), `${repos.length - 2} more`] : repos;
  return [forgeAccount && `${forgeText(forge, forgeAccount)}.`, repos.length ? `Each workspace starts with ${together(shown)}.` : "No repo is added by default."].filter(Boolean).join(" ");
}

export function connectionsText({ linear, slack, phone }: Standing): string {
  const links = [[linear, "Linear"], [slack, "Slack"], [phone, phone === "silent" ? "phone access" : "your phone"]] as const;
  const those = (is: Link) => links.filter(([link]) => link === is).map(([, name]) => name);
  const said = [standText(those("connected"), those("silent")), phone === "paired" && "Your phone is paired."].filter(Boolean).join(" ");
  return said || (those("asking").length ? "Asking them…" : "Nothing is connected yet.");
}
