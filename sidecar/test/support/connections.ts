import type { SessionConnection } from "../../src/protocol.ts";

/** Tools connected once for every agent, as the daemon gives them to a session. */
export const LINEAR: SessionConnection = {
  id: "linear",
  name: "chauffeur-linear",
  url: "http://127.0.0.1:41000/linear",
  token: "the-session-token",
  replaces: ["https://mcp.linear.app/mcp"],
};

export const SENTRY: SessionConnection = {
  ...LINEAR,
  id: "sentry",
  name: "chauffeur-sentry",
  url: "http://127.0.0.1:41000/sentry",
  replaces: ["https://mcp.sentry.dev/mcp"],
};

/** In a session that only ever reads: an exploration, a design chat, a review. */
export const LINEAR_READS: SessionConnection = { ...LINEAR, reads_only: true };
