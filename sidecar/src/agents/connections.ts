// The tools Chauffeur connected once for every agent (docs/adr/one-connection-per-tool.md), as a
// session gets them: for each, an MCP server of the daemon's on 127.0.0.1, with a token of the
// session's own. To the agent it is a server of the user's like any other: its mode, its rules and
// its memory decide what runs, and nothing is allowed ahead. Chauffeur sees to two things:
//
// - The same service never comes twice. The user's own server of it gives its place and its name:
//   all they decided by that name (rules, lists, hooks, skills, what they always allow) holds for
//   the one there now, read by the agent as before. Where that could lose any of it, or add to it,
//   theirs stays and the session goes without Chauffeur's. Their files are only read.
// - A session that only ever reads is asked nothing: the daemon lets no other call through.
//
// What each agent is told, and what of a server it could not carry over, is in its own folder
// (`connections.ts`).

import type { Logger } from "../log.ts";
import type { SessionConnection } from "../protocol.ts";
import { DESIGN_BROWSER } from "./design-browser.ts";
import { CHAUFFEUR_TOOLS } from "./repo-tools.ts";

/** Whether a server is a way to the connection's service, as far as its declaration says: it names the service's host, as its address, in its program's command or anywhere else. */
export function reaches({ replaces }: SessionConnection, declaration: unknown): boolean {
  const said = JSON.stringify(declaration ?? null).toLowerCase();
  return replaces.some((known) => said.includes(new URL(known).host));
}

/** Where a server's declaration says it is: its address, or its program's command line. */
export function placeOf(declaration: unknown): string {
  const { url, command, args } = Object(declaration) as Record<string, unknown>;
  return [url, command, args].flat().filter((word) => typeof word === "string").join(" ");
}

/** The program that speaks to a hosted server, told its address and nothing else. */
const LAUNCHER = /^(npx|bunx|pnpm dlx)( -y)? mcp-remote(@[\w.-]+)? /;
/** What says where a server is and how they signed in to it: both are Chauffeur's to say. */
const REACHED = ["name", "type", "transport", "url", "command", "args", "header authorization", "oauth_resource"];

/**
 * What a declaration says that the connection's server would not. Only what is known to come to the
 * same does: the whole service, at its own address or through that program, and the settings that
 * hold for the one in its place as well (`kept`).
 */
export function limitOf({ replaces }: SessionConnection, declaration: unknown, kept?: RegExp): string | undefined {
  const place = placeOf(declaration).replace(LAUNCHER, "").replace(/\/$/, "");
  const whole = replaces.some((known) => ["", "/mcp", "/sse"].some((path) => place === new URL(known).origin + path));
  if (!whole) return "it is a part of the service, or a way to it of their own";
  const more = settingsOf(declaration).filter((setting) => !REACHED.includes(setting) && !kept?.test(setting));
  return more.length > 0 ? `it sets ${more.join(" and ")}` : undefined;
}

/** What a declaration sets: each key that has a value, and each header (`header x-team`). */
const settingsOf = (declaration: unknown): string[] =>
  Object.entries(Object(declaration) as Record<string, unknown>).flatMap(([key, value]) => {
    const inside = Object.keys(Object(value));
    if (key === "headers" || key === "http_headers") return inside.map((name) => `header ${name.toLowerCase()}`);
    return inside.length > 0 || typeof value === "number" || typeof value === "boolean" ? [key] : [];
  });

/** A server the user has on for a connection's service. */
export interface Theirs {
  /** What the one in its place goes by; none where its name is not a server's to take. */
  name?: string;
  /** Why the one in its place would not be the same to them. */
  unlike?: string;
}

/** A name as agents write it in a tool's: `mcp__my_linear__create_issue`. */
const written = (name: string): string => `${name.replace(/\W/g, "_")}__`;

/** Whether the tools of two servers could be taken for one another: by names that are then one (`my_linear`, `my-linear`), or one the start of the other (`linear`, `linear__archive`). */
const alike = (one: string, other: string): boolean => written(one).startsWith(written(other)) || written(other).startsWith(written(one));

/**
 * The name a connection's server goes by in the session: that of the one the user has on, else
 * Chauffeur's, or one close to it when another server (`taken`) has that. None when theirs stays, which the log explains.
 */
export function nameFor(connection: SessionConnection, theirs: Theirs[], taken: string[], log: Logger): string | undefined {
  const clashes = (name: string) => [CHAUFFEUR_TOOLS, DESIGN_BROWSER, ...taken].some((other) => alike(name, other));
  const [one, another] = theirs;
  const why = another ? "they have several on" : (one?.unlike ?? (one?.name && clashes(one.name) ? "another server has its name" : undefined));
  if (why) {
    log.info(`${connection.id}: the session keeps the user's own server and goes without Chauffeur's: ${why}`);
    return undefined;
  }
  let name = one?.name ?? connection.name;
  for (let n = 2; clashes(name); n++) name = `${connection.name}-${n}`;
  return name;
}

/**
 * What is always allowed of a connection, a tool or a question, as the daemon keeps it for each of the
 * agent's chats: by its id, whatever its server's name in the session, and in words no rule of the
 * agent's has, so that it never allows a server of the user's.
 */
export const keptRule = ({ id }: SessionConnection, what: string): string => `connection:${id}:${what}`;

/** What these rules keep of it. */
export function keptOf(connection: SessionConnection, rules: string[] = []): string[] {
  const start = keptRule(connection, "");
  return rules.filter((rule) => rule.startsWith(start)).map((rule) => rule.slice(start.length));
}

/** `said` without the tokens of the session's connections, wherever an agent or an error quotes one. */
export function withoutTokens<T>(said: T, connections: SessionConnection[]): T {
  const text = typeof said === "string" ? said : JSON.stringify(said);
  const clean = connections.reduce((left, { token }) => left.replaceAll(token, "(hidden)"), text);
  if (clean === text) return said;
  return (typeof said === "string" ? clean : JSON.parse(clean)) as T;
}
