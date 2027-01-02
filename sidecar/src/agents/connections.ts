// The tools Chauffeur connected once for every agent (docs/adr/one-connection-per-tool.md), as a
// session gets them: for each, an MCP server of the daemon's on 127.0.0.1, with a token of the
// session's own. To the agent it is a server of the user's like any other: its mode, its rules and
// its memory decide what runs, and nothing is allowed ahead. Chauffeur sees to two things:
//
// - The same service never comes twice. The user's own server of it, whatever its name, is left out
//   of the session by its address, and what they had decided for that one (allowed, asked, refused)
//   holds for the one in its place. Of several, those they use count: refused by one, a tool is
//   refused; else asked by one, it is asked. Their files are only read.
// - A session that only ever reads is asked nothing: the daemon lets no other call through.
//
// What each agent is told, and how its rules read, is in its own folder (`connections.ts`).

import type { SessionConnection } from "../protocol.ts";

/** Whether `address` is the connection's service: one origin is one service, whatever the path (`/mcp`, `/sse`, `/mcp/my-project`). */
function serves(connection: SessionConnection, address: string): boolean {
  return URL.canParse(address) && connection.replaces.some((known) => new URL(known).origin === new URL(address).origin);
}

/**
 * The connection in the place of one of the user's servers, as their settings declare it: by its
 * address, or the one it hands a program that speaks to it (`npx mcp-remote https://…`).
 */
export function inPlaceOf(connections: SessionConnection[], declaration: unknown): SessionConnection | undefined {
  const { url, command, args } = (declaration ?? {}) as Record<string, unknown>;
  const words = [url, command, args].flat().flatMap((word) => (typeof word === "string" ? word.split(/\s+/) : []));
  return connections.find((connection) => words.some((word) => serves(connection, word)));
}

/** What the user decided for a server's tools, as patterns of their names: `create_issue`, `get_*`, `*` for all of them. */
export type Decisions = Record<"allow" | "ask" | "deny", string[]>;

/**
 * Those of the user's servers of one service they use: one that is off (`on`), or brought by a plugin
 * that is, decides nothing. One refused whole is as good as off while they use another.
 */
export function inUse<Server extends Pick<Decisions, "deny"> & { on: boolean }>(servers: Server[]): Server[] {
  const on = servers.filter((server) => server.on);
  const open = on.filter(({ deny }) => !deny.includes("*"));
  return open.length > 0 ? open : on;
}

/** What they decided for several servers, as decisions for the one in their place. */
export function together(servers: Decisions[]): Decisions {
  const all = (kind: keyof Decisions) => [...new Set(servers.flatMap((server) => server[kind]))];
  return { allow: all("allow"), ask: all("ask"), deny: all("deny") };
}

/** The name a connection's server goes by when none of the user's gives it its own: another of theirs may have it. */
export function freeName(name: string, taken: string[]): string {
  let free = name;
  for (let n = 2; taken.includes(free); n++) free = `${name}-${n}`;
  return free;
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

/** What is left of a pattern once it has read `text`, in every way it can: none when it cannot. */
export function leftOf(pattern: string, text: string): string[] {
  let ways = new Set([0]);
  for (const letter of text) {
    const next = new Set<number>();
    for (let at of ways) {
      for (; pattern[at] === "*"; at++) next.add(at);
      if (pattern[at] === letter) next.add(at + 1);
    }
    ways = next;
  }
  return [...ways].map((at) => pattern.slice(at)).filter(Boolean);
}

/** `said` without the tokens of the session's connections, wherever an agent or an error quotes one. */
export function withoutTokens<T>(said: T, connections: SessionConnection[]): T {
  const text = typeof said === "string" ? said : JSON.stringify(said);
  const clean = connections.reduce((left, { token }) => left.replaceAll(token, "(hidden)"), text);
  if (clean === text) return said;
  return (typeof said === "string" ? clean : JSON.parse(clean)) as T;
}
