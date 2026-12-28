import { describe, expect, test } from "bun:test";
import type { LoginSessionInfo } from "@chauffeur/protocol";
import { sessionStateText } from "./sessions";

const base: LoginSessionInfo = {
  name: "aws",
  label: "AWS SSO (staging)",
  repo: "app",
  state: "holds",
  expires_at: null,
  checked_at: null,
  logging_in: false,
  remote_login: false,
};
const now = new Date(2026, 10, 18, 10, 0);
const hour = (at: Date) => `${at.getHours()}:${String(at.getMinutes()).padStart(2, "0")}`;
const text = (session: Partial<LoginSessionInfo>) => sessionStateText({ ...base, ...session }, now, hour);

describe("sessionStateText", () => {
  test("says until when a session holds, with the day when it is not today", () => {
    expect(text({ expires_at: new Date(2026, 10, 18, 18, 20).toISOString() })).toBe("signed in until 18:20");
    expect(text({ expires_at: new Date(2026, 10, 19, 9, 0).toISOString() })).toBe("signed in until tomorrow at 9:00");
    expect(text({ expires_at: new Date(2026, 10, 23, 9, 0).toISOString() })).toBe("signed in until Monday at 9:00");
    expect(text({})).toBe("signed in");
  });

  test("says a running login over the state it replaces", () => {
    expect(text({ state: "expired", logging_in: true })).toBe("login running…");
    expect(text({ state: "expired" })).toBe("signed out");
    expect(text({ state: "unchecked" })).toBe("not checked yet");
  });
});
