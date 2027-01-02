// The tools Chauffeur connected once for every agent (docs/adr/one-connection-per-tool.md), as a
// session gets them: for each, an MCP server of the daemon's on 127.0.0.1, with a token of the
// session's own. To the agent it is a server of the user's like any other: its mode, its rules and
// its memory decide what runs, and nothing is allowed ahead. Chauffeur sees to two things:
//
// - The same service never comes twice. The user's own server of it, whatever its name, is left out
//   of the session by its address, and what they had decided for that one (allowed, asked, refused)
//   holds for the one in its place. Their files are only read.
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
 * Those of the user's servers of one service they use. One refused whole was turned off: while
 * another was in use, its refusal says nothing of the one in their place.
 */
export function inUse<Server extends Pick<Decisions, "deny">>(servers: Server[]): Server[] {
  const on = servers.filter(({ deny }) => !deny.includes("*"));
  return on.length > 0 ? on : servers;
}

/** What they decided for each of their servers of one service, as decisions for the one in their place. */
export function decidedFor(servers: Decisions[]): Decisions {
  const used = inUse(servers);
  const all = (kind: keyof Decisions) => [...new Set(used.flatMap((server) => server[kind]))];
  return { allow: all("allow"), ask: all("ask"), deny: all("deny") };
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
