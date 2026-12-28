import { describe, expect, test } from "bun:test";
import { aboutShown, daemonMismatch, updateNote } from "./about";

describe("daemonMismatch", () => {
  test("a daemon of the app's version says nothing", () => {
    expect(daemonMismatch("0.16.0", "0.16.0")).toBeNull();
  });

  test("a daemon not connected yet says nothing", () => {
    expect(daemonMismatch("0.16.0", undefined)).toBeNull();
  });

  test("a daemon of another version is named, with how to restart it", () => {
    expect(daemonMismatch("0.16.0", "0.15.0")).toBe(
      'The daemon runs 0.15.0: restart it to run 0.16.0 ("chauffeur daemon stop", then reopen Chauffeur).',
    );
  });
});

describe("updateNote", () => {
  test("nothing published, or no answer from the daemon, says nothing", () => {
    expect(updateNote(null)).toBeNull();
    expect(updateNote({ current: "0.16.0", available: null, phase: "idle", error: null, releases_url: null })).toBeNull();
  });

  test("a newer version points at the sidebar's update card", () => {
    expect(updateNote({ current: "0.16.0", available: "0.17.0", phase: "idle", error: null, releases_url: null })).toBe(
      "Chauffeur 0.17.0 is available: update it from the card at the foot of the sidebar.",
    );
  });
});

describe("aboutShown", () => {
  const address = (given: Record<string, string>) => `#${new URLSearchParams(given)}`;

  test("a published build says its commit, its day and its release notes", () => {
    const notes = "https://github.com/acme/chauffeur/releases/tag/v1.2.3";
    expect(aboutShown(address({ name: "Chauffeur", version: "1.2.3", build: "1.2.3+0bcd7a5a.20261228090512", notes }))).toEqual({
      name: "Chauffeur", version: "1.2.3", commit: "0bcd7a5a", builtOn: new Date(2026, 11, 28), notes,
    });
  });

  test("a build that knows less says less", () => {
    expect(aboutShown(address({ name: "Chauffeur", version: "1.2.3", build: "1.2.3" }))).toEqual({
      name: "Chauffeur", version: "1.2.3", commit: null, builtOn: null, notes: null,
    });
    // Uncommitted changes, and Linux's builds, which are not dated.
    expect(aboutShown(address({ build: "1.2.3+0bcd7a5.dirty.20261228090512" }))).toMatchObject({ commit: "0bcd7a5", builtOn: new Date(2026, 11, 28) });
    expect(aboutShown(address({ build: "1.2.3+0bcd7a5" }))).toMatchObject({ commit: "0bcd7a5", builtOn: null });
  });

  test("only a web address opens as release notes", () => {
    expect(aboutShown(address({ version: "1.2.3", notes: "file:///etc/passwd" })).notes).toBeNull();
  });
});
