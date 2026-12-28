import type { ExtensionId, ExtensionInfo } from "@chauffeur/protocol";
import type { Id } from "./shortcuts";
import type { SplitLayout, ViewId } from "./splitLayout";

type ExtensionView = {
  extension: ExtensionId;
  id: string;
  label: string;
  /** A page of the main area, a tab of each workspace, or a view over the whole app. */
  placement: "page" | "workspace" | "global";
  /** The first version of the extension that has it, and the first that no longer does. */
  since?: string;
  before?: string;
  /** What a page is for, and the keys that open it from anywhere. */
  hint?: string;
  shortcut?: Id;
  /** In a composer's "+": a result of this page, and the page itself, to get one. */
  result?: string;
  ask?: string;
};

/**
 * Where each official extension's UI goes. Stable contribution IDs also identify saved pane
 * layouts and keyboard commands; the components themselves come from the installed package.
 */
export const EXTENSION_VIEWS = [
  {
    extension: "database",
    id: "databases",
    label: "Databases",
    placement: "page",
    since: "0.33.0",
    hint: "Ask your databases in your own words, and look at their tables",
    shortcut: "view.database",
    result: "Database result",
    ask: "Ask a database…",
  },
  { extension: "database", id: "database", label: "Database", placement: "workspace", before: "0.33.0" },
  { extension: "office", id: "office", label: "Office", placement: "global" },
  { extension: "linear_map", id: "linear_map", label: "Linear Map", placement: "global" },
  { extension: "linear_map", id: "agent_context", label: "Agent context", placement: "workspace" },
] as const satisfies readonly ExtensionView[];

type PageView = Extract<(typeof EXTENSION_VIEWS)[number], { placement: "page" }>;
export type ExtensionPage = PageView["id"];
export const EXTENSION_PAGES = EXTENSION_VIEWS.filter((view): view is PageView => view.placement === "page");

/**
 * The user wants the extension: enabled, and installed or being installed. A package that is
 * only starting, downloading, missing its files for a moment or failed still counts: its views
 * stay where the user put them and say what is going on, so a saved layout survives an update.
 */
export function extensionEnabled(extensions: ExtensionInfo[] | null, id: ExtensionId): boolean {
  return extensions?.some((extension) => extension.id === id && extension.enabled && extension.package?.desired_installed === true) ?? false;
}

/** Whether `version` comes before `bound`. One not known yet, before a first install, will be the latest. */
function older(version: string | undefined, bound: string): boolean {
  return /^\d/.test(version ?? "") && version!.localeCompare(bound, "en", { numeric: true }) < 0;
}

/** Core's own views always are; an extension's, once the user has it, in the versions that have the view. */
export function viewAvailable(extensions: ExtensionInfo[] | null, view: string): boolean {
  const entry: ExtensionView | undefined = EXTENSION_VIEWS.find((one) => one.id === view);
  if (!entry) return true;
  const version = extensions?.find((extension) => extension.id === entry.extension)?.version;
  return (
    extensionEnabled(extensions, entry.extension) &&
    !(entry.since && older(version, entry.since)) &&
    !(entry.before && !older(version, entry.before))
  );
}

/**
 * Disabled or removed contributions cannot reappear through a saved split or its reopen
 * shortcut. Before the catalogue arrives nothing is known yet: the saved layout stays as it is.
 */
export function availableLayout(extensions: ExtensionInfo[] | null, layout: SplitLayout): SplitLayout {
  if (extensions === null) return layout;
  const side = layout.side && viewAvailable(extensions, layout.side) ? layout.side : null;
  const last: ViewId = viewAvailable(extensions, layout.last) ? layout.last : "terminal";
  return side === layout.side && last === layout.last ? layout : { ...layout, side, last };
}

export type PackageStatus = {
  label: string;
  tone: "neutral" | "accent" | "working" | "attention" | "danger" | "success";
  /** One sentence on what is going on, shown under the extension. */
  detail: string | null;
  /** An operation runs: the buttons that would start another one wait. */
  busy: boolean;
};

/** How the Marketplace shows an extension's package. */
export function packageStatus(extension: ExtensionInfo): PackageStatus {
  const pkg = extension.package;
  if (!pkg) return { label: "Built in", tone: "neutral", detail: null, busy: false };
  const update = pkg.available ? `Version ${pkg.available}` : "A new version";
  if (!pkg.desired_installed) {
    return pkg.phase === "downloading"
      ? { label: "Removing", tone: "working", detail: "Cancelling the download in progress.", busy: true }
      : { label: "Not installed", tone: "neutral", detail: pkg.error, busy: false };
  }
  // A check or update the user started, before (or without) any download: nothing else may start.
  if (pkg.busy && pkg.phase !== "downloading" && pkg.phase !== "starting") {
    return { label: "Checking", tone: "working", detail: pkg.available ? `Getting version ${pkg.available}…` : "Checking for a new version…", busy: true };
  }
  switch (pkg.phase) {
    case "downloading":
      return { label: "Downloading", tone: "working", detail: `Downloading and checking ${pkg.available ? `version ${pkg.available}` : "the extension"}…`, busy: true };
    case "starting":
      return { label: "Starting", tone: "working", detail: "Starting the new version; its views open once it is ready.", busy: true };
    case "waiting":
      // An error beside a staged version: a later check or download failed, the staged one stands.
      return pkg.error
        ? { label: "Update ready", tone: "attention", detail: pkg.error, busy: false }
        : { label: "Update ready", tone: "accent", detail: `${update} is downloaded. It applies once this extension's views are closed, or at the next start.`, busy: false };
    case "failed":
      return { label: "Failed", tone: "danger", detail: pkg.error ?? "The extension could not start.", busy: false };
    case "missing":
      return { label: "Not installed", tone: "attention", detail: pkg.error ?? "Its package is not on this computer yet.", busy: false };
    case "installed":
      if (pkg.error) return { label: "Installed", tone: "attention", detail: pkg.error, busy: false };
      if (pkg.available) return { label: "Update available", tone: "accent", detail: `${update} is available.`, busy: false };
      return { label: "Installed", tone: "success", detail: null, busy: false };
  }
}
