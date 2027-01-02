// The tools Chauffeur connected once for every agent (docs/adr/one-connection-per-tool.md), as a
// session gets them: for each, an MCP server of the daemon's on 127.0.0.1, with a token of the
// session's own. To the agent it is a server of the user's like any other: its mode, its rules and
// its memory decide what runs, and nothing is allowed ahead. Chauffeur sees to two things:
//
// - The same service never comes twice. The user's own server of it, known by its address, gives
//   its place and its name: all they decided by that name (rules, lists, hooks, skills, what they
//   always allow) holds for the one there now, read by the agent as before. Where that would lose
//   any of it, or add to it, theirs stays and the session goes without Chauffeur's. Their files are
//   only read.
// - A session that only ever reads is asked nothing: the daemon lets no other call through.
//
// What each agent is told, and what of a server it could not carry over, is in its own folder
// (`connections.ts`).

import type { Logger } from "../log.ts";
import type { SessionConnection } from "../protocol.ts";
import { DESIGN_BROWSER } from "./design-browser.ts";
import { CHAUFFEUR_TOOLS } from "./repo-tools.ts";

/** Whether `address` is the connection's service: one origin is one service, whatever the path (`/mcp`, `/sse`, `/mcp/my-project`). */
function serves(connection: SessionConnection, address: string): boolean {
  return URL.canParse(address) && connection.replaces.some((known) => new URL(known).origin === new URL(address).origin);
}

/** Where a server's declaration says it is: its address, or its program's command line. */
export function placeOf(declaration: unknown): string {
  const { url, command, args } = (declaration ?? {}) as Record<string, unknown>;
  return [url, command, args].flat().filter((word) => typeof word === "string").join(" ");
}

/** Whether a server is the connection's service: by its address, or the one it hands a program that speaks to it (`npx mcp-remote https://…`). */
export function reaches(connection: SessionConnection, declaration: unknown): boolean {
  return placeOf(declaration).split(/\s+/).some((word) => serves(connection, word));
}

/** The whole of a service, by its address alone or a program told nothing else. */
const WHOLE = /^((?!https?:|--)\S+\s+)*https?:\/\/[^/?\s]+(\/(mcp|sse)?\/?)?$/;

/** What a declaration limits that the connection would not: to a part of the service (`/mcp/my-project`), or by its program's options (`--ignore-tool delete_issue`). */
export const limitOf = (declaration: unknown): string | undefined => (WHOLE.test(placeOf(declaration)) ? undefined : "it is set for a part of the service, or with options of its own");

/** A server the user has on for a connection's service. */
export interface Theirs {
  /** What the one in its place goes by; none where its name is not a server's to take. */
  name?: string;
  /** Why the one in its place would not be the same to them. */
  unlike?: string;
}

/** A name as agents write it in a tool's: two of theirs that differ by less are one (`chauffeur_linear`, `chauffeur-linear`). */
const written = (name: string): string => name.replace(/\W/g, "_");

/**
 * The name a connection's server goes by in the session: that of the one the user has on, else
 * Chauffeur's, or one close to it when another server (`taken`) has that. None when theirs stays, which the log explains.
 */
export function nameFor(connection: SessionConnection, theirs: Theirs[], taken: string[], log: Logger): string | undefined {
  const clashes = (name: string) => [CHAUFFEUR_TOOLS, DESIGN_BROWSER, ...taken].some((other) => written(other) === written(name));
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
