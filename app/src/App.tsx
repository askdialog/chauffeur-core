import { createPortal } from "react-dom";
import { Plus, Telescope, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { CreateWorkspaceDialog } from "./components/CreateWorkspaceDialog";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { ForgeSetup } from "./components/ForgeSetup";
import { QuickSwitcher } from "./components/QuickSwitcher";
import { SettingsDialog } from "./components/SettingsDialog";
import { SpotlightGuide, SpotlightOnboarding, SpotlightSuggestion } from "./components/SpotlightExclusion";
import { FindRoutinesDialog } from "./components/FindRoutinesDialog";
import { FirstRun } from "./components/first-run/FirstRun";
import { NewRoutineDialog } from "./components/NewRoutineDialog";
import { PickTime } from "./components/PickTime";
import { TransferBatch } from "./components/TransferBatch";
import { AutomationsPage } from "./components/automations/AutomationsPage";
import { InboxPage } from "./components/inbox/InboxPage";
import { Rail } from "./components/rail/Rail";
import { AddToChatDialog } from "./components/results/AddToChatDialog";
import { ReviewsPage } from "./components/ReviewsPage";
import { SharingPage } from "./components/SharingPage";
import { Sidebar } from "./components/Sidebar";
import { Button, cx, EmptyState, Kbd } from "./components/ui";
import { useToastPlace } from "./components/useToastPlace";
import { WorkspaceView } from "./components/WorkspaceView";
import { checkForUpdates } from "./lib/checkForUpdates";
import { EXTENSION_PAGES, viewAvailable } from "./lib/extensions";
import { onMenuAction, openMobileConnection } from "./lib/native";
import {
  client,
  dismissToast,
  goInHistory,
  goToWorkspace,
  leaveInbox,
  openCreate,
  openReviewConversation,
  openSettings,
  openSwitcher,
  type Page,
  requestFiles,
  selectWorkspace,
  showLinearMap,
  showOffice,
  shownPage,
  showPage,
  startApp,
  toggleSidebar,
  useApp,
  zoomApp,
} from "./state/app";
import { digitOf, fromTerminal, hasMod, historyKey, kbd } from "./lib/keys";
import { type Id, pressed } from "./lib/shortcuts";
import { useSpotlight } from "./state/spotlight";
import { sendToastReport, type Toast, useToasts } from "./state/toasts";
import { sidebarGroups, visibleRows } from "./lib/workspaceOrder";

import { ExtensionPageView, GlobalExtensionView } from "./extensions";
import { BrandEditor } from "./components/BrandEditor";
import { useSidebarPrOverview } from "./state/workspacePrs";
import { setFirstRun, useFirstRun, useFollowFirstRun } from "./state/firstRun";
import { refreshGitlab } from "./state/gitlab";
import { useReadInFront } from "./state/reading";
import { followReminders } from "./state/reminders";
import { useFollowUpdate } from "./state/update";
import { useFollowUsage } from "./state/usage";

export function App() {
  useEffect(() => {
    startApp();
    followReminders();
    void refreshGitlab();
  }, []);
  useShortcuts();
  useReadInFront();
  // A restart planned onto an update happens from the Office and the Linear Map too, which have no sidebar.
  useFollowUpdate();
  useFollowFirstRun();

  const workspace = useApp((s) => (s.selectedId ? s.workspaces[s.selectedId] : undefined));
  const connected = useApp((s) => s.connection.status === "open");
  const loaded = useApp((s) => s.workspacesLoaded);
  const sidebarOver = useApp((s) => s.sidebarOver !== null);
  const rowsShown = useApp((s) => !s.officeShown && (!s.sidebarFolded || s.sidebarOver !== null));
  const page = useApp(shownPage);
  const officeShown = useApp((s) => s.officeShown);
  const linearMapShown = useApp((s) => s.linearMapShown);
  const showPrs = useApp((s) => !!s.appearance?.sidebar_pr_status);
  useSidebarPrOverview(rowsShown && showPrs);
  const brandEditor = useApp((s) => s.brandEditor);
  const firstRun = useFirstRun((s) => s.state?.phase);
  const steps = firstRun === "steps";
  // The Office is there only while it shows: closed, it lets go of its scene, models and textures,
  // so that it costs nothing to whoever does not look at it.

  return (
    <div className="flex h-full">
      {/* The 3D view has its own bar of workspaces, at its top. */}
      {!officeShown && !linearMapShown && !steps && <FoldingSidebar />}
      {/* Behind the sidebar opened over it, the page is out of reach. */}
      <main className="relative flex min-w-0 flex-1 flex-col" inert={sidebarOver}>
        <ConnectionBanner />
        {officeShown && (
          <div className="relative min-h-0 flex-1" data-testid="office-view">
            <ErrorBoundary>
              <GlobalExtensionView id="office" />
            </ErrorBoundary>
          </div>
        )}
        {linearMapShown && !officeShown && (
          <div className="relative min-h-0 flex-1" data-testid="linear-map-view">
            <ErrorBoundary>
              <GlobalExtensionView id="linear_map" />
            </ErrorBoundary>
          </div>
        )}
        {officeShown || linearMapShown ? null : steps ? <ErrorBoundary><FirstRun /></ErrorBoundary> : brandEditor ? <ErrorBoundary key={brandEditor.chat}><BrandEditor editor={brandEditor} /></ErrorBoundary> : page ? <ErrorBoundary key={page}><MainPage page={page} /></ErrorBoundary> : workspace ? (
          <ErrorBoundary key={workspace.id}>
            <WorkspaceView workspace={workspace} />
          </ErrorBoundary>
        ) : (
          <EmptyState title={loaded ? "Welcome to Chauffeur" : connected ? "Loading workspaces…" : "Workspaces unavailable while disconnected"}>
            {loaded && (
              <div className="flex flex-col items-center gap-3">
                {firstRun !== "later" && <ForgeSetup />}
                <SpotlightOnboarding />
                <span>A workspace is a copy of your code for one piece of work: an agent changes it there, never in your folders.</span>
                <div className="flex items-center gap-2">
                  {firstRun === "later" && <Button variant="primary" onClick={() => void setFirstRun({ later: false })}>Finish setting up</Button>}
                  <Button variant={firstRun === "later" ? "secondary" : "primary"} onClick={() => openCreate()}>
                    <Plus size={13} /> New workspace <Kbd>{kbd("⌘N")}</Kbd>
                  </Button>
                  <Button onClick={() => openCreate(true, true)} title="Ask about the code at each repo's base branch, read-only">
                    <Telescope size={13} /> Explore <Kbd>{kbd("⇧⌘N")}</Kbd>
                  </Button>
                </div>
              </div>
            )}
          </EmptyState>
        )}
      </main>
      <CreateWorkspaceDialog />
      <QuickSwitcher />
      <SettingsDialog />
      <SpotlightGuide />
      <FindRoutinesDialog />
      <NewRoutineDialog />
      <PickTime />
      <AddToChatDialog />
      <TransferBatch />
      <Toasts />
    </div>
  );
}

/** The sidebar, open or folded to its rail. The agents' logins it tells of are followed in both. */
function FoldingSidebar() {
  const folded = useApp((s) => s.sidebarFolded);
  useFollowUsage();
  // Read before the one shown goes, and the keyboard's place with it: it goes to the button that undoes it.
  const focused = !!document.activeElement?.closest("[data-sidebar]");
  useLayoutEffect(() => {
    if (focused) document.querySelector<HTMLElement>("[data-folds-sidebar]")?.focus();
  }, [folded]);
  return folded ? <Rail /> : <Sidebar />;
}

function MainPage({ page }: { page: Page }) {
  switch (page) {
    case "inbox":
      return <InboxPage />;
    case "automations":
      return <AutomationsPage />;
    case "reviews":
      return <ReviewsPage onOpenSource={openReviewConversation} />;
    case "sharing":
      return <SharingPage />;
    default:
      return <ExtensionPageView page={page} />;
  }
}

function useShortcuts() {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const on = (id: Id) => pressed(event, id);
      const extensionPage = EXTENSION_PAGES.find(({ id, shortcut }) => on(shortcut) && viewAvailable(useApp.getState().extensions, id));
      if (extensionPage) {
        event.preventDefault();
        showPage(extensionPage.id);
      } else if (on("workspace.new") || on("exploration.new")) {
        event.preventDefault();
        openCreate(true, on("exploration.new"));
      } else if (on("files.goto") || on("files.search")) {
        const id = useApp.getState().selectedId;
        if (id) {
          event.preventDefault();
          // The workspace behind a dialog, or the sidebar opened over it, is not the one meant.
          if (!document.querySelector("[role=dialog]")) requestFiles(id, { kind: on("files.goto") ? "goto" : "search" });
        }
      } else if (on("settings.open")) {
        event.preventDefault();
        openSettings(!useApp.getState().settingsOpen);
      } else if (on("inbox.show")) {
        event.preventDefault();
        if (useApp.getState().page === "inbox") leaveInbox();
        else showPage("inbox");
      } else if (on("office.show")) {
        // On macOS the Window menu takes ⇧⌘O first; this is Linux's, which has no menu.
        event.preventDefault();
        showOffice();
      } else if (on("linear_map.show")) {
        event.preventDefault();
        showLinearMap();
      } else if (on("sidebar.toggle")) {
        event.preventDefault();
        toggleSidebar();
      } else if (on("zoom.in") || on("zoom.out") || on("zoom.reset")) {
        // A full-screen image takes + − 0 for itself before this.
        event.preventDefault();
        zoomApp(on("zoom.in") ? 1 : on("zoom.out") ? -1 : 0);
      } else if (historyKey(event) !== null && !fromTerminal(event)) {
        // Not when a text editor took ⌘[ for itself (indenting less); outside macOS the terminal
        // keeps Ctrl+[, its Escape.
        if (event.defaultPrevented) return;
        event.preventDefault();
        goInHistory(historyKey(event) === "back" ? -1 : 1);
      } else if (on("switcher.open")) {
        event.preventDefault();
        openSwitcher(!useApp.getState().switcherOpen);
      } else if (on("workspace.goto")) {
        // In the Office, its chat opens beside the scene.
        const { workspaces, sections, routines, collapsedParents } = useApp.getState();
        const list = visibleRows(sidebarGroups(workspaces, sections, routines), new Set(collapsedParents));
        const target = list[(digitOf(event) ?? 0) - 1];
        if (target) {
          event.preventDefault();
          goToWorkspace(target.workspace.id);
        }
      } else if (hasMod(event) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "w" && !fromTerminal(event)) {
        // ⌘W closes the chat shown (the chat panel's own shortcut, whatever its keys), never the window.
        event.preventDefault();
      }
    };
    window.addEventListener("keydown", onKey);
    // The web view's own menu (Reload, Inspect…) is of no use in the app: only text fields, the
    // terminal and selected text keep it, for copy and paste.
    const onContextMenu = (event: MouseEvent) => {
      const target = event.target as Element | null;
      if (target?.closest?.("input, textarea, [contenteditable=true], .xterm")) return;
      if (window.getSelection()?.toString()) return;
      event.preventDefault();
    };
    window.addEventListener("contextmenu", onContextMenu);
    const unlisten = onMenuAction((action) => {
      if (action === "new-workspace") openCreate();
      if (action === "new-exploration") openCreate(true, true);
      if (action === "switch-workspace") openSwitcher();
      if (action === "settings") openSettings();
      if (action === "mobile-connection") {
        void client.call("mobile.status", {}).then(status => {
          if (status.phase === "ready") return openMobileConnection();
          openSettings(true, "mobile");
        }).catch(() => openSettings(true, "mobile"));
      }
      if (action === "check-for-updates") void checkForUpdates();
      if (action === "toggle-sidebar") toggleSidebar();
      if (action === "office") showOffice();
      if (action === "zoom-in") zoomApp(1);
      if (action === "zoom-out") zoomApp(-1);
      if (action === "zoom-reset") zoomApp(0);
    });
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("contextmenu", onContextMenu);
      unlisten();
    };
  }, []);

  // Drop a selection that no longer exists once the list is known.
  const selectedMissing = useApp((s) => s.workspacesLoaded && !s.page && !!s.selectedId && !s.workspaces[s.selectedId]);
  useEffect(() => {
    if (selectedMissing) selectWorkspace(null);
  }, [selectedMissing]);
}

export function ConnectionBanner() {
  const connection = useApp((s) => s.connection);
  if (connection.status === "open") return null;
  return <ConnectionStatus />;
}

function ConnectionStatus() {
  const connection = useApp((s) => s.connection);
  const loaded = useApp((s) => s.workspacesLoaded);
  const placeholder = useRef<HTMLDivElement>(null);
  const banner = useRef<HTMLDivElement>(null);
  const [bounds, setBounds] = useState({ top: 0, left: 0, width: 0, height: 0 });
  useLayoutEffect(() => {
    const slot = placeholder.current;
    const content = banner.current;
    if (!slot || !content) return;
    const measure = () => {
      const { top, left, width } = slot.getBoundingClientRect();
      const height = content.getBoundingClientRect().height;
      document.documentElement.style.setProperty("--global-feedback-height", `${top + height}px`);
      setBounds((previous) => previous.top === top && previous.left === left && previous.width === width && previous.height === height
        ? previous : { top, left, width, height });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(slot);
    observer.observe(content);
    if (slot.parentElement) observer.observe(slot.parentElement);
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    measure();
    return () => {
      observer.disconnect();
      document.documentElement.style.removeProperty("--global-feedback-height");
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
    };
  }, []);
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setUnavailable(true), 10000);
    return () => clearTimeout(timer);
  }, []);
  const message = unavailable || connection.status === "closed"
    ? "Chauffeur is unavailable. Live updates and actions are paused."
    : loaded ? "Reconnecting to Chauffeur… Your drafts stay here." : "Connecting to Chauffeur…";
  return <>
    <div ref={placeholder} className="shrink-0" style={{ height: bounds.height }} data-testid="connection-placeholder" />
    {createPortal(<div ref={banner} data-global-feedback className="fixed z-[60] border-b border-attention/30 bg-panel px-4 py-2 text-[12px] text-fg" style={{ top: bounds.top, left: bounds.left, width: bounds.width, visibility: bounds.width ? "visible" : "hidden" }} data-testid="connection-banner">
      <div className="flex flex-wrap items-center gap-3">
        <span role="status">{message}</span>
        <Button size="sm" onClick={() => client.retry()}>Retry connection</Button>
      </div>
      <details className="mt-1 text-muted">
        <summary className="cursor-pointer">Connection help and details</summary>
        <p>Keep this window open to preserve your drafts. Chauffeur retries automatically. If it stays unavailable, run <code className="selectable">chauffeur daemon start</code> in a terminal, then retry.</p>
        {connection.status === "connecting" && connection.error && <p className="mt-1 break-words selectable">{connection.error}</p>}
      </details>
    </div>, document.body)}
  </>;
}

/** Under an error toast: its report offered (Send report, Always send), on its way, or done. */
function ToastReport({ toast: t }: { toast: Toast }) {
  if (t.report === "ask" || t.report === "failed") {
    return (
      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px]" data-testid="toast-report">
        {t.report === "failed" && <span className="w-full text-[#f7b4b4]/80">Not sent: {t.reportNote}</span>}
        <button
          onClick={() => void sendToastReport(t.id)}
          className="rounded border border-danger/40 px-1.5 py-0.5 text-fg hover:bg-danger/20"
          data-testid="toast-send-report"
        >
          {t.report === "failed" ? "Try again" : "Send report"}
        </button>
        <button
          onClick={() => void sendToastReport(t.id, true)}
          className="text-faint underline-offset-2 hover:text-fg hover:underline"
          title="Report every error from now on (Settings › About)"
          data-testid="toast-always-send"
        >
          Always send
        </button>
      </div>
    );
  }
  return (
    <div className="mt-1 text-[11.5px] text-faint" data-testid="toast-report">
      {t.report === "sending" ? "Sending the report…" : t.reportNote}
    </div>
  );
}

export function Toasts() {
  const toasts = useToasts((s) => s.toasts);
  const suggested = useSpotlight((s) => s.suggestion);
  const stack = useRef<HTMLDivElement>(null);
  useToastPlace(stack, toasts.length > 0 || suggested);
  return createPortal(
    // Drawn from the bottom, the latest first: cut for want of room (`data-cut`), it is the one that shows.
    <div ref={stack} data-global-feedback aria-live="polite" aria-relevant="additions text" className="pointer-events-none fixed right-4 bottom-4 z-[60] flex w-[380px] max-w-[calc(100vw-2rem)] flex-col-reverse gap-2 data-cut:pointer-events-auto data-cut:overflow-y-auto">
      {[...toasts].reverse().map((t) => (
        <div
          key={t.id}
          role="status"
          className={cx(
            "pointer-events-auto flex items-start gap-2 rounded-md border px-3 py-2 text-[12.5px] shadow-xl",
            t.level === "error" ? "border-danger/40 bg-[#2a1617] text-[#f7b4b4]" : "border-line-strong bg-raised text-fg",
          )}
        >
          <div className="min-w-0 flex-1 leading-5">
            <span className="break-words selectable">{t.message}</span>
            {t.action && <button className="ml-2 underline underline-offset-2" onClick={() => { t.action?.run(); dismissToast(t.id); }}>{t.action.label}</button>}
            {t.report && <ToastReport toast={t} />}
          </div>
          <button onClick={() => dismissToast(t.id)} className="flex h-5 w-5 shrink-0 items-center justify-center text-faint hover:text-fg" aria-label="Dismiss">
            <X size={12} />
          </button>
        </div>
      ))}
      <SpotlightSuggestion />
    </div>, document.body,
  );
}
