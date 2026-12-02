import { afterEach, expect, test } from "bun:test";
import { createDispatcher } from "../src/dispatch.ts";
import { createLogger, setLogLevel } from "../src/log.ts";
import type { SessionManager } from "../src/sessions.ts";

afterEach(() => setLogLevel("info"));

test("the daemon switches every logger's level at runtime with sidecar.set_log_level", async () => {
  const lines: string[] = [];
  const log = createLogger("sidecar", undefined, (line) => lines.push(line)).child("codex");
  const dispatch = createDispatcher({} as SessionManager, {});
  log.debug("hidden");
  expect(await dispatch("sidecar.set_log_level", { level: "debug" })).toEqual({});
  log.debug("shown");
  await dispatch("sidecar.set_log_level", { level: "info" });
  log.debug("hidden again");
  expect(lines.map((l) => l.trim().split(" ").slice(2).join(" "))).toEqual(["[sidecar:codex] shown"]);
  expect(() => dispatch("sidecar.set_log_level", { level: "loud" })).toThrow("level must be one of debug, info, warn, error");
});

test("a logger given its own level keeps it", () => {
  const lines: string[] = [];
  const log = createLogger("test", "warn", (line) => lines.push(line));
  setLogLevel("debug");
  log.info("hidden");
  log.warn("shown");
  expect(lines).toHaveLength(1);
});
