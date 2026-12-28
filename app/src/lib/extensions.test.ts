import { expect, test } from "bun:test";
import type { ExtensionInfo, ExtensionPackageInfo } from "@chauffeur/protocol";
import { availableLayout, extensionEnabled, packageStatus, viewAvailable } from "./extensions";
import { DEFAULT_LAYOUT } from "./splitLayout";

const installed: ExtensionPackageInfo = {
  desired_installed: true,
  installed: true,
  auto_update: true,
  available: null,
  phase: "installed",
  error: null,
  ui: { revision: "r", base_url: "http://127.0.0.1:1/extension-assets/x/r/n/", script: "ui/extension.js", stylesheet: null, assets: "ui/assets" },
  can_restore: false,
  busy: false,
};

const extension = (id: "database" | "office", enabled: boolean, pkg: Partial<ExtensionPackageInfo> | null = {}, version = "1.0.0"): ExtensionInfo => ({
  id,
  name: id === "database" ? "Database" : "Office",
  description: "",
  publisher: "Chauffeur",
  version,
  enabled,
  capabilities: [],
  package: pkg === null ? null : { ...installed, ...pkg },
});

const extensions: ExtensionInfo[] = [extension("database", false), extension("office", true)];

test("Core views remain available before the extension catalogue arrives", () => {
  expect(viewAvailable(null, "chat")).toBe(true);
  expect(viewAvailable(null, "terminal")).toBe(true);
  expect(viewAvailable(null, "databases")).toBe(false);
});

test("only enabled extension contributions can be opened", () => {
  expect(extensionEnabled(extensions, "office")).toBe(true);
  expect(viewAvailable(extensions, "office")).toBe(true);
  expect(viewAvailable(extensions, "databases")).toBe(false);
});

test("a removed extension's views cannot be opened, even enabled", () => {
  expect(viewAvailable([extension("database", true, { desired_installed: false, installed: false, ui: null })], "databases")).toBe(false);
  expect(viewAvailable([extension("database", true, null)], "databases")).toBe(false);
});

test("an extension starting, downloading, missing its files or failed keeps its views", () => {
  for (const phase of ["starting", "downloading", "missing", "failed", "waiting"] as const) {
    expect(viewAvailable([extension("database", true, { phase, installed: phase !== "missing", ui: null })], "databases")).toBe(true);
  }
});

test("an extension that has a page has no tab in the workspaces, and one older than its page keeps its tab", () => {
  const shows = (version: string) => ["databases", "database"].filter((view) => viewAvailable([extension("database", true, {}, version)], view));
  expect(shows("0.32.2")).toEqual(["database"]);
  expect(shows("0.4.0")).toEqual(["database"]);
  expect(shows("0.33.0")).toEqual(["databases"]);
  expect(shows("1.2.0")).toEqual(["databases"]);
  // Not installed yet, its version is not known: the one on its way is the latest.
  expect(shows("—")).toEqual(["databases"]);
});

test("disabling an extension, or updating it to one that has a page, removes its saved side pane and reopen target", () => {
  const layout = { ...DEFAULT_LAYOUT, side: "database", last: "database" } as const;
  const tab = (enabled: boolean, version: string) => [extension("database", enabled, {}, version)];
  for (const left of [tab(false, "0.32.2"), tab(true, "0.33.0")]) {
    const next = availableLayout(left, layout);
    expect(next.side).toBeNull();
    expect(next.last).toBe("terminal");
    expect(next.size).toEqual(layout.size);
  }
  expect(availableLayout(tab(true, "0.32.2"), layout)).toBe(layout);
});

test("a saved layout survives until the catalogue arrives and through an update", () => {
  const layout = { ...DEFAULT_LAYOUT, side: "database", last: "database" } as const;
  expect(availableLayout(null, layout)).toBe(layout);
  expect(availableLayout([extension("database", true, { phase: "starting", ui: null }, "0.32.2")], layout)).toBe(layout);
});

test("the Marketplace says what each package is doing", () => {
  expect(packageStatus(extension("database", true))).toEqual({ label: "Installed", tone: "success", detail: null, busy: false });
  expect(packageStatus(extension("database", true, { available: "1.1.0" }))).toMatchObject({ label: "Update available", detail: "Version 1.1.0 is available." });
  expect(packageStatus(extension("database", true, { phase: "downloading", available: "1.1.0" }))).toMatchObject({ label: "Downloading", busy: true });
  expect(packageStatus(extension("database", true, { phase: "waiting", available: "1.1.0" })).detail).toContain("applies once this extension's views are closed");
  expect(packageStatus(extension("database", true, { phase: "starting" }))).toMatchObject({ busy: true });
  // A failed check or download beside a running engine is an error to read, not a failure.
  expect(packageStatus(extension("database", true, { phase: "waiting", available: "1.2.0", error: "the download failed" }))).toMatchObject({ label: "Update ready", tone: "attention", detail: "the download failed" });
  expect(packageStatus(extension("database", true, { error: "the download failed" }))).toMatchObject({ label: "Installed", tone: "attention" });
  expect(packageStatus(extension("database", true, { phase: "failed", error: "engine exited" }))).toMatchObject({ label: "Failed", tone: "danger", detail: "engine exited" });
  expect(packageStatus(extension("database", true, { error: "1.2.0 needs another Chauffeur version" }))).toMatchObject({ tone: "attention", detail: "1.2.0 needs another Chauffeur version" });
  expect(packageStatus(extension("database", true, { desired_installed: false, installed: false }))).toMatchObject({ label: "Not installed", busy: false });
  expect(packageStatus(extension("database", true, { desired_installed: false, phase: "downloading" }))).toMatchObject({ label: "Removing", busy: true });
});

test("a check or update still running in the daemon keeps the Marketplace's buttons waiting", () => {
  // The call that started it has already answered: only the daemon knows it still runs.
  expect(packageStatus(extension("database", true, { busy: true, available: "0.31.0" }))).toEqual({ label: "Checking", tone: "working", detail: "Getting version 0.31.0…", busy: true });
  expect(packageStatus(extension("database", true, { busy: true }))).toMatchObject({ detail: "Checking for a new version…", busy: true });
  expect(packageStatus(extension("database", true, { busy: true, phase: "downloading", available: "0.31.0" }))).toMatchObject({ label: "Downloading", busy: true });
});
