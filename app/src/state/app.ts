// App-wide state: the daemon connection, the workspaces and chats (kept live by a registry
// subscription), the selection. Unread markers live in the daemon (`WorkspaceInfo.unread`).

import type {
  Appearance,
  AppSettings,
  AgentKind,
  AgentModels,
  AgentUsage,
  ChatInfo,
  DailyReviewSettings,
  InboxLater,
  EventEnvelope,
  ExtensionInfo,
  IdentityState,
  KeyboardSettings,
  LoadoutEntry,
  PermissionMode,
  RepoInfo,
  ReviewsInfo,
  RoutineCreateByHandParams,
  RoutineFindInfo,
  RoutineFindParams,
  RoutineInfo,
  RoutineSuggestion,
  SectionInfo,
  SlashCommand,
  TicketRef,
  Tool,
  TransferInfo,
  WorkerInfo,
  WorkspaceInfo,
  DesignShareState,
  CommentsDigest,
  Mentioned,
  MemoryWarning,
  ShareConnection,
} from "@chauffeur/protocol";
import { ErrorCode } from "@chauffeur/protocol";
import { create } from "zustand";
import { availableLayout, type ExtensionPage, viewAvailable } from "@/lib/extensions";
import { SIGN_IN_BANNER_KEY, visibleExtensions } from "@/lib/members";
import { type Attention, attentionText, chatAttention, notificationAttention, onlySessionRequests, RUN_ENDS } from "@/lib/attention";
import {
  type AwaitedServer,
  awaitedAfterReload,
  loginCommand,
  mcpLoginCommand,
  mcpStatusText,
  newlyNeeded,
  reloadSummary,
  settledServers,
  signedOutSince,
} from "@/lib/connectors";
import { openChats, shownChat, withoutChat } from "@/lib/chatTabs";
import { drafts } from "@/lib/drafts";
import { basename, buildIndex, type FileIndex, filesEndingWith, type RevealTarget } from "@/lib/files";
import { workspaceName } from "@/lib/format";
import { standingWarning, warningNotification } from "@/lib/memoryGuard";
import { hourly, stillOn, workerCopy } from "@/lib/workers";
import { appendDraft, type PageScreen } from "@/lib/designHandoff";
import type { PendingImage } from "@/lib/images";
import { AGENT_SHORT_NAMES, AGENT_NAMES, effectiveLoadout, initialChoice, type ModelChoice } from "@/lib/models";
import { bannerText } from "@/lib/bannerText";
import { dockLabel, groupOf, inboxCount, inboxOf, isBack, remindedOf } from "@/lib/inbox";
import { bannerEnabled, useDesktopNotifications, type BannerTarget } from "@/lib/desktopNotifications";
import { listenForBanners, macDesktop, setDockLabel, notify, openExternal, resolveConnection, setAppZoom, setMenuKeys, setTrayAttention, windowFocused } from "@/lib/native";
import { stepZoom, storedZoom, ZOOM_KEY } from "@/lib/appZoom";
import { storedWorkspaceColors, withWorkspaceColor, type WorkspaceColor, type WorkspaceColors } from "@/lib/workspaceColors";
import { clampSidebarWidth, SIDEBAR_WIDTH_KEY, storedSidebarWidth } from "@/lib/sidebarWidth";
import { inBrowserOffice } from "@/lib/browserOffice";
import { readClock } from "@/lib/clock";
import { applyFonts } from "@/lib/fonts";
import { placeOf } from "@/lib/settings";
import { setOverrides } from "@/lib/shortcuts";
import { applyPalette } from "@/lib/palette";
import { forgetSoundFile, playSound, unlockAudio } from "@/lib/sounds";
import { endedNotification, stillIdle, transferCopy } from "@/lib/transfer";
import { digestText, mentionText } from "@/lib/mentions";
import { canStep, EMPTY_NAV, step, visit, type NavHistory } from "@/lib/navHistory";
import { filedAsRoutine, routineOfWorkspace } from "@/lib/routines";
import { followWindowCover } from "@/lib/windowCover";
import { shownWorkspace, workspaceInFront } from "@/lib/workspaceInFront";
import { SnapshotGate } from "@/lib/reviews";
import { isReviewConversation, neighbourOf, orderedWorkspaces } from "@/lib/workspaceOrder";
import type { DesignOption } from "@/lib/designs";
import type { LinkedTicket, RepoChoice } from "@/lib/newWorkspace";
import type { SectionChoice } from "@/lib/newWorkspaceSection";
import { mergeRepos } from "@/lib/repoPicker";
import type { ResultCard } from "@/lib/resultCard";
import { DEFAULT_LAYOUT, defaultMain, LAYOUTS_KEY, panes, parseLayouts, serializeLayouts, showView, type SplitLayout, type ViewId } from "@/lib/splitLayout";
import { turnStart } from "@/lib/workspaceTasks";

export { neighbourOf, orderedWorkspaces };
import { type ConnectionState, DaemonClient, errorMessage, hasCode } from "@/lib/rpc";
import { installErrorReports, rememberFailure, setErrorReports } from "./errorReports";
import { toast } from "./toasts";

// The connection and the store are singletons: an edit reaching this module reloads the page
// rather than leaving a second, unstarted client behind (development only).
import.meta.hot?.accept(() => location.reload());

export { dismissToast, toast } from "./toasts";

export const client = new DaemonClient({
  resolve: resolveConnection,
  clientName: "chauffeur-app 1.1.0",
  onCallError: rememberFailure,
});
installErrorReports(client);

export type Tab = ViewId;

export type FileIndexState = { index: FileIndex | null; loading: boolean; error: string | null; at: number };

/** What the Files tab is asked to do next; `nonce` tells two identical requests apart. */
export type FilesRequest =
  | { kind: "open"; path: string; line: number | null; nonce: number }
  | { kind: "goto"; nonce: number }
  | { kind: "search"; nonce: number };

export type SlashCommandList = { commands: SlashCommand[]; loading: boolean; error: string | null; at: number };

export type AppState = {
  connection: ConnectionState;
  workspaces: Record<string, WorkspaceInfo>;
  workspacesLoaded: boolean;
  /** The sidebar's sections, in order (kept by the daemon). */
  sections: SectionInfo[];
  /** The routines, by id (docs/adr/routines.md). */
  routines: Record<string, RoutineInfo>;
  /** Find routines: its analysis under way and the suggestions waiting (docs/adr/find-routines.md). */
  routineFind: RoutineFindInfo | null;
  /** Find routines' dialog is open. */
  findRoutinesShown: boolean;
  /** The dialog that makes a routine by hand is open (docs/adr/routines-by-hand.md), on this description. */
  newRoutineShown: boolean;
  newRoutinePrefill: string;
  chats: Record<string, ChatInfo>;
  /** When each chat at work began its turn, for those seen starting it (`turnStart`). */
  turnsStarted: Record<string, string>;
  selectedId: string | null;
  /** The workspace selected, marked unread by the user: it stays so until it is chosen again. */
  keptUnread: string | null;
  /** The workspaces shown before and after the selected one, for the back and forward arrows. */
  nav: NavHistory;
  /** Selected chat per workspace. */
  selectedChat: Record<string, string>;
  /**
   * A delegated chat that Chauffeur closed, its task answered, while the user was on it: it keeps
   * its tab until they look at something else.
   */
  heldTab: string | null;
  /** The main pane's view per workspace. */
  tab: Record<string, Tab>;
  /** The workspace view's split per workspace (kept across restarts). */
  split: Record<string, SplitLayout>;
  /** The split waits while the view area is too small for it. */
  splitNarrow: Record<string, boolean>;
  /** Bumped to focus a workspace's side pane. */
  splitFocus: Record<string, number>;
  createOpen: boolean;
  createWorkspaceShare: string;
  createPrefill: string;
  /** Repos a caller chose for the next "New workspace" (`prefillCreate`), read once by the dialog. */
  createRepos: string[] | null;
  /** The create dialog opens on an exploration rather than a workspace. */
  createExplore: boolean;
  /** The create dialog makes a child workspace of this one. */
  createParent: string | null;
  switcherOpen: boolean;
  /** What the create dialog was filled with, by workspace still being created. */
  creations: Record<string, CreateDraft>;
  /** A creation that failed after its dialog closed: the dialog reopens with it. */
  createRetry: { draft: CreateDraft; error: string } | null;
  /** The switcher lists the archived workspaces only. */
  switcherArchived: boolean;
  searchTarget: { chat: string; seq: number; word: string } | null;
  settingsOpen: boolean;
  /** What a link asks the settings window to show (`placeOf`), until it does. */
  settingsSection: string | null;
  /** The sidebar is folded to its rail (⌘B), to leave the room to the page (docs/adr/sidebar-rail.md). */
  sidebarFolded: boolean;
  /** The whole sidebar shows over the page, from its rail, and what it was opened for; null while it does not. */
  sidebarOver: SidebarOver | null;
  /** The sidebar's width in pixels, dragged from its right edge. */
  sidebarWidth: number;
  /** The page that fills the main area instead of the selected workspace. */
  page: Page | null;
  /** The automation the Automations page shows, by its routine's id; null for their list. */
  automation: string | null;
  /** The result an extension's page was opened on, from its card in a chat; null when opened by itself. */
  opened: ResultCard | null;
  /** What the main area showed as the Inbox opened, for ⌘I and Esc to go back to it. */
  beforeInbox: Pick<AppState, "page" | "automation" | "opened" | "brandEditor" | "officeShown" | "linearMapShown"> | null;
  /** The brand editor (docs/adr/brands.md) fills the main area: the brand, and the chat that makes it. */
  brandEditor: { brand: string; name: string; chat: string; workspace: string } | null;
  /** The 3D Office (docs/office.md) fills the main area instead of the selected workspace. */
  officeShown: boolean;
  /** The Linear Map extension's view takes the whole window, the sidebar put away (docs/adr/linear-map-extension.md). */
  linearMapShown: boolean;
  /** A dialog, the search, a view full screen, or what stands in the place of one is over the workspace (`windowCover.ts`). */
  covered: boolean;
  /** The daemon's Office is on (`office.state` says it is configured); off, nothing shows it. */
  officeEnabled: boolean;
  /** The extensions this user is offered (`visibleExtensions`); null until read from the daemon. */
  extensions: ExtensionInfo[] | null;
  /** Chauffeur's sign-in, and whether it makes the user a member; null until read from the daemon. */
  identity: IdentityState | null;
  /** The chat open over the Office, beside the scene; null while the user only walks. */
  officeChat: OfficeChat | null;
  /** A member's quarter the user asked to go to (⌘K); `at` tells two asks apart. */
  officeTravel: { to: string; at: number } | null;
  /** A workspace whose house the user's character goes to; `at` tells two asks apart. */
  officeVisit: { workspace: string; at: number } | null;
  /** Agents waiting for their owner in the Office, by owner's first name: the go-to list shows them. */
  officeWaiting: Record<string, number>;
  /** The whole app's zoom (⌘+ / ⌘− / ⌘0), 1 for 100%. */
  zoom: number;
  /** The user's fonts (Settings › Appearance & keyboard); null until read from the daemon. */
  appearance: Appearance | null;
  /** Played when a chat finishes or needs the user while the app is not in front ("": none). */
  notificationSound: string;
  /** A chat waiting only on a declared session's login notifies too (`[notifications] sessions`). */
  notifySessions: boolean;
  /** The cloud workers left on, and billed, though no workspace uses them (`WorkerInfo.stop_error`). */
  workersStillOn: WorkerInfo[];
  /** The memory guard's warning, until memory comes back under its limit or the user closes it. */
  memoryWarning: MemoryWarning | null;
  /** The warning the user closed: a reconnection does not show it again. */
  memoryWarningDismissed: MemoryWarning | null;
  /** Vim mode and the user's keys; Vim off and the default keys until read from the daemon. */
  keyboard: KeyboardSettings;
  repos: RepoInfo[] | null;
  reposError: string | null;
  reposRevision: number;
  reposSources: boolean;
  /** When GitHub last listed the repos, and why it could not the last time it was asked. */
  reposSync: { refreshedAt: string | null; githubError: string | null };
  /** The agents' model catalogs; null until listed. */
  models: AgentModels[] | null;
  modelsLoading: boolean;
  chatDefault?: LoadoutEntry;
  agentOverride?: AgentKind;
  /** The saved loadout; empty means the default one (see effectiveLoadout). */
  loadout: LoadoutEntry[] | null;
  /** What `/` offers, by `commandsKey`; absent until asked for. */
  commands: Record<string, SlashCommandList>;
  /** Each workspace's files, once listed. */
  fileIndex: Record<string, FileIndexState>;
  filesRequest: Record<string, FilesRequest>;
  /** A command for a workspace's Terminal tab to run in a new terminal (a login to redo). */
  terminalRequest: Record<string, TerminalRequest>;
  /** The agents' plan limits and logins; null until read. */
  usage: AgentUsage[] | null;
  /** Agents whose login Chauffeur started and that have not come back yet. */
  signingIn: AgentKind[];
  /** MCP reconnections in progress, by chat; shared by the usage panel and composer. */
  connectingMcp: Record<string, string[]>;
  /** The screens selected on a design chat's canvas, by chat (their files; story 47). */
  canvasSelection: Record<string, string[]>;
  /** The design chats whose canvas hides its comments' pins, until the app closes. */
  canvasPinsHidden: Record<string, boolean>;
  /** The screens of the canvas page a design chat shows, by chat: Open › Browser opens one. */
  canvasPage: Record<string, PageScreen[]>;
  /** Each design chat's share (story 51), by chat, as the daemon last told it. */
  designShares: Record<string, DesignShareState>;
  /** The user's mentions in shares' comments, newest first, as the daemon last told them. */
  mentions: Mentioned[];
  mentionsConnection: ShareConnection;
  /** The weekly review, as last read; null until then. The Inbox lists its open subjects. */
  reviews: ReviewsInfo | null;
  answeringReviews: ReadonlySet<string>;
  reviewsError: string | null;
  /** The daily review's settings, which switch the weekly review too; null until read from the daemon. */
  dailyReview: DailyReviewSettings | null;
  /** The items of the Inbox the user put off and their reminders, until when; those that came lately too. */
  inboxLater: InboxLater[];
  /** The desktop's Slack session expired or was revoked: « Ouvrir dans Chauffeur » no longer reaches it. */
  slackSignedOut: boolean;
  /** How many times a phone was approved or revoked since the app started. */
  phoneTrust: number;
  /** How many times the Linear key was changed in Settings since the app started. */
  linearKeys: number;
  /** The tools connected once for every agent, or that could be; none where the daemon offers none. */
  agentTools: Tool[];
  /** A thread a design chat's canvas, or a shared workspace's chat, opens once it shows (a mention clicked in the sidebar). */
  threadTarget: { chat: string; thread: string } | null;
  /** A design chat's tab shows its canvas alone, the chat column hidden (⌘\, kept for the app). */
  designChatHidden: boolean;
  /** The parents whose child workspaces are folded in the sidebar (kept by the app, per machine). */
  collapsedParents: string[];
  workspaceColors: WorkspaceColors;
};

/** Pages of the main area that are no workspace's. */
export type Page = "inbox" | "automations" | "reviews" | "sharing" | ExtensionPage;

/** What the sidebar is opened over the page for: its workspaces, or a card at its foot (`FootCard`), by its id. */
export type SidebarOver = "list" | { card: string };

/** A command to run in a new terminal, or a script whose output is to be shown. */
export type TerminalRequest = ({ command: string } | { output: string }) & { nonce: number };

const SELECTED_KEY = "chauffeur.selected";
/** Named when ⌘B hid the sidebar: whoever had it hidden finds its rail. */
const SIDEBAR_KEY = "chauffeur.sidebarHidden";
const DESIGN_CHAT_HIDDEN_KEY = "chauffeur.designChatHidden";
const WORKSPACE_COLORS_KEY = "chauffeur.workspaceColors";
const COLLAPSED_PARENTS_KEY = "chauffeur.collapsedParents";

function storedCollapsedParents(raw: string | null): string[] {
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

export const useApp = create<AppState>(() => ({
  connection: client.state,
  workspaces: {},
  workspacesLoaded: false,
  sections: [],
  routines: {},
  routineFind: null,
  findRoutinesShown: false,
  newRoutineShown: false,
  newRoutinePrefill: "",
  chats: {},
  turnsStarted: {},
  selectedId: localStorage.getItem(SELECTED_KEY),
  keptUnread: null,
  nav: EMPTY_NAV,
  selectedChat: {},
  heldTab: null,
  tab: {},
  split: parseLayouts(localStorage.getItem(LAYOUTS_KEY)),
  splitNarrow: {},
  splitFocus: {},
  createOpen: false,
  createWorkspaceShare: "",
  createPrefill: "",
  createRepos: null,
  createExplore: false,
  createParent: null,
  switcherOpen: false,
  creations: {},
  createRetry: null,
  switcherArchived: false,
  searchTarget: null,
  settingsOpen: false,
  settingsSection: null,
  sidebarFolded: localStorage.getItem(SIDEBAR_KEY) === "1",
  sidebarOver: null,
  sidebarWidth: storedSidebarWidth(localStorage.getItem(SIDEBAR_WIDTH_KEY)),
  page: null,
  automation: null,
  opened: null,
  beforeInbox: null,
  brandEditor: null,
  officeShown: false,
  linearMapShown: false,
  covered: false,
  officeEnabled: false,
  extensions: null,
  identity: null,
  officeChat: null,
  officeTravel: null,
  officeVisit: null,
  officeWaiting: {},
  zoom: storedZoom(localStorage.getItem(ZOOM_KEY)),
  appearance: null,
  notificationSound: "",
  notifySessions: false,
  workersStillOn: [],
  memoryWarning: null,
  memoryWarningDismissed: null,
  keyboard: { vim_mode: false, bindings: {}, binding_errors: [] },
  repos: null,
  reposError: null,
  reposRevision: 0,
  reposSources: true,
  reposSync: { refreshedAt: null, githubError: null },
  models: null,
  modelsLoading: false,
  loadout: null,
  commands: {},
  fileIndex: {},
  filesRequest: {},
  terminalRequest: {},
  usage: null,
  signingIn: [],
  connectingMcp: {},
  canvasSelection: {},
  canvasPinsHidden: {},
  canvasPage: {},
  designShares: {},
  mentions: [],
  reviews: null,
  answeringReviews: new Set(),
  reviewsError: null,
  dailyReview: null,
  inboxLater: [],
  mentionsConnection: { state: "off" },
  slackSignedOut: false,
  phoneTrust: 0,
  linearKeys: 0,
  agentTools: [],
  threadTarget: null,
  designChatHidden: localStorage.getItem(DESIGN_CHAT_HIDDEN_KEY) === "1",
  workspaceColors: storedWorkspaceColors(localStorage.getItem(WORKSPACE_COLORS_KEY)),
  collapsedParents: storedCollapsedParents(localStorage.getItem(COLLAPSED_PARENTS_KEY)),
}));

const set = useApp.setState;
const get = useApp.getState;

// --- actions ---

/**
 * The user picks a workspace (the sidebar, ⌘1–9, the switcher, a chat's link): it shows; in the
 * Office, its chat opens beside the scene and the user stays there. Only the 3D button and the
 * panel's ↗ (`leaveOfficeFor`) take them out of the Office.
 */
export function selectWorkspace(id: string | null) {
  // The one selected is gone: nothing takes its place, and what is over it stays.
  if (!id) return set(selection(null));
  if (get().officeShown) return visitHouse({ workspace: id });
  select(id);
}

/** Leaves the Office for a workspace's full view: the chat panel's ↗. */
export function leaveOfficeFor(id: string) {
  select(id, { officeShown: false });
}

/** Shows a workspace in the main area, whatever was over it, in one change: nothing shows in between. */
function select(id: string | null, more: Partial<AppState> = {}) {
  set({ page: null, brandEditor: null, switcherOpen: false, sidebarOver: null, linearMapShown: false, ...selection(id), ...more });
  if (id) dropReminders(id, mainView(get(), id) === "chat" ? shownChatOf(get(), id)?.id : null).catch(() => {});
}

/** What changes with the workspace selected, kept for the next launch. It does not show it: something may stay over it. */
function selection(id: string | null): Pick<AppState, "selectedId" | "nav" | "keptUnread"> {
  if (id) localStorage.setItem(SELECTED_KEY, id);
  else localStorage.removeItem(SELECTED_KEY);
  const { selectedId, nav } = get();
  return { selectedId: id, nav: id ? visit(nav, selectedId, id) : nav, keptUnread: null };
}

/** Whether the user can go back (-1) or forward (1) to a workspace they were on. */
export function canGoInHistory(state: Pick<AppState, "nav" | "workspaces">, direction: 1 | -1): boolean {
  return canStep(state.nav, direction, (id) => reachable(state.workspaces, id));
}

/** Goes back (-1) to the workspace shown before this one, or forward (1) again; not in the Office. */
export function goInHistory(direction: 1 | -1) {
  const { officeShown, workspaces, nav, selectedId } = get();
  if (officeShown) return;
  const target = step(nav, selectedId, direction, (id) => reachable(workspaces, id));
  if (!target) return;
  select(target.id, { nav: target.history });
}

/** A workspace the arrows can show: one that is not archived or being archived. */
function reachable(workspaces: Record<string, WorkspaceInfo>, id: string): boolean {
  const state = workspaces[id]?.state;
  return state !== undefined && state !== "archived" && state !== "archiving";
}

/** Shows the 3D Office in the main area, or the selected workspace again. */
export function showOffice(shown = !get().officeShown) {
  if (shown && !get().officeEnabled) return;
  set({ page: null, brandEditor: null, officeShown: shown, sidebarOver: null, ...(shown ? { linearMapShown: false } : {}) });
}

/**
 * Shows the Linear Map in the whole window, the sidebar put away, or the selected workspace and the
 * sidebar again, as it was; does nothing while the extension is off.
 */
export function showLinearMap(shown = !get().linearMapShown) {
  if (shown && !viewAvailable(get().extensions, "linear_map")) return;
  set({ page: null, brandEditor: null, linearMapShown: shown, sidebarOver: null, ...(shown ? { officeShown: false } : {}) });
}

/** Leaves the Linear Map for a workspace's full view, the sidebar back. */
export function leaveLinearMapFor(id: string, chat?: string) {
  if (chat) selectChat(id, chat);
  select(id);
}

/** Said in the Office in the browser of what only the app does. */
const IN_THE_APP = "The chats and workspaces are in the Chauffeur app: this page shows the Office only.";

/** A workspace's chat to show beside the Office's scene: that one, or the one its tabs show. */
export type OfficeChat = { workspace: string; chat?: string };

/** Opens a chat beside the Office's scene, the user still in the Office; null closes it. */
export function openOfficeChat(target: OfficeChat | null) {
  if (target && inBrowserOffice) return toast(IN_THE_APP);
  if (target?.chat) selectChat(target.workspace, target.chat);
  set((s) => ({ officeChat: target, switcherOpen: false, keptUnread: target?.workspace === s.keptUnread ? null : s.keptUnread }));
}

/** Takes the user's character to a workspace's house in the Office, its chat open over the scene. */
export function visitHouse(target: OfficeChat) {
  openOfficeChat(target);
  set({ officeVisit: { workspace: target.workspace, at: Date.now() } });
}

/** Takes the user's character to a member's quarter of the Office. */
export function goToMember(name: string) {
  set({ officeTravel: { to: name, at: Date.now() }, switcherOpen: false });
}

/** The Office tells the go-to list who has agents waiting. */
export function setOfficeWaiting(waiting: Record<string, number>) {
  set({ officeWaiting: waiting });
}

/** A workspace asked for from the keyboard (⌘1–9, the switcher): in the Office, beside the scene. */
export function goToWorkspace(id: string) {
  selectWorkspace(id);
}

/** Shows a workspace as unread again, or as read. */
export async function setUnread(id: string, unread: boolean) {
  try {
    if (unread) {
      if (id === get().selectedId) set({ keptUnread: id });
      upsertWorkspace(await client.call("workspace.mark_unread", { workspace: id }));
    } else {
      if (id === get().keptUnread) set({ keptUnread: null });
      await client.call("workspace.seen", { workspace: id });
    }
  } catch (error) {
    toast(`Could not mark it ${unread ? "unread" : "read"}: ${errorMessage(error)}`, "error");
  }
}

/** Keeps a workspace at the top of the sidebar, or not. */
export async function pinWorkspace(id: string, pinned: boolean) {
  try {
    upsertWorkspace(await client.call("workspace.pin", { workspace: id, pinned }));
  } catch (error) {
    toast(`Could not ${pinned ? "pin" : "unpin"} it: ${errorMessage(error)}`, "error");
  }
}

// --- sections: user-named groups of the sidebar, kept by the daemon ---

/** Creates a section, last of them; `workspace`, when given, is filed in it. */
export async function createSection(name: string, workspace?: string, repos: string[] = []): Promise<boolean> {
  try {
    await client.call("section.create", { name, workspace, repos });
    return true;
  } catch (error) {
    toast(`Could not create the section: ${errorMessage(error)}`, "error");
    return false;
  }
}

export async function createInSection(section: SectionInfo) {
  const { models, loadout } = get();
  const choice = initialChoice(effectiveLoadout(loadout, models), get().chatDefault);
  const { workspace, chat } = await client.call("workspace.create", {
    section: section.id,
    repos: [],
    no_repos: false,
    tickets: [],
    chat_kind: "chat",
    background: true,
    explore: false,
    agent: choice.agent,
    model: choice.model ?? undefined,
    effort: choice.effort ?? undefined,
    fast: choice.fast || undefined,
  });
  // The registry may already have reported that setup completed or rolled back.
  if (!get().workspaces[workspace.id]) {
    const current = await client.call("workspace.get", { workspace: workspace.id });
    if (!get().workspaces[workspace.id]) upsertWorkspace(current);
  }
  if (chat) {
    upsertChats([chat]);
    selectChat(workspace.id, chat.id);
  }
  selectWorkspace(workspace.id);
  setTab(workspace.id, "chat");
  if (get().sections.find((item) => item.id === section.id)?.folded) {
    await foldSection(section.id, false);
  }
}

export async function renameSection(section: string, name: string) {
  try {
    await client.call("section.rename", { section, name });
  } catch (error) {
    toast(`Could not rename the section: ${errorMessage(error)}`, "error");
  }
}

/** Folds or unfolds a section; shown at once, the daemon remembers it. */
export async function foldSection(section: string, folded: boolean) {
  set((s) => ({ sections: s.sections.map((x) => (x.id === section ? { ...x, folded } : x)) }));
  try {
    await client.call("section.fold", { section, folded });
  } catch (error) {
    set((s) => ({ sections: s.sections.map((x) => (x.id === section ? { ...x, folded: !folded } : x)) }));
    toast(`Could not ${folded ? "fold" : "unfold"} the section: ${errorMessage(error)}`, "error");
  }
}

/** Moves a section above `before`, or last. */
export async function moveSection(section: string, before: string | null) {
  try {
    set({ sections: (await client.call("section.move", { section, before: before ?? undefined })).sections });
  } catch (error) {
    toast(`Could not move the section: ${errorMessage(error)}`, "error");
  }
}

/** Deletes a section: its workspaces go back to "Workspaces". */
export async function deleteSection(section: SectionInfo) {
  try {
    set({ sections: (await client.call("section.delete", { section: section.id })).sections });
    toast(`Section ${section.name} deleted; its workspaces are back in Workspaces`);
  } catch (error) {
    toast(`Could not delete the section: ${errorMessage(error)}`, "error");
  }
}

/** Files a workspace in a section, or in none. */
export async function setWorkspaceSection(workspace: string, section: string | null) {
  try {
    upsertWorkspace(await client.call("workspace.set_section", { workspace, section }));
  } catch (error) {
    toast(`Could not move it: ${errorMessage(error)}`, "error");
  }
}

/** Whether the user is looking at this workspace right now, whichever of its views shows. */
function viewing(id: string): boolean {
  return windowFocused() && workspaceInFront(get()) === id;
}

/**
 * The workspace whose conversation is before the user, or none: what comes there is read
 * (`state/reading.ts`), and needs no banner. The Office shows a chat alone, whatever its workspace's panes have.
 */
export function conversationInFront(s: AppState): string | null {
  const id = workspaceInFront(s);
  return id && (s.officeShown || chatViewShown(s, id)) ? id : null;
}

/** Opens an archived conversation at the message found, without changing its closed state. */
export function openSearchMatch(workspace: string, chat: string, seq: number, word: string) {
  selectWorkspace(workspace);
  selectChat(workspace, chat);
  setTab(workspace, "chat");
  set({ searchTarget: { chat, seq, word } });
}

export function clearSearchMatch() {
  set({ searchTarget: null });
}

export function selectChat(workspaceId: string, chatId: string) {
  set((s) => ({ selectedChat: { ...s.selectedChat, [workspaceId]: chatId } }));
  dropReminders(workspaceId, chatId).catch(() => {});
}

export function setTab(workspaceId: string, tab: Tab) {
  if (!viewAvailable(get().extensions, tab)) return;
  set((s) => viewShown(s, workspaceId, tab));
  if (tab === "chat") dropReminders(workspaceId, shownChatOf(get(), workspaceId)?.id).catch(() => {});
}

/** The split of a workspace's view: its side pane, where, how big. */
export function splitOf(s: AppState, workspaceId: string): SplitLayout {
  return s.split[workspaceId] ?? DEFAULT_LAYOUT;
}

/** The view a workspace's main pane shows. */
export function mainView(s: AppState, workspaceId: string): Tab {
  const tab = s.tab[workspaceId];
  return tab && viewAvailable(s.extensions, tab) ? tab : defaultMain(splitOf(s, workspaceId));
}

/** Whether a workspace's Chat view is on screen, in either pane: the side one waits while there is no room for it. */
function chatViewShown(s: AppState, workspaceId: string): boolean {
  const { main, side } = panes(availableLayout(s.extensions, splitOf(s, workspaceId)), mainView(s, workspaceId), s.splitNarrow[workspaceId] ?? false);
  return main === "chat" || side === "chat";
}

/** Shows a view: in the main pane, or focused in the side pane when that one shows it. */
function viewShown(s: AppState, workspaceId: string, view: Tab): Partial<AppState> {
  const shown = showView(splitOf(s, workspaceId), mainView(s, workspaceId), view, s.splitNarrow[workspaceId] ?? false);
  if (shown.focusSide) return { splitFocus: { ...s.splitFocus, [workspaceId]: (s.splitFocus[workspaceId] ?? 0) + 1 } };
  return { tab: { ...s.tab, [workspaceId]: shown.main } };
}

const NO_FILES: FileIndexState = { index: null, loading: false, error: null, at: 0 };

const fileIndexLoads = new Map<string, Promise<void>>();

/** Lists a workspace's files, unless a list fresher than `maxAgeMs` is there or on its way (then awaited). */
export function loadFileIndex(workspaceId: string, maxAgeMs = 60_000): Promise<void> {
  const loading = fileIndexLoads.get(workspaceId);
  if (loading) return loading;
  const current = get().fileIndex[workspaceId];
  if (current?.index && Date.now() - current.at < maxAgeMs) return Promise.resolve();
  const load = listFiles(workspaceId).finally(() => fileIndexLoads.delete(workspaceId));
  fileIndexLoads.set(workspaceId, load);
  return load;
}

/** Drops a workspace's list of files (up to 100,000 paths) once no view of it is kept: it is listed again when shown. */
export function forgetFileIndex(workspaceId: string) {
  if (!get().fileIndex[workspaceId]) return;
  set((s) => {
    const { [workspaceId]: _, ...rest } = s.fileIndex;
    return { fileIndex: rest };
  });
}

async function listFiles(workspaceId: string): Promise<void> {
  const patch = (state: Partial<FileIndexState>) =>
    set((s) => ({
      fileIndex: {
        ...s.fileIndex,
        [workspaceId]: { ...NO_FILES, ...s.fileIndex[workspaceId], ...state },
      },
    }));
  patch({ loading: true });
  try {
    const result = await client.call("files.list", { workspace: workspaceId });
    patch({ index: buildIndex(result.roots), loading: false, error: null, at: Date.now() });
  } catch (error) {
    patch({ loading: false, error: errorMessage(error), at: Date.now() });
  }
}

let filesNonce = 0;
type FilesRequestInput =
  | { kind: "open"; path: string; line: number | null }
  | { kind: "goto" }
  | { kind: "search" };

/** Shows the Files tab (focused, if in the side pane) and asks it to open a file, focus quick open, or search. */
export function requestFiles(workspaceId: string, request: FilesRequestInput) {
  const next = { ...request, nonce: ++filesNonce } as FilesRequest;
  set((s) => ({
    filesRequest: { ...s.filesRequest, [workspaceId]: next },
    ...viewShown(s, workspaceId, "files"),
  }));
}

let terminalNonce = 0;

/** Shows a workspace's Terminal tab and runs `command` in a new terminal there. */
export function requestTerminal(workspaceId: string, command: string) {
  set((s) => ({
    terminalRequest: { ...s.terminalRequest, [workspaceId]: { command, nonce: ++terminalNonce } },
    ...viewShown(s, workspaceId, "terminal"),
  }));
}

/** Has a workspace's Terminal tab show a script's output; with `show`, shows that tab too. */
export function requestOutput(workspaceId: string, process: string, show: boolean) {
  set((s) => ({
    terminalRequest: { ...s.terminalRequest, [workspaceId]: { output: process, nonce: ++terminalNonce } },
    ...(show ? viewShown(s, workspaceId, "terminal") : {}),
  }));
}

// --- agents' logins and MCP servers ---

/**
 * Reads the agents' plan limits and logins; an agent that just got signed out is notified (once:
 * the next readings find it signed out already).
 */
export async function loadUsage(refresh = false): Promise<void> {
  const result = await client.call("usage.get", { refresh });
  const lost = signedOutSince(get().usage, result.agents);
  const back = result.agents.filter((usage) => usage.account === "signed_in").map((usage) => usage.agent);
  set((s) => ({ usage: result.agents, signingIn: s.signingIn.filter((agent) => !back.includes(agent)) }));
  for (const usage of lost) {
    const what = `${AGENT_NAMES[usage.agent]} is signed out`;
    if (windowFocused()) toast(`${what}: sign in again from the bottom of the sidebar`, "error");
    else {
      void notify("Chauffeur", `${what}: its chats cannot run until you sign in again`);
      playNotificationSound().catch(() => {});
    }
  }
}

/**
 * Logs an agent back in: in the browser when the agent can start its login for Chauffeur,
 * else with its own command in a terminal of the workspace on screen.
 */
export async function signIn(agent: AgentKind): Promise<void> {
  const name = AGENT_NAMES[agent];
  set((s) => ({ signingIn: [...s.signingIn.filter((a) => a !== agent), agent] }));
  try {
    const { url } = await client.call("agent.login", { agent });
    if (!get().signingIn.includes(agent)) return;
    await openExternal(url);
    toast(`Finish signing in to ${name} in your browser`);
  } catch (error) {
    set((s) => ({ signingIn: s.signingIn.filter((a) => a !== agent) }));
    const workspace = get().selectedId;
    const command = loginCommand(agent);
    if (workspace && get().workspaces[workspace]?.state === "ready") {
      requestTerminal(workspace, command);
      toast(`${name} could not start its login here (${errorMessage(error)}): finish it in the terminal`, "error");
    } else {
      toast(`${name} could not start its login (${errorMessage(error)}): run \`${command}\` in a terminal`, "error");
    }
  }
}

/**
 * Connects one of a chat's MCP servers again: its login page in the browser when it needs one,
 * a reconnection otherwise; its own command in a terminal of the chat's workspace when the agent
 * cannot do either.
 */
export async function connectMcp(chat: ChatInfo, server: string): Promise<void> {
  if (get().connectingMcp[chat.id]?.includes(server)) return;
  set((s) => ({ connectingMcp: { ...s.connectingMcp, [chat.id]: [...(s.connectingMcp[chat.id] ?? []), server] } }));
  try {
    let auth_url: string | null;
    try {
      ({ auth_url } = await client.call("chat.mcp_connect", { chat: chat.id, server }));
    } catch (error) {
      requestTerminal(chat.workspace_id, mcpLoginCommand(chat.agent, server));
      toast(`Could not connect ${server} (${errorMessage(error)}): finish it in the terminal`, "error");
      return;
    }
    if (auth_url) {
      await openExternal(auth_url);
      toast(`Finish logging in to ${server} in your browser`);
    }
    const authenticating = auth_url !== null || chat.mcp_servers.some((s) => s.name === server && s.status === "needs_auth");
    const result = await waitForMcp(chat.id, server, authenticating);
    if (result === null) toast(`${server} is connected again`);
    else toast(result, "error");
  } catch (error) {
    toast(`Could not connect ${server}: ${errorMessage(error)}`, "error");
  } finally {
    set((s) => {
      const connectingMcp = { ...s.connectingMcp };
      const rest = (connectingMcp[chat.id] ?? []).filter((name) => name !== server);
      if (rest.length) connectingMcp[chat.id] = rest;
      else delete connectingMcp[chat.id];
      return { connectingMcp };
    });
  }
}

/** Only the session's explicit connected state confirms success; an OAuth page is not enough. */
function waitForMcp(chatId: string, name: string, authenticating: boolean): Promise<string | null> {
  return new Promise((resolve) => {
    const finish = (error: string | null) => {
      clearTimeout(timer);
      unsubscribe();
      resolve(error);
    };
    const check = () => {
      const chat = get().chats[chatId];
      const server = chat?.mcp_servers.find((s) => s.name === name);
      if (!chat || chat.closed) finish(`${name}: the chat is closed; reopen it to reconnect`);
      else if (server?.status === "connected") finish(null);
      else if (server && (server.status === "failed" || server.status === "disabled" || (server.status === "needs_auth" && !authenticating))) {
        finish(`${name} still does not connect: ${mcpStatusText(server)}`);
      }
    };
    const timer = setTimeout(() => finish(`${name}: connection was not confirmed; try reconnecting again`), 5 * 60_000);
    const unsubscribe = useApp.subscribe(check);
    check();
  });
}

/** Servers whose chat a reload restarted, until each comes up or fails again (said once). */
let awaitedServers: AwaitedServer[] = [];

/**
 * Reads the login shell's environment again (a variable the user just exported): the daemon
 * restarts idle chats whose MCP servers failed, and each server is announced once it connects.
 */
export async function reloadEnvironment(): Promise<void> {
  const before = get().chats;
  try {
    const result = await client.call("env.reload", {});
    const { message, level } = reloadSummary(result);
    toast(message, level);
    awaitedServers = [...awaitedServers, ...awaitedAfterReload(result, before)];
    // A restarted session may have reported its servers before the answer came.
    for (const chatId of result.restarted) {
      const chat = get().chats[chatId];
      if (chat) announceSettled(chat);
    }
    setTimeout(() => {
      awaitedServers = [];
    }, 90_000);
  } catch (error) {
    toast(`Could not reload the environment: ${errorMessage(error)}`, "error");
  }
}

function announceSettled(chat: ChatInfo) {
  if (awaitedServers.length === 0) return;
  const { connected, broken, rest } = settledServers(awaitedServers, chat);
  awaitedServers = rest;
  for (const name of connected) toast(`${name} connected`);
  for (const server of broken) toast(`${server.name} still does not connect: ${mcpStatusText(server)}`, "error");
}

export function openFile(workspaceId: string, path: string, line: number | null = null) {
  requestFiles(workspaceId, { kind: "open", path, line });
}

/**
 * Shows a file or folder of the workspace selected in Finder (its folder on Linux): the first of
 * `targets` where something is.
 */
export async function revealFile(workspaceId: string, ...targets: RevealTarget[]) {
  const [{ path, exact }, ...others] = targets;
  try {
    await client.call("files.reveal", { workspace: workspaceId, path, exact });
  } catch (error) {
    const gone = hasCode(error, ErrorCode.NOT_FOUND);
    if (gone && others.length > 0) return revealFile(workspaceId, ...others);
    // Two files answer to the path: the daemon found them, or the list has them deeper.
    if (hasCode(error, ErrorCode.CONFLICT)) return toast(errorMessage(error));
    const index = get().fileIndex[workspaceId]?.index;
    if (gone && index && filesEndingWith(path, index, null).length > 1) return toast(`Several files of this workspace are named ${path}: open the one you want from Files`);
    fileFailed("show", path, error);
  }
}

/**
 * Says why a file could not be shown or opened. One deleted since, or that never was where an agent
 * said, is no failure of Chauffeur: it is said as such, not as an error, which would be reported.
 */
export function fileFailed(verb: "show" | "open", path: string, error: unknown) {
  const name = basename(path.replace(/\/+$/, ""));
  // The path as written, not its name alone: a file so named may be elsewhere in the workspace.
  if (hasCode(error, ErrorCode.NOT_FOUND)) toast(path.startsWith("/") ? `${name} is no longer in its workspace` : `${path} is no longer in this workspace`);
  else toast(`Could not ${verb} ${name}: ${errorMessage(error)}`, "error");
}

/** Opens the create dialog, for an exploration, or for a child workspace of `parent`. */
export function openCreate(open = true, explore = false, parent: string | null = null, workspaceShare = "") {
  if (open && inBrowserOffice) return toast(IN_THE_APP);
  set({ createWorkspaceShare: workspaceShare, createOpen: open, createExplore: explore, createParent: parent, switcherOpen: false, createPrefill: "" });
}

/** Prefills a new workspace, appending context when the user already has a form open. */
/**
 * Opens "New workspace" with `prompt` in its composer (added to what it holds) and, when the dialog
 * is not open yet, `repos` chosen instead of the default ones (an extension's "New task here").
 */
export function prefillCreate(prompt: string, options: { repos?: string[] } = {}) {
  if (inBrowserOffice) return toast(IN_THE_APP);
  set((s) => ({
    createRepos: !s.createOpen && options.repos?.length ? options.repos : s.createRepos,
    createOpen: true,
    createWorkspaceShare: s.createOpen ? s.createWorkspaceShare : "",
    createPrefill: s.createPrefill ? `${s.createPrefill}\n\n${prompt}` : prompt,
    createExplore: s.createOpen ? s.createExplore : false,
    createParent: s.createOpen ? s.createParent : null,
    switcherOpen: false,
    settingsOpen: false,
    officeShown: false, linearMapShown: false,
  }));
}

/** What the create dialog was filled with. */
export type CreateDraft = {
  designChat?: boolean;
  workspaceShare?: string;
  explore: boolean;
  /** Where it goes in the sidebar; null while nothing is chosen. */
  section?: SectionChoice | null;
  repos: string[];
  tickets: TicketRef[];
  name: string;
  branch: string;
  milestone: string;
  /** Null keeps a child on its automatic choice when retrying. */
  choice: ModelChoice | null;
  parentChatId?: string | null;
  mode: PermissionMode;
  prompt: string;
  parent: string | null;
  /** The design picked from the 3D view. */
  design: DesignOption | null;
  /** What the linked tickets brought: Linear's branch, their state and repos. */
  linked?: Record<string, LinkedTicket>;
  /** Why each of the repos is there, to go on changing them as before. */
  repoOrigins?: Omit<RepoChoice, "selection">;
  /** The milestone's name, shown in its chip (`milestone` is its id). */
  milestoneName?: string;
  /** A shared design to start from, for a design (`<service>/s/<id>`). */
  designShare?: string;
};

export function rememberCreation(workspaceId: string, draft: CreateDraft) {
  set((s) => ({ creations: { ...s.creations, [workspaceId]: draft } }));
}

function forgetCreation(workspaceId: string): CreateDraft | undefined {
  const draft = get().creations[workspaceId];
  if (draft) {
    set((s) => {
      const creations = { ...s.creations };
      delete creations[workspaceId];
      return { creations };
    });
  }
  return draft;
}

/** The failed creation the create dialog opens with, once. */
export function takeCreateRetry(): { draft: CreateDraft; error: string } | null {
  const retry = get().createRetry;
  if (retry) set({ createRetry: null });
  return retry;
}

export function openSwitcher(open = true, archived = false) {
  set({ switcherOpen: open, switcherArchived: open && archived });
}

/** Opens the settings window, at the page or the setting `link` names (`placeOf`); the reviews' settings are on their own page. */
export function openSettings(open = true, link: string | null = null) {
  if (open && placeOf(link)?.setting === "daily-review") return showReviewSettings();
  set({ settingsOpen: open, settingsSection: open ? link : null, switcherOpen: false });
}

/** Opens the weekly review from Settings. */
export function showReviewSettings() {
  showPage("reviews");
  set({ settingsOpen: false, settingsSection: null });
}

/** The notification sound in force; a file picked again is fetched again. */
export function setNotificationSound(sound: string) {
  if (sound !== get().notificationSound) forgetSoundFile();
  set({ notificationSound: sound });
}

/** Plays the notification sound the user picked, if any. */
export function playNotificationSound(preview?: string): Promise<void> {
  if (preview === undefined && !bannerEnabled()) return Promise.resolve();
  return playSound(preview ?? get().notificationSound, () => client.httpUrl("/sound"));
}

export function setKeyboard(keyboard: KeyboardSettings) {
  set({ keyboard });
  // A daemon older than the app sends no bindings: the defaults then.
  setOverrides(keyboard.bindings ?? {});
  setMenuKeys({ bindings: keyboard.bindings ?? {} });
}

/** The fonts in force, applied to the page and the terminals. */
export function setAppearance(appearance: Appearance) {
  set({ appearance });
  applyFonts(appearance);
  applyPalette(appearance.palette, appearance.theme_interface);
}

/** What the app follows of the daemon's settings, as last read or changed: the fonts, the sound, the keys, the error
 * reports, what new chats start with. */
export function applySettings(settings: AppSettings) {
  setErrorReports(settings);
  setAppearance(settings.appearance);
  setNotificationSound(settings.notifications.sound);
  // chats::default_choice falls back to Claude even for a model-only override.
  const { default_agent: agent, default_model: model } = settings;
  const agentOverride = agent == null && model == null ? undefined : agent === "codex" || agent === "vibe" ? agent : "claude";
  set({ agentOverride, chatDefault: settings.chat_default, notifySessions: settings.notifications.sessions ?? false, dailyReview: settings.daily_review });
  setKeyboard(settings.keyboard);
}

/** Reads the settings the app follows: at connection, and when the app is back in front (the user may have changed
 * `settings.toml` by hand meanwhile). */
async function loadAppearance() {
  try {
    applySettings(await client.call("settings.get", {}));
  } catch {
    // The app's own fonts stay.
  }
}

/** The daemon's extensions as last read, before `visibleExtensions` leaves out what this user is not offered. */
let catalogue: ExtensionInfo[] | null = null;

/** Applies authoritative activation to every open workspace and discards disabled pane references. */
export function applyExtensions(all: ExtensionInfo[]) {
  catalogue = all;
  const extensions = visibleExtensions(all, get().identity?.member ?? false);
  set((state) => {
    const split = Object.fromEntries(Object.entries(state.split).map(([id, layout]) => [id, availableLayout(extensions, layout)]));
    const tab = Object.fromEntries(Object.entries(state.tab).map(([id, view]) => [id, viewAvailable(extensions, view) ? view : defaultMain(split[id] ?? DEFAULT_LAYOUT)]));
    const officeEnabled = viewAvailable(extensions, "office") && state.officeEnabled;
    const linearMap = state.linearMapShown && viewAvailable(extensions, "linear_map");
    const gone = (page: Page | null | undefined) => !!page && !viewAvailable(extensions, page);
    return {
      extensions, split, tab, officeEnabled, linearMapShown: linearMap,
      page: gone(state.page) ? null : state.page,
      beforeInbox: gone(state.beforeInbox?.page) ? null : state.beforeInbox,
      ...(officeEnabled ? {} : { officeShown: false, officeChat: null }),
    };
  });
  try { localStorage.setItem(LAYOUTS_KEY, serializeLayouts(get().split)); }
  catch { /* The in-memory layout still holds when storage is unavailable. */ }
  void loadOffice();
}

export async function loadExtensions() {
  applyExtensions(await client.call("extensions.list", {}));
}

/** Chauffeur's sign-in as the daemon says it: what a member sees shows or goes at once (the Office, the menu's items). */
export function setIdentity(identity: IdentityState) {
  const wasMember = get().identity?.member ?? false;
  set({ identity });
  setMenuKeys({ member: identity.member });
  if (identity.email) {
    try { localStorage.setItem(SIGN_IN_BANNER_KEY, "1"); }
    catch { /* The banner shows only while signed out anyway. */ }
  }
  if (catalogue && identity.member !== wasMember) applyExtensions(catalogue);
}

async function loadIdentity() {
  try { setIdentity(await client.call("identity.state", {})); }
  catch (error) { toast(`Could not read your Chauffeur account: ${errorMessage(error)}`, "error"); }
}

async function loadOffice() {
  const configured = await client.call("office.state", {}).then((state) => state.configured, () => false);
  const officeEnabled = configured && viewAvailable(get().extensions, "office");
  set({ officeEnabled, ...(officeEnabled ? {} : { officeShown: false, officeChat: null }) });
}

export function setWorkspaceColor(ids: string[], color: WorkspaceColor | null) {
  const workspaceColors = withWorkspaceColor(get().workspaceColors, ids, color);
  set({ workspaceColors });
  try {
    localStorage.setItem(WORKSPACE_COLORS_KEY, JSON.stringify(workspaceColors));
  } catch {
    toast("Could not save workspace colors. They will reset when you restart the app.", "error");
  }
}

/** Folds or unfolds the child workspaces shown under a parent in the sidebar. */
export function toggleChildren(parent: string, collapsed = !get().collapsedParents.includes(parent)) {
  const rest = get().collapsedParents.filter((id) => id !== parent);
  const collapsedParents = collapsed ? [...rest, parent] : rest;
  try {
    localStorage.setItem(COLLAPSED_PARENTS_KEY, JSON.stringify(collapsedParents));
  } catch {
    // Storage full or unavailable: it holds until the app restarts.
  }
  set({ collapsedParents });
}

/**
 * Folds the sidebar to its rail, or unfolds it (⌘B); kept across launches. What takes its place
 * gives it back as it was: from the Linear Map, ⌘B leaves the map; the Office keeps the window.
 */
export function toggleSidebar(folded = !get().sidebarFolded) {
  if (get().linearMapShown) return showLinearMap(false);
  if (get().officeShown) return;
  localStorage.setItem(SIDEBAR_KEY, folded ? "1" : "0");
  set({ sidebarFolded: folded, sidebarOver: null });
}

/** Opens the whole sidebar over the page, from its rail, until the user picks something there or closes it. */
export function openSidebarOver(over: SidebarOver) {
  if (get().sidebarFolded) set({ sidebarOver: over });
}

export function closeSidebarOver() {
  if (get().sidebarOver) set({ sidebarOver: null });
}

/**
 * Brings the sidebar back on one of its cards: a view that takes the window gives way to it, and
 * folded, it opens over the page. In one change: the workspace behind does not show on the way.
 */
export function showSidebarCard(card: string) {
  set((s) => ({ officeShown: false, linearMapShown: false, sidebarOver: s.sidebarFolded ? { card } : null }));
}

/** The sidebar's width while its edge is dragged; kept once `done` (the edge let go). */
export function resizeSidebar(width: number, done: boolean) {
  const sidebarWidth = clampSidebarWidth(width);
  set({ sidebarWidth });
  if (!done) return;
  try {
    localStorage.setItem(SIDEBAR_WIDTH_KEY, String(sidebarWidth));
  } catch {
    // Storage full or unavailable: the width holds until the app restarts.
  }
}

/** Zooms the whole app a step in (1), out (-1) or back to 100% (0). */
export function zoomApp(direction: 1 | -1 | 0) {
  const zoom = stepZoom(get().zoom, direction);
  localStorage.setItem(ZOOM_KEY, String(zoom));
  set({ zoom });
  void setAppZoom(zoom);
  toast(`Zoom ${Math.round(zoom * 100)}%`);
}

export function hideCanvasPins(chatId: string, hidden: boolean) {
  set((s) => ({ canvasPinsHidden: { ...s.canvasPinsHidden, [chatId]: hidden } }));
}

/** The screens selected on a design chat's canvas (stage 9c sends them to the source chat). */
export function setCanvasSelection(chatId: string, files: string[]) {
  const current = get().canvasSelection[chatId] ?? [];
  if (current.length === files.length && current.every((file, i) => file === files[i])) return;
  set((s) => ({ canvasSelection: { ...s.canvasSelection, [chatId]: files } }));
}

/** A design chat's share as the daemon tells it (a call's answer, or its event). */
export function setDesignShare(state: DesignShareState) {
  set((s) => ({ designShares: { ...s.designShares, [state.chat]: state } }));
}

/**
 * A reviewer's comment reached the design: the user is told unless they are looking at the
 * workspace already (the canvas shows the pin). One that mentions them is told by the mentions.
 */
export function reviewerCommented(workspaceId: string, state: DesignShareState) {
  const before = get().designShares[state.chat]?.last_reviewer_comment;
  const last = state.last_reviewer_comment;
  setDesignShare(state);
  if (!last || (before && before.at === last.at && before.author === last.author)) return;
  if (last.mentioned) return;
  // A markdown file's share (story 57) is keyed `file:<workspace>:<path>`, its comments on the file's name.
  const on = state.chat.startsWith("file:") ? last.screen : (get().chats[state.chat]?.title ?? "a design");
  const what = `${last.author} commented on ${on}: ${last.text}`;
  if (viewing(workspaceId)) toast(what);
  else {
    const chat = state.chat.startsWith("file:") ? undefined : state.chat;
    const workspace = get().workspaces[workspaceId];
    void notify(workspace ? workspaceName(workspace) : "Chauffeur", what, { workspace: workspaceId, chat }, "comments");
  }
}

// --- mentions (docs/adr/mentions-in-share-comments.md) ---

/** The user's mentions, read from the daemon (at each connection: its events say what changes). */
async function loadMentions() {
  try {
    const result = await client.call("mentions.list", {});
    set({ mentions: result.mentions, mentionsConnection: result.connection });
  } catch (error) {
    // A daemon without mentions, or none yet: the list stays empty.
    console.warn("the mentions", errorMessage(error));
  }
}

// --- the tools connected once for every agent; the user's gestures on them are in `state/agentTools.ts` ---

/** Read at each connection: an event tells each change. A daemon that has none, or that is older, leaves the list empty. */
async function loadAgentTools() {
  const tools = await client.call("connections.list", {}).then((answer) => answer.tools, () => []);
  set({ agentTools: tools });
}

// --- the Inbox (docs/adr/inbox.md); its items and actions are in `state/inbox.ts` ---

const reviewGate = new SnapshotGate();
let reviewTimer: ReturnType<typeof setTimeout> | undefined;

function pollReviews() {
  clearTimeout(reviewTimer);
  const info = get().reviews;
  if (info?.running || info?.subjects?.some((s) => s.code_fix?.state === "preparing")) {
    reviewTimer = setTimeout(loadReviews, 3000);
  }
}

async function readReviews() {
  const ticket = reviewGate.issue();
  try {
    const reviews = await client.call("reviews.info", {});
    if (reviewGate.accept(ticket)) set({ reviews, reviewsError: null });
  } catch (error) {
    if (reviewGate.isLatest(ticket)) set({ reviewsError: errorMessage(error) });
  } finally {
    pollReviews();
  }
}

export function loadReviews() {
  reviewGate.whenFree(readReviews);
}

/** Each reply replaces the whole list. Keep reads behind writes, even when two answers follow quickly. */
export async function changeReviews(send: () => Promise<ReviewsInfo>): Promise<ReviewsInfo> {
  while (reviewGate.mutating) await new Promise<void>((resolve) => reviewGate.whenFree(resolve));
  const ticket = reviewGate.beginMutation();
  try {
    const reviews = await send();
    if (reviewGate.accept(ticket)) set({ reviews, reviewsError: null });
    return reviews;
  } finally {
    reviewGate.endMutation();
    pollReviews();
  }
}

export async function loadInboxLater() {
  try {
    set({ inboxLater: (await client.call("inbox.later", {})).later });
  } catch (error) {
    console.warn("what was put off", errorMessage(error));
  }
}

/**
 * Has the daemon keep until when an item is put off or a reminder is for; null takes it out. Gives it as the
 * daemon keeps it. Throws when refused, the list then as the daemon has it.
 */
export async function setInboxLater(key: string, kept: Omit<InboxLater, "key"> | null): Promise<InboxLater | null> {
  // Shown at once; the daemon then tells every client, this one too.
  const shown = kept && { ...kept, key };
  set((s) => ({ inboxLater: [...s.inboxLater.filter((entry) => entry.key !== key), ...(shown ? [shown] : [])] }));
  try {
    // One that had come, put back: told where it was told already.
    const to_tell = kept?.came_at ? (kept.to_tell ?? []) : undefined;
    const { later } = await client.call("inbox.set_later", { key, at: kept?.at ?? undefined, until: kept?.until, to_tell });
    const made = later.find((entry) => entry.key === key) ?? null;
    if (made) set((s) => ({ inboxLater: s.inboxLater.map((entry) => (entry === shown ? made : entry)) }));
    return made;
  } catch (error) {
    set((s) => ({ inboxLater: s.inboxLater.filter((entry) => entry.key !== key) }));
    await loadInboxLater();
    throw error;
  }
}

/** Takes out the reminders that came of a workspace and of its conversation `chat`: the user is there, or dealt with it. */
export async function dropReminders(workspace: string, chat: string | null | undefined): Promise<void> {
  const now = new Date();
  const came = get().inboxLater.filter((entry) => {
    const about = remindedOf(entry.key);
    return about?.workspace === workspace && (!about.chat || about.chat === chat) && isBack(entry, now);
  });
  await Promise.all(came.map(({ key }) => setInboxLater(key, null)));
}

/** The mentions changed: the new ones are told, as a toast, or a notification when the window is not in front. */
function mentionsChanged(mentions: Mentioned[], fresh: readonly string[]) {
  set({ mentions });
  for (const id of fresh) {
    const mention = mentions.find((m) => m.id === id);
    if (!mention || mention.seen) continue;
    const what = mentionText(mention);
    if (windowFocused() && (!macDesktop || !bannerEnabled("comments") || (mention.chat && lookingAtChat(mention.chat)))) toast(what);
    else if (bannerEnabled("comments")) {
      void notify("Chauffeur", what, { mention: id }, "comments");
      playNotificationSound().catch(() => {});
    }
  }
}

/**
 * Comments that did not mention the user waited for their share to be quiet: told once, as a
 * toast, or a notification when the window is not in front (docs/adr/untagged-comments-digest.md).
 */
function commentsWaited(digests: CommentsDigest[]) {
  for (const digest of digests) {
    const what = digestText(digest);
    if (windowFocused()) toast(what);
    else void notify("Chauffeur", what, undefined, "comments");
  }
}

/**
 * The memory guard warned, or memory came back under its limit (docs/adr/memory-guard.md): the
 * sidebar's card shows the warning, and a notification tells it when the window is not in front.
 */
function memoryPressure(warning: MemoryWarning | null) {
  set({ memoryWarning: warning });
  if (!warning || windowFocused()) return;
  void notify("Chauffeur", warningNotification(warning, (id) => {
    const workspace = get().workspaces[id];
    return workspace && workspaceName(workspace);
  }));
  playNotificationSound().catch(() => {});
}

/** The user closed the memory guard's card: it comes back at the guard's next warning. */
export function dismissMemoryWarning() {
  set((s) => ({ memoryWarning: null, memoryWarningDismissed: s.memoryWarning }));
}

/** Reads which cloud workers are left on; `tell` notifies of those that just were. */
async function loadWorkersStillOn(tell = false) {
  try {
    const workers = stillOn((await client.call("worker.list", {})).workers);
    const known = get().workersStillOn;
    set({ workersStillOn: workers });
    if (!tell || windowFocused()) return;
    const french = navigator.language.startsWith("fr");
    const copy = workerCopy(french);
    for (const worker of workers) {
      if (known.some((w) => w.name === worker.name)) continue;
      void notify(copy.stillOnTitle(worker.name), copy.stillOn(worker.name, hourly(worker.hourly_usd, french)));
      playNotificationSound().catch(() => {});
    }
  } catch (error) {
    console.warn("the cloud workers left on", errorMessage(error));
  }
}

/** The guard's warning standing now, for an app that connects after it was given. */
async function loadMemoryWarning() {
  try {
    const { warning } = await client.call("memory_guard.state", {});
    set((s) => ({ memoryWarning: standingWarning(warning, s.memoryWarningDismissed) }));
  } catch (error) {
    // A daemon without the guard's state: the next `memory_pressure` shows its warning.
    console.warn("the memory guard's state", errorMessage(error));
  }
}

/** A mention's thread was opened: it is read, here and on the share service. */
export async function markMentionSeen(id: string) {
  const mention = get().mentions.find((m) => m.id === id);
  if (!mention || mention.seen) return;
  set((s) => ({ mentions: s.mentions.map((m) => (m.id === id ? { ...m, seen: true } : m)) }));
  try {
    const result = await client.call("mentions.seen", { id });
    set({ mentions: result.mentions, mentionsConnection: result.connection });
  } catch (error) {
    console.warn("marking a mention read", errorMessage(error));
  }
}

/**
 * Opens a mention's thread: on the user's own share, its design chat's canvas, or the shared
 * workspace's chat, when the app knows which chat it is; else the share's page in the browser.
 */
export function openMention(mention: Mentioned) {
  void markMentionSeen(mention.id);
  const state = get();
  // Only the owner's daemon holds a design chat's share state, and the chats of a shared
  // workspace: one that has them is the user's own.
  const shared = mention.place === "design" ? Object.values(state.designShares).find((d) => d.share?.id === mention.share_id) : undefined;
  const chat = shared ? state.chats[shared.chat] : mention.place === "workspace" && mention.chat ? state.chats[mention.chat] : undefined;
  if (chat) {
    selectWorkspace(chat.workspace_id);
    selectChat(chat.workspace_id, chat.id);
    setTab(chat.workspace_id, "chat");
    set({ threadTarget: { chat: chat.id, thread: mention.thread } });
    return;
  }
  void openExternal(mention.url);
}

/** The canvas, or the chat, showed the thread asked for. */
export function openThreadDone() {
  set({ threadTarget: null });
}

/** The screens of the page a design chat's canvas shows, for the header's Open › Browser. */
export function setCanvasPage(chatId: string, screens: PageScreen[]) {
  const current = get().canvasPage[chatId];
  if (current && current.length === screens.length && current.every((s, i) => s.file === screens[i].file && s.url === screens[i].url)) {
    return;
  }
  set((s) => ({ canvasPage: { ...s.canvasPage, [chatId]: screens } }));
}

/** ⌘\ on a design chat: hides or shows its chat column, the canvas taking the whole width. */
export function toggleDesignChat(hidden = !get().designChatHidden) {
  try {
    localStorage.setItem(DESIGN_CHAT_HIDDEN_KEY, hidden ? "1" : "0");
  } catch {
    // Storage full or unavailable: it holds until the app restarts.
  }
  set({ designChatHidden: hidden });
}

/**
 * "Send to source chat" (story 47): the message goes below the chat's draft and the files after its
 * own, then the chat shows (reopened if closed). Nothing is sent. `target` null starts a new chat for
 * it. Whether it went: the user was told why not.
 */
export async function sendToChat(workspaceId: string, target: ChatInfo | null, message: string, files: PendingImage[] = []): Promise<boolean> {
  const chat = target ?? (await newChat(workspaceId));
  if (!chat) return false;
  // Before the chat shows: its composer reads its draft when it mounts.
  if (message) drafts.setText(chat.id, appendDraft(drafts.text(chat.id), message));
  if (files.length > 0) drafts.setFiles(chat.id, [...drafts.files(chat.id), ...files]);
  if (chat.closed) await reopenChat(chat.id);
  else selectChat(workspaceId, chat.id);
  set((s) => viewShown(s, workspaceId, "chat"));
  return true;
}

/** Starts a chat with the agent and the model new chats have; null when it could not, the user having been told. */
async function newChat(workspaceId: string): Promise<ChatInfo | null> {
  try {
    const { loadout, models } = get();
    const choice = initialChoice(effectiveLoadout(loadout, models), get().chatDefault);
    const chat = await client.call("chat.create", {
      workspace: workspaceId,
      agent: choice.agent,
      model: choice.model ?? undefined,
      effort: choice.effort ?? undefined,
      fast: choice.fast || undefined,
    });
    upsertChats([chat]);
    return chat;
  } catch (error) {
    toast(`Could not start a chat: ${errorMessage(error)}`, "error");
    return null;
  }
}

/** Asks something of the agent in a new chat, which the workspace then shows; false when it could not. */
export async function askInNewChat(workspaceId: string, message: string): Promise<boolean> {
  const chat = await newChat(workspaceId);
  if (!chat) return false;
  selectChat(workspaceId, chat.id);
  set((s) => viewShown(s, workspaceId, "chat"));
  return sendNow(chat, message);
}

/**
 * A design chat's own buttons ("Send N new to the agent", "Keep these"; story 51): the message is
 * sent to the chat, queued for after the agent's turn when it works; the draft is left alone.
 */
export async function sendNow(chat: Pick<ChatInfo, "id">, message: string): Promise<boolean> {
  try {
    await client.call("chat.send", { chat: chat.id, text: message, mode: "queue" });
    return true;
  } catch (error) {
    toast(`Could not send: ${errorMessage(error)}`, "error");
    return false;
  }
}

export function upsertWorkspace(workspace: WorkspaceInfo) {
  const before = get().workspaces;
  set((s) => ({ workspaces: { ...s.workspaces, [workspace.id]: workspace } }));
  leaveWhenArchiving(before, workspace);
}

/** The archives this window asked for and that go on: the daemon starts others by itself. */
const archivingHere = new Set<string>();

/** Starts archiving the workspace in the background and returns any refusal. */
export async function archiveWorkspace(workspace: WorkspaceInfo, force = false): Promise<string | null> {
  archivingHere.add(workspace.id);
  try {
    const archiving = await client.call("workspace.archive", { workspace: workspace.id, force, background: true });
    upsertWorkspace(archiving);
    if (archiving.moved_to) {
      toast(transferCopy(navigator.language.startsWith("fr")).archivingStarted(workspaceName(archiving), archiving.moved_to));
    }
    return null;
  } catch (error) {
    archivingHere.delete(workspace.id);
    return errorMessage(error);
  }
}

/**
 * A workspace leaves the sidebar as soon as it starts archiving (that goes on in the background):
 * the one the user was looking at gives way to its neighbour in the list.
 */
function leaveWhenArchiving(before: Record<string, WorkspaceInfo>, workspace: WorkspaceInfo) {
  if (workspace.state !== "archiving" || get().selectedId !== workspace.id) return;
  const next = neighbourOf(before, workspace.id, get().sections, get().routines);
  if (next === undefined) return;
  // Archiving goes on in the background: whatever is over the workspace stays there.
  set(selection(next));
}

/** The tab the window is on: the chat shown in the workspace it shows, whatever is over them. */
function tabInFront(s: AppState): string | null {
  const workspace = shownWorkspace(s);
  return workspace ? (shownChatOf(s, workspace)?.id ?? null) : null;
}

/** Chats this window is closing: none keeps its tab. */
const closing = new Set<string>();

function closesInFront(s: AppState, chat: ChatInfo): boolean {
  return chat.closed && !!chat.parent_chat && s.chats[chat.id]?.closed === false && !closing.has(chat.id) && tabInFront(s) === chat.id;
}

useApp.subscribe((s) => {
  if (s.heldTab && tabInFront(s) !== s.heldTab) set({ heldTab: null });
});

export function upsertChats(chats: ChatInfo[], at = new Date().toISOString()) {
  if (chats.length === 0) return;
  set((s) => {
    const next = { ...s.chats };
    const turnsStarted = { ...s.turnsStarted };
    for (const chat of chats) {
      const started = turnStart(s.chats[chat.id]?.status, chat.status, turnsStarted[chat.id], at);
      if (started) turnsStarted[chat.id] = started;
      else delete turnsStarted[chat.id];
      next[chat.id] = chat;
    }
    return { chats: next, turnsStarted, heldTab: chats.find((chat) => closesInFront(s, chat))?.id ?? s.heldTab };
  });
}

/** The lists of chats on their way, by workspace. */
const listing = new Map<string, Promise<void>>();

/**
 * Every chat of a workspace, closed ones too, into the store: its views count and show them. Asked for by
 * several at once, it is read once; what the registry told of a chat meanwhile is newer.
 */
export function loadChats(workspaceId: string): Promise<void> {
  const known = get().chats;
  const read =
    listing.get(workspaceId) ??
    client
      .call("chat.list", { workspace: workspaceId, all: true })
      .then((result) => upsertChats(result.chats.filter((chat) => get().chats[chat.id] === known[chat.id])))
      .catch(() => {})
      .finally(() => listing.delete(workspaceId));
  listing.set(workspaceId, read);
  return read;
}

/** A chat deleted (here or elsewhere): out of the store, its draft forgotten. */
export function removeChat(chatId: string) {
  set((s) => {
    const { [chatId]: _, ...turnsStarted } = s.turnsStarted;
    return { ...withoutChat(s, chatId), turnsStarted };
  });
  drafts.setText(chatId, "");
  drafts.setFiles(chatId, []);
}

/** Chats closed from this window, the last one last: ⇧⌘T reopens from the end. */
export const closedHere: string[] = [];

/** Changes a chat's title; empty gives back the automatic one. */
export async function renameChat(chatId: string, title: string): Promise<void> {
  try {
    upsertChats([await client.call("chat.rename", { chat: chatId, title })]);
  } catch (error) {
    toast(`Could not rename the chat: ${errorMessage(error)}`, "error");
  }
}

/** Closes a chat (its conversation kept); `force` stops its agent first. Whether it closed. */
export async function closeChat(chatId: string, force: boolean): Promise<boolean> {
  closing.add(chatId);
  try {
    upsertChats([await client.call("chat.close", { chat: chatId, force })]);
    closedHere.push(chatId);
    return true;
  } catch (error) {
    toast(`Could not close the chat: ${errorMessage(error)}`, "error");
    return false;
  } finally {
    closing.delete(chatId);
  }
}

/** Puts a closed chat back among the tabs and shows it. */
export async function reopenChat(chatId: string): Promise<void> {
  try {
    const chat = await client.call("chat.reopen", { chat: chatId });
    upsertChats([chat]);
    selectChat(chat.workspace_id, chat.id);
    const index = closedHere.lastIndexOf(chatId);
    if (index >= 0) closedHere.splice(index, 1);
  } catch (error) {
    toast(`Could not reopen the chat: ${errorMessage(error)}`, "error");
  }
}

/**
 * Forks a chat into a new tab, with its conversation so far or up to the end of its turn `turn`,
 * and shows the fork; into `agent` when given, the other one reading the conversation as text.
 */
export async function forkChat(chatId: string, turn?: number, agent?: AgentKind): Promise<void> {
  try {
    const chat = await client.call("chat.fork", { chat: chatId, ...(turn === undefined ? {} : { turn }), ...(agent ? { agent } : {}) });
    upsertChats([chat]);
    selectChat(chat.workspace_id, chat.id);
  } catch (error) {
    toast(`Could not fork the chat: ${errorMessage(error)}`, "error");
  }
}

/** Deletes a chat and its conversation for good; `force` stops its agent first. Whether it went. */
export async function deleteChat(chatId: string, force: boolean): Promise<boolean> {
  try {
    await client.call("chat.delete", { chat: chatId, force });
    removeChat(chatId);
    return true;
  } catch (error) {
    toast(`Could not delete the chat: ${errorMessage(error)}`, "error");
    return false;
  }
}

const repoLoads = new Map<string, Promise<void>>();
let repoLoadVersion = 0;

export function loadRepos(refresh = false): Promise<void> {
  return readRepos("repos.cached", refresh);
}

export function loadAllRepos(refresh = false): Promise<void> {
  return readRepos("repos.list", refresh);
}

export function rememberRepos(repos: RepoInfo[]) {
  set((state) => ({ repos: mergeRepos(state.repos ?? [], repos) }));
}

function readRepos(method: "repos.cached" | "repos.list", refresh: boolean): Promise<void> {
  const existing = repoLoads.get(method);
  if (existing && !refresh) return existing;
  const version = ++repoLoadVersion;
  const request = client.call(method, { refresh }).then((result) => {
    if (version !== repoLoadVersion) return;
    set((state) => ({
      repos: refresh || method === "repos.list" ? result.repos : mergeRepos(result.repos, state.repos ?? []),
      reposError: null,
      reposRevision: state.reposRevision + (refresh ? 1 : 0),
      reposSources: result.github_sources ?? true,
      reposSync: { refreshedAt: result.refreshed_at ?? null, githubError: result.github_error ?? null },
    }));
  }).catch((error: unknown) => {
    if (version === repoLoadVersion) set({ reposError: errorMessage(error) });
  }).finally(() => {
    if (repoLoads.get(method) === request) repoLoads.delete(method);
  });
  repoLoads.set(method, request);
  return request;
}

let modelRequest = 0;
export async function loadModels(refresh = false, supersede = false) {
  if (get().modelsLoading && !refresh && !supersede) return;
  const request = ++modelRequest;
  set({ modelsLoading: true });
  try {
    const result = await client.call("models.list", { refresh });
    if (request === modelRequest) set({ models: result.agents });
  } catch (error) {
    if (request === modelRequest) toast(`Could not list the models: ${errorMessage(error)}`, "error");
  } finally {
    if (request === modelRequest) set({ modelsLoading: false });
  }
}

/** Whose commands `/` lists: a workspace's chats, or those of a workspace not created yet, by its repos. */
export type CommandsSource = { agent: AgentKind } & ({ workspaceId: string } | { repos: string[] });

export function commandsKey(source: CommandsSource): string {
  return "workspaceId" in source
    ? `${source.workspaceId}/${source.agent}`
    : `repos:${source.repos.join(",")}/${source.agent}`;
}

/** A workspace's `/` commands are listed again when older than this; skills rarely change. */
const COMMANDS_TTL_MS = 60_000;

/** Lists what `/` offers in chats of `source`, unless a fresh list is at hand. */
export async function loadCommands(source: CommandsSource) {
  const key = commandsKey(source);
  const current = get().commands[key];
  if (current && (current.loading || Date.now() - current.at < COMMANDS_TTL_MS)) return;
  const store = (list: Partial<SlashCommandList>) =>
    set((s) => ({
      commands: {
        ...s.commands,
        [key]: { ...(s.commands[key] ?? { commands: [], loading: false, error: null, at: 0 }), ...list },
      },
    }));
  store({ loading: true });
  try {
    const result =
      "workspaceId" in source
        ? await client.call("commands.list", { workspace: source.workspaceId, agent: source.agent })
        : await client.call("commands.for_repos", { repos: source.repos, agent: source.agent });
    store({ commands: result.commands, loading: false, error: null, at: Date.now() });
  } catch (error) {
    store({ loading: false, error: errorMessage(error), at: Date.now() });
  }
}

export async function loadLoadout() {
  try {
    const result = await client.call("loadout.get", {});
    set({ loadout: result.entries });
  } catch (error) {
    toast(`Could not read the model loadout: ${errorMessage(error)}`, "error");
  }
}

export async function saveLoadout(entries: LoadoutEntry[]) {
  const { loadout: previous, models, chatDefault } = get();
  try {
    // The composer and Settings both edit shortcuts. Preserve the implicit choice
    // before either can reorder it, including an unsaved catalog default.
    const first = effectiveLoadout(previous, models)[0];
    if (!chatDefault && first) {
      const current = await client.call("settings.get", {});
      if (!current.chat_default) await client.call("settings.set", { chat_default: first });
      set({ chatDefault: current.chat_default ?? first });
    }
    set({ loadout: entries });
    await client.call("loadout.set", { entries });
    return true;
  } catch (error) {
    set({ loadout: previous });
    toast(`Could not save the model loadout: ${errorMessage(error)}`, "error");
    return false;
  }
}

export async function refreshWorkspaces() {
  try {
    const result = await client.call("workspace.list", { include_archived: true });
    const workspaces: Record<string, WorkspaceInfo> = {};
    for (const workspace of result.workspaces) workspaces[workspace.id] = workspace;
    set({ workspaces, sections: result.sections ?? [], workspacesLoaded: true });
    // The registry lists workspaces, but the Inbox and the Dock count individual conversations.
    for (const w of result.workspaces) {
      if (w.state === "ready" && (w.activity === "needs_input" || (w.unread && !w.daily_review_date))) void loadChats(w.id);
    }
  } catch (error) {
    toast(`Could not list workspaces: ${errorMessage(error)}`, "error");
  }
}

/** What was told of automations (null: gone) while their list is being read: newer than the list. */
let toldMeanwhile: Record<string, RoutineInfo | null> | null = null;

export async function loadRoutines() {
  const told: typeof toldMeanwhile = {};
  toldMeanwhile = told;
  try {
    const result = await client.call("routine.list", {});
    // Read again since: that answer is the newer one.
    if (toldMeanwhile !== told) return;
    setRoutines({ ...Object.fromEntries(result.routines.map((routine) => [routine.id, routine])), ...told });
  } catch (error) {
    toast(`Could not list the automations: ${errorMessage(error)}`, "error");
  } finally {
    if (toldMeanwhile === told) toldMeanwhile = null;
  }
}

const setRoutines = (routines: Record<string, RoutineInfo | null>) =>
  set({ routines: Object.fromEntries(Object.entries(routines).filter((entry): entry is [string, RoutineInfo] => entry[1] !== null)) });

function routineTold(id: string, routine: RoutineInfo | null) {
  if (toldMeanwhile) toldMeanwhile[id] = routine;
  setRoutines({ ...get().routines, [id]: routine });
}

export const upsertRoutine = (routine: RoutineInfo) => routineTold(routine.id, routine);

/** How many times each workspace filed as an automation's was looked for in their list. */
const lookedFor = new Map<string, number>();

/** A workspace that looks like an automation's not told of yet; a few times only, since it may be the user's own. */
function lookForItsRoutine(workspace: string) {
  const times = lookedFor.get(workspace) ?? 0;
  if (times >= 5) return;
  lookedFor.set(workspace, times + 1);
  void loadRoutines();
}

/**
 * Makes a draft routine from a chat (docs/adr/routines.md): a workspace of its own, created with
 * its worktrees, then shown in Automations while its refining chat drafts the file.
 */
export async function makeRoutine(chat: ChatInfo) {
  toast("Making an automation from this chat: creating its workspace…");
  try {
    const routine = await client.call("routine.create", { chat: chat.id });
    upsertRoutine(routine);
    openAutomation(routine.id);
  } catch (error) {
    toast(`Could not make an automation from this chat: ${errorMessage(error)}`, "error");
  }
}

export async function loadRoutineFind() {
  try {
    set({ routineFind: await client.call("routine.suggestions", {}) });
  } catch (error) {
    toast(`Could not read the suggested automations: ${errorMessage(error)}`, "error");
  }
}

export function showNewRoutine(shown: boolean, description = "") {
  set({ newRoutineShown: shown, newRoutinePrefill: description });
}

/** Makes a routine by hand, then shows it in Automations; false when refused. */
export async function createRoutineByHand(params: RoutineCreateByHandParams): Promise<boolean> {
  try {
    const routine = await client.call("routine.create_by_hand", params);
    upsertRoutine(routine);
    set({ newRoutineShown: false });
    openAutomation(routine.id);
    return true;
  } catch (error) {
    toast(`Could not make the automation ${params.name.trim()}: ${errorMessage(error)}`, "error");
    return false;
  }
}

export function showFindRoutines(shown: boolean) {
  set({ findRoutinesShown: shown });
}

/** Starts Find routines; its suggestions come with `routine_suggestions_changed`. */
export async function findRoutines(params: RoutineFindParams): Promise<boolean> {
  try {
    set({ routineFind: await client.call("routine.find", params) });
    return true;
  } catch (error) {
    toast(`Could not look for automations: ${errorMessage(error)}`, "error");
    return false;
  }
}

/** Makes a suggestion a draft routine, then shows it in Automations. */
export async function createSuggestedRoutine(suggestion: RoutineSuggestion) {
  toast(`Making the automation ${suggestion.spec.name}: creating its workspace…`);
  try {
    const routine = await client.call("routine.suggestion_create", { suggestion: suggestion.id });
    upsertRoutine(routine);
    set({ findRoutinesShown: false });
    openAutomation(routine.id);
  } catch (error) {
    toast(`Could not make the automation ${suggestion.spec.name}: ${errorMessage(error)}`, "error");
  }
}

/** Keeps a suggestion for later, or ignores it for good. */
export async function setSuggestion(suggestion: RoutineSuggestion, state: "later" | "ignored") {
  try {
    set({ routineFind: await client.call("routine.suggestion_set", { suggestion: suggestion.id, state }) });
  } catch (error) {
    toast(`Could not ${state === "later" ? "keep" : "ignore"} ${suggestion.spec.name}: ${errorMessage(error)}`, "error");
  }
}

// --- registry: workspaces and chats, unread markers, notifications ---

export function lookingAtChat(id: string) {
  const s = get();
  const workspace = conversationInFront(s);
  return windowFocused() && !!workspace && shownChatOf(s, workspace)?.id === id;
}

function onChatUpserted(chat: ChatInfo, at: string) {
  const state = get();
  const workspace = state.workspaces[chat.workspace_id];
  const ended = chatAttention(state.chats[chat.id]?.status, chat.status, workspace?.activity);
  // A turn that failed leaves its chat idle, as one that ended well.
  const attention = ended === "finished" && chat.last_turn_error != null ? "failed" : ended;
  upsertChats([chat], at);
  // Answered or written to, its agent goes on: what it ends on comes to the Inbox by itself.
  const before = state.chats[chat.id]?.status;
  if (before && !isAtWork(before) && isAtWork(chat.status)) dropReminders(chat.workspace_id, chat.id).catch(() => {});
  announceSettled(chat);
  // A server the agent needed while it was broken: said once, while the app is not in front
  // (in front, the chat's composer shows it).
  const needed = newlyNeeded(state.chats[chat.id]?.mcp_servers, chat.mcp_servers);
  if (needed.length > 0 && !windowFocused() && bannerEnabled("failed")) {
    const names = needed.map((server) => server.name).join(", ");
    const what = `${names} ${needed.length === 1 ? "is" : "are"} disconnected`;
    void notify(workspace ? workspaceName(workspace) : "Chauffeur", chat.title ? `${what}: ${chat.title} needs it` : what, { workspace: chat.workspace_id, chat: chat.id }, "failed");
    playNotificationSound().catch(() => {});
  }
  // First: most of what an agent at work sends has nothing to tell, and looking on screen goes over every chat.
  const alert = notificationAttention(attention, chat.routine_notification);
  if (!alert || !bannerEnabled(alert)) return;
  if (windowFocused() && (!macDesktop || lookingAtChat(chat.id))) return;
  void notifyAttention(chat, workspace ? workspaceName(workspace) : "Chauffeur", alert);
}

const isAtWork = (status: ChatInfo["status"]) => status === "working" || status === "starting";

async function notifyAttention(chat: ChatInfo, title: string, attention: Attention) {
  // What became of a run is said under its automation's name, in the words its agent gave the user.
  const ends = chat.routine_notification && RUN_ENDS[chat.routine_notification];
  const routine = ends ? routineOfWorkspace(get().routines, chat.workspace_id) : undefined;
  const said = routine?.last_run?.chat_id === chat.id ? routine.last_run.summary : undefined;
  const banner = said ? { body: said, subtitle: ends } : await chatBanner(chat, attention, ends);
  if (!banner) return;
  void notify(routine?.spec.name ?? title, banner.body, { workspace: chat.workspace_id, chat: chat.id }, attention, banner.subtitle);
  playNotificationSound().catch(() => {});
}

/** What a banner says of a chat, `what` became of it on a line of its own; null when the user is not told of what it waits for. */
export async function chatBanner(
  chat: ChatInfo,
  attention: Attention,
  what = attentionText(attention, AGENT_SHORT_NAMES[chat.agent], chat.running_tasks),
): Promise<{ body: string; subtitle?: string } | null> {
  // What the chat last said and asks. The banner still goes, with the chat's title, when it cannot be read.
  const said = await client.call("workspace.wait", { workspace: chat.id, timeout_secs: 0 }).catch(() => null);
  // A chat that only waits on a declared session's login notifies when the user turned it on.
  if (attention === "needs_input" && !get().notifySessions && said && onlySessionRequests(said.open_requests, chat.id)) return null;
  const text = (said && bannerText(attention, chat.id, said)) ?? chat.title;
  return text ? { body: text, subtitle: what } : { body: what };
}

function onRegistry(envelope: EventEnvelope) {
  const event = envelope.event;
  if (event.scope !== "registry") return;
  if (event.event.type === "workspace_upserted") {
    const workspace = event.event.workspace;
    const all = get().workspaces;
    const before = all[workspace.id];
    set((s) => ({ workspaces: { ...s.workspaces, [workspace.id]: workspace } }));
    if (isReviewConversation(workspace) && before?.activity === "working" && workspace.activity !== "working") void loadReviews();
    // The daemon archives the daily reviews the weekly one read, many at once: nothing to say, and
    // the one being read stays shown, archived.
    const byItself = isReviewConversation(workspace) && !archivingHere.has(workspace.id);
    if (!byItself) leaveWhenArchiving(all, workspace);
    if (before?.state === "archiving" && workspace.state !== "archiving") archivingHere.delete(workspace.id);
    // Archiving runs in the background: say how it ended.
    if (before?.state === "archiving" && workspace.state === "archived" && !byItself) toast(`${workspaceName(workspace)} archived`, "info", { label: "View archive", run: () => selectWorkspace(workspace.id) });
    if (before?.state === "archiving" && workspace.state === "cleanup_failed") {
      toast(`Could not archive ${workspaceName(workspace)}: ${workspace.last_error ?? "a cleanup step failed"}`, "error", {
        label: "Retry archive",
        run: async () => {
          const current = get().workspaces[workspace.id];
          if (current?.state !== "cleanup_failed") return;
          const refusal = await archiveWorkspace(current);
          if (refusal) toast(`Could not archive ${workspaceName(current)}: ${refusal}`, "error");
        },
      });
    }
    if (workspace.state !== "creating") forgetCreation(workspace.id);
    // Its automation is told of only once its agent has started, seconds later. Read as soon as the daemon has it, so that
    // the workspace is no row meanwhile: that is after its first news as ready, and before the next.
    if (workspace.state === "ready" && filedAsRoutine(workspace, get().sections) && !routineOfWorkspace(get().routines, workspace.id)) lookForItsRoutine(workspace.id);
  } else if (event.event.type === "chat_upserted") {
    onChatUpserted(event.event.chat, envelope.ts);
  } else if (event.event.type === "extensions_changed") {
    applyExtensions(event.event.extensions);
  } else if (event.event.type === "models_changed") {
    void loadModels(false, true);
  } else if (event.event.type === "loadout_changed") {
    set({ loadout: event.event.entries });
  } else if (event.event.type === "sections_changed") {
    set({ sections: event.event.sections });
  } else if (event.event.type === "routine_upserted") {
    const routine = event.event.routine;
    upsertRoutine(routine);
    const told = event.event.routine_notification;
    const missing = routine.last_run?.logins?.map((login) => login.label).join(" and ");
    if (told === "failed" && !windowFocused() && bannerEnabled("failed")) {
      void notify(routine.spec.name, routine.error ?? "The automation could not start");
      playNotificationSound().catch(() => {});
    } else if (told === "login" && missing && !windowFocused() && bannerEnabled("needs_input")) {
      void notify(routine.spec.name, `It goes on without ${missing} until you log in`, undefined, "needs_input", "Waits for a login");
      playNotificationSound().catch(() => {});
    }
  } else if (event.event.type === "routine_suggestions_changed") {
    const before = get().routineFind;
    const find = event.event.find;
    set({ routineFind: find });
    // The analysis just ended: say so when its dialog is not there to show it.
    if (before?.running && !find.running && !get().findRoutinesShown) {
      if (find.last_error) toast(`Could not find automations in your recent work: ${find.last_error}`, "error");
      else toast(find.last_found ? `Found ${find.last_found} automation${find.last_found === 1 ? "" : "s"} to propose in your recent work` : "Found nothing worth an automation in your recent work");
    }
  } else if (event.event.type === "routine_removed") {
    routineTold(event.event.routine_id, null);
  } else if (event.event.type === "identity_changed") {
    setIdentity(event.event.identity);
    void loadMentions();
  } else if (event.event.type === "mentions_changed") {
    mentionsChanged(event.event.mentions, event.event.new ?? []);
  } else if (event.event.type === "memory_pressure") {
    memoryPressure(event.event.warning);
  } else if (event.event.type === "comments_digest") {
    commentsWaited(event.event.digests);
  } else if (event.event.type === "account_changed") {
    // The reading says whether it is news (a replay after a reconnection is not).
    void loadUsage().catch(() => {});
  } else if (event.event.type === "login_ended") {
    const { agent, worker, success, error } = event.event;
    if (worker || !get().signingIn.includes(agent)) return;
    set((s) => ({ signingIn: s.signingIn.filter((a) => a !== agent) }));
    if (!success) toast(`${AGENT_NAMES[agent]} could not sign in: ${error ?? "try signing in again"}`, "error");
  } else if (event.event.type === "chat_removed") {
    const id = event.event.chat_id;
    removeChat(id);
    // The automation it was the last run of is not told of, though it has no result any more.
    const routine = Object.values(get().routines).find((one) => one.last_run?.chat_id === id);
    if (routine) void client.call("routine.get", { routine: routine.id }).then(upsertRoutine, () => {});
  } else if (event.event.type === "idle_reminder") {
    remindIdle(event.event.workspace_ids);
  } else if (event.event.type === "transfer_ended") {
    announceTransferEnded(event.event.transfer);
  } else if (event.event.type === "weekly_review_ready") {
    void loadReviews();
  } else if (event.event.type === "reviews_changed") {
    void loadReviews();
  } else if (event.event.type === "inbox_later_changed") {
    set({ inboxLater: event.event.later });
  } else if (event.event.type === "worker_stop_changed") {
    void loadWorkersStillOn(true);
  } else if (event.event.type === "connections") {
    set({ agentTools: event.event.tools });
  } else if (event.event.type === "remote_trust_changed") {
    // Settings › Connections reads the phones again.
    set((s) => ({ phoneTrust: s.phoneTrust + 1 }));
    if (event.event.added) tellPhoneAdded(event.event.added);
  } else {
    // A creation that failed: nothing of it is kept.
    const { workspace_id: id, slug, error } = event.event;
    set((s) => {
      const workspaces = { ...s.workspaces };
      delete workspaces[id];
      return { workspaces, selectedId: s.selectedId === id ? null : s.selectedId };
    });
    // The dialog it came from reopens, filled in, with the error; else a toast says it.
    const draft = forgetCreation(id);
    if (!error) return;
    if (draft && !get().createOpen) {
      set({ createRetry: { draft, error }, createOpen: true, createExplore: draft.explore, createParent: draft.parent, switcherOpen: false });
    } else {
      toast(`Could not create ${slug}: ${error}`, "error");
    }
  }
}

/** A phone reaches this computer from now on: told wherever the user is, should it not be theirs. */
function tellPhoneAdded(phone: string) {
  const text = `${phone} can now follow and drive your agents. If it is not yours, revoke it: Settings › Connections › Connect phone.`;
  toast(text, "info", { label: "Phone settings", run: () => openSettings(true, "mobile") });
  if (!windowFocused()) void notify("A phone was added", text);
}

/** Moved workspaces left an hour without activity: one notification for all of them, while the
 * sidebar and each one's banner show it until something happens there. */
function remindIdle(ids: string[]) {
  const idle = stillIdle(ids, get().workspaces);
  if (idle.length === 0) return;
  const text = transferCopy(navigator.language.startsWith("fr")).idleNotification(idle.map(workspaceName));
  if (windowFocused()) toast(text);
  else void notify("Chauffeur", text);
}

/** A transfer ended: a notification while the app is not in front, else a toast unless the user
 * looks at the workspace, whose header says it already. */
function announceTransferEnded(transfer: TransferInfo) {
  const workspace = get().workspaces[transfer.workspace_id];
  const name = workspace ? workspaceName(workspace) : transfer.slug;
  const ended = endedNotification(transfer, name, transferCopy(navigator.language.startsWith("fr")));
  if (!ended) return;
  if (!windowFocused()) {
    void notify("Chauffeur", ended.text, { workspace: transfer.workspace_id });
    playNotificationSound().catch(() => {});
  } else if (!viewing(transfer.workspace_id)) {
    toast(ended.text, ended.failed ? "error" : "info");
  }
}

let started = false;

/** Between two times the user's hand on the app asks whether what the network cut can go on. */
const RESUME_ASK_MS = 60_000;

/** The user is back: the chats whose turn failed on a network error resume it, once. */
function resumeFailedTurns() {
  if (get().connection.status !== "open") return;
  // A failure changes nothing for the user: the chat still waits for a message.
  client.call("chat.resume_failed", {}).catch(() => {});
}

async function openBanner(target: BannerTarget) {
  try {
    if (get().connection.status !== "open") {
      await new Promise<void>((resolve) => {
        const unsubscribe = useApp.subscribe((state) => {
          if (state.connection.status === "open") {
            unsubscribe();
            resolve();
          }
        });
      });
    }
    if ("mention" in target) {
      if (!get().mentions.some((m) => m.id === target.mention)) await loadMentions();
      const mention = get().mentions.find((m) => m.id === target.mention);
      if (mention) {
        set({ officeShown: false, linearMapShown: false });
        openMention(mention);
      } else toast("This mention is no longer available.", "error");
    } else if (target.chat) {
      await openReviewConversation(target.workspace, target.chat);
    } else if (target.workspace) {
      leaveOfficeFor(target.workspace);
    }
  } catch (error) {
    toast(`Could not open the notification: ${errorMessage(error)}`, "error");
  }
  // Last: closed first, it would show the workspace behind while the daemon answers.
  openSettings(false);
}

/** Connects to the daemon and follows the registry. Idempotent. */
export function startApp() {
  if (started) return;
  started = true;
  if (get().zoom !== 1) void setAppZoom(get().zoom);
  unlockAudio();
  void readClock();
  window.addEventListener("focus", () => {
    void readClock();
    if (get().connection.status === "open") {
      void loadAppearance();
      void loadExtensions().catch((error) => toast(`Could not load extensions: ${errorMessage(error)}`, "error"));
    }
    resumeFailedTurns();
  });
  // The network comes back while the user is in front of the app: they are back too.
  window.addEventListener("online", () => {
    if (windowFocused()) resumeFailedTurns();
  });
  // It says so of the Wi-Fi alone: a connection that was slow, or led nowhere, comes back without a
  // word. The user's hand on the app then asks, never a timer: the window stays in front without them.
  let asked = Date.now();
  const present = () => {
    if (Date.now() - asked < RESUME_ASK_MS) return;
    asked = Date.now();
    resumeFailedTurns();
  };
  for (const sign of ["pointermove", "keydown", "wheel"]) window.addEventListener(sign, present, { capture: true, passive: true });
  // A theme file the user's tools rewrite (a new wallpaper): read again every few seconds while
  // the app is in front.
  setInterval(() => {
    if (get().appearance?.terminal_theme && windowFocused() && get().connection.status === "open") void loadAppearance();
  }, 5000);
  client.onStateChange((connection) => {
    set({ connection });
    if (connection.status === "open") {
      // The automations first: the sidebar lists the workspaces that are none's.
      void loadRoutines().then(refreshWorkspaces);
      void loadRoutineFind();
      void loadLoadout();
      void loadAppearance();
      void loadIdentity();
      void loadMentions();
      void loadReviews();
      void loadInboxLater();
      void loadMemoryWarning();
      void loadWorkersStillOn();
      void loadAgentTools();
      void loadExtensions().catch((error) => toast(`Could not load extensions: ${errorMessage(error)}`, "error"));
      resumeFailedTurns();
      if (get().repos == null) void loadRepos();
      void loadModels(false, true);
    }
  });
  client.subscribe(
    { all: false, registry: true, workspaces: [], chats: [], ephemeral: false },
    onRegistry,
  );
  client.start();
  if (macDesktop) {
    let last: string | null | undefined = null;
    const sync = () => {
      const label = dockLabel(inboxCount(get()), useDesktopNotifications.getState());
      if (label === last) return;
      last = label;
      void setDockLabel(label).catch((error) => console.warn("Dock badge update failed", error));
    };
    useDesktopNotifications.subscribe(sync);
    useApp.subscribe(sync);
    sync();
    void listenForBanners(openBanner).catch((error) => console.warn("notification listener failed", error));
  }
  // The tray is told only when the count changes, and once after a reload of the page.
  let needing: number | null = null;
  useApp.subscribe((s) => {
    const count = inboxOf(s).filter((item) => groupOf(item) === "waiting").length;
    if (count === needing) return;
    needing = count;
    void setTrayAttention(count);
  });
  followWindowCover((covered) => set({ covered }));
}

// --- derived ---

/** The chat tab a workspace shows (whether or not its Chat view is the one on screen). */
export function shownChatOf(s: AppState, workspaceId: string): ChatInfo | null {
  return shownChat(openChats(chatsOf(s.chats, workspaceId), s.heldTab), s.selectedChat[workspaceId]);
}

/** The chat a workspace's view has on screen, in either pane; null while other views hide its Chat view. */
export function chatOnScreen(s: AppState, workspaceId: string): string | null {
  return chatViewShown(s, workspaceId) ? (shownChatOf(s, workspaceId)?.id ?? null) : null;
}

/** The design chat a workspace's main pane shows (its Chat view, on a design chat's tab), if any. */
export function designChatShown(s: AppState, workspaceId: string): string | null {
  if (mainView(s, workspaceId) !== "chat") return null;
  const chat = shownChatOf(s, workspaceId);
  return chat?.kind === "design" ? chat.id : null;
}

/** Workspaces in sidebar order: parents newest first, each followed by its children. */
export function chatsOf(chats: Record<string, ChatInfo>, workspaceId: string): ChatInfo[] {
  return Object.values(chats)
    .filter((c) => c.workspace_id === workspaceId)
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}

/** Shows a page in the main area; the workspace selected stays selected behind it. */
export function showPage(page: Page, automation: string | null = null, opened: ResultCard | null = null) {
  const s = get();
  const { brandEditor, officeShown, linearMapShown } = s;
  const beforeInbox = page === "inbox" && s.page !== "inbox" ? { page: s.page, automation: s.automation, opened: s.opened, brandEditor, officeShown, linearMapShown } : s.beforeInbox;
  set({ page, automation, opened, beforeInbox, brandEditor: null, officeShown: false, linearMapShown: false, switcherOpen: false, sidebarOver: null });
}

/** What the Inbox was opened from, when it is something else than the workspace selected. */
const openedFrom = ({ beforeInbox: from }: AppState) => (from && (from.page || from.brandEditor || from.officeShown || from.linearMapShown) ? from : null);

/** Whether something showed before the Inbox, to go back to. */
export const canLeaveInbox = (s: AppState): boolean => s.page === "inbox" && (openedFrom(s) !== null || !!s.workspaces[s.selectedId ?? ""]);

/** Back from the Inbox to where the user was (⌘I, Esc); nothing happens when that was nowhere. */
export function leaveInbox() {
  const s = get();
  if (!canLeaveInbox(s)) return;
  const from = openedFrom(s);
  if (from) set(from);
  else closePage();
}

/** The page the main area shows: the one opened, else the Inbox while no workspace is there to show, but at the very first launch. */
export function shownPage(s: AppState): Page | null {
  if (s.page || s.brandEditor || !s.workspacesLoaded) return s.page;
  return Object.keys(s.workspaces).length === 0 || (s.selectedId && s.workspaces[s.selectedId]) ? null : "inbox";
}

/** Shows an automation, by its routine's id. */
export function openAutomation(id: string) {
  showPage("automations", id);
}

/** Back to the workspace selected, which counts as looked at again. */
function closePage() {
  select(get().selectedId);
}

/** Shows a brand's editor in the main area: the chat that makes it beside its specimen and layouts. */
export function openBrandEditor(brand: { id: string; name: string }, chat: ChatInfo) {
  upsertChats([chat]);
  set({
    brandEditor: { brand: brand.id, name: brand.name, chat: chat.id, workspace: chat.workspace_id },
    settingsOpen: false,
    settingsSection: null,
    page: null,
    sidebarOver: null,
    officeShown: false, linearMapShown: false,
  });
}

export function closeBrandEditor() {
  set({ brandEditor: null });
}

/** Opens a live or archived review source at its cited event, preserving its closed state. */
export async function openReviewConversation(workspaceId: string, chatId: string, sourceSeq?: number): Promise<void> {
  const [workspace, result] = await Promise.all([
    client.call("workspace.get", {workspace: workspaceId}),
    client.call("chat.list", {workspace: workspaceId, all: true}),
  ]);
  if (!result.chats.some(c => c.id === chatId)) throw new Error("This source conversation is no longer available");
  upsertWorkspace(workspace);
  upsertChats(result.chats);
  leaveOfficeFor(workspaceId);
  if (sourceSeq !== undefined) openSearchMatch(workspaceId, chatId, sourceSeq, "");
  else {
    selectChat(workspaceId, chatId);
    setTab(workspaceId, "chat");
    clearSearchMatch();
  }
}
