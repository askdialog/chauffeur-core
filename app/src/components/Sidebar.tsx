import { copyText } from "@/lib/copyText";
import type { OpenApp, SectionInfo, WorkspaceInfo } from "@chauffeur/protocol";
import { useExtensionPages } from "@/extensions";
import { viewAvailable } from "@/lib/extensions";
import {
  AlarmClock,
  Archive,
  ArrowRightLeft,
  Ban,
  Check,
  ChevronRight,
  ClipboardCheck,
  Container,
  Copy,
  CornerDownRight,
  Ellipsis,
  ExternalLink,
  FolderInput,
  FolderOpen,
  FolderPlus,
  GitBranch,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Inbox,
  Layers,
  ListPlus,
  Mail,
  MailOpen,
  Network,
  Package,
  PanelLeftClose,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Repeat,
  Search,
  Settings,
  Sparkles,
  SquareCheck,
  Telescope,
  Trash2,
  type LucideIcon,
  Undo2,
  Users,
  X,
} from "lucide-react";
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { moveFocus } from "@/lib/arrowKeys";
import { clockTime, workspaceName, workspaceRepoNames, workspaceRepos } from "@/lib/format";
import { forgeWords } from "@/lib/forge";
import { sharingOffered } from "@/lib/members";
import { openExternal } from "@/lib/native";
import { errorMessage } from "@/lib/rpc";
import { routineOfWorkspace, scheduleText, stateText } from "@/lib/routines";
import {
  type DropPlace,
  canEnterSection,
  dropPlace,
  foldedIndicator,
  headingDropPlace,
  sectionDropBefore,
  sectionsFor,
  shownRows,
  type SidebarGroup,
  type SidebarRow,
  topLevel,
} from "@/lib/workspaceOrder";
import {
  client,
  createInSection,
  createSection,
  deleteSection,
  foldSection,
  moveSection,
  openCreate,
  openSettings,
  shownPage,
  showPage,
  openSwitcher,
  renameSection,
  resizeSidebar,
  toggleChildren,
  toggleSidebar,
  pinWorkspace,
  setWorkspaceColor,
  selectWorkspace,
  setUnread,
  setWorkspaceSection,
  showLinearMap,
  showOffice,
  toast,
  type Page,
  upsertWorkspace,
  useApp,
} from "@/state/app";
import { useAutomationsEntry } from "@/state/automations";
import { useSidebarList } from "@/state/sidebar";
import { shownActivity } from "@/lib/workspaceActivity";
import { colorChoices, palette } from "@/lib/workspaceColors";
import { shownWorkspace } from "@/lib/workspaceInFront";
import { ArchiveDialog, archiveWorkspace } from "./ArchiveDialog";
import { ContextMenu, type MenuItem } from "./ContextMenu";
import { reminderItem } from "./LaterMenu";
import { AppIcon } from "./OpenButton";
import { MentionsButton } from "./MentionsButton";
import { PowerIndicator } from "./PowerIndicator";
import { UpdateCard } from "./UpdateCard";
import { BannerPermissionCard } from "./BannerPermission";
import { MemoryWarningCard } from "./MemoryWarningCard";
import { SignInBanner } from "./SignInBanner";
import { SlackSignedOutCard } from "./SlackSignedOutCard";
import { UsageMeter } from "./UsageMeter";
import { WorkerStillOnCard } from "./WorkerStillOnCard";
import { RetitleWorkspaceDialog } from "./RetitleWorkspaceDialog";
import { PromoteDialog } from "./PromoteDialog";
import { DevServicesDialog } from "./DevServicesDialog";
import { FinishSetup } from "./first-run/FinishSetup";
import { GettingStartedCard, useTipsShown } from "./first-run/GettingStarted";
import { WorkspaceShareDialog } from "./WorkspaceShareDialog";
import { SectionIcon } from "./SectionIcon";
import { SectionReposDialog, type SectionReposAction } from "./SectionReposDialog";
import { useInboxCount } from "@/state/inbox";
import { chatIdsOf, pendingCount, shareIndicator } from "@/lib/workspaceShare";
import { useSharingOffered } from "@/state/identity";
import { useWorkspaceShares } from "@/state/workspaceShares";
import { PR_STATUS_LABEL, prSummary, prSummaryTitle, type PrStatusKind } from "@/lib/prSummary";
import { lastingFailure, prUnknown, readFailureText } from "@/lib/prs";
import { useForge } from "@/state/gitlab";
import { useWorkspacePrs } from "@/state/workspacePrs";
import { TransferDialog } from "./TransferDialog";
import { devServicesCopy } from "@/lib/devServices";
import { batchCounts, transferCopy, transferUnavailable } from "@/lib/transfer";
import { clearPicked, openBatch, pick, useTransfers } from "@/state/transfers";
import { Badge, Button, cx, IconButton, Kbd, Popover, Spinner, StatusDot } from "./ui";
import { kbd } from "../lib/keys";
import { labelOf } from "../lib/shortcuts";
import { sidebarScrollStep } from "@/lib/sidebarScroll";
import { SIDEBAR_DEFAULT_WIDTH } from "@/lib/sidebarWidth";

const DRAG_TYPE = "application/x-chauffeur-workspace";
const SECTION_DRAG_TYPE = "application/x-chauffeur-section";

/** Moves a workspace where it was dropped; the daemon keeps the order and the sections. */
async function moveWorkspace(id: string, place: DropPlace | null) {
  if (!place || place.before === id) return;
  try {
    upsertWorkspace(
      await client.call("workspace.move", {
        workspace: id,
        before: place.before ?? undefined,
        pinned: place.pinned,
        section: place.section ?? undefined,
      }),
    );
  } catch (error) {
    toast(`Could not move it: ${errorMessage(error)}`, "error");
  }
}

/** What is being dragged: a workspace, or a section by its heading. */
type Dragging = { kind: "workspace" | "section"; id: string } | null;
/** Where it would land: above or below a workspace's row, or on a group's heading. */
type Drop = { kind: "row" | "heading"; id: string; below: boolean } | null;

function isBelowMiddle(event: React.DragEvent<HTMLElement>) {
  const { top, height } = event.currentTarget.getBoundingClientRect();
  return event.clientY > top + height / 2;
}

export function Sidebar() {
  const page = useApp(shownPage);
  const canShare = useSharingOffered();
  const workspaces = useApp(useShallow((s) => s.workspaces));
  const sections = useApp((s) => s.sections);
  const loaded = useApp((s) => s.workspacesLoaded);
  const connection = useApp((s) => s.connection);
  const officeEnabled = useApp((s) => s.officeEnabled);
  const linearMapEnabled = useApp((s) => viewAvailable(s.extensions, "linear_map"));
  const extensionPages = useExtensionPages();
  const sidebarWidth = useApp((s) => s.sidebarWidth);
  const over = useApp((s) => s.sidebarOver !== null);
  const { groups, collapsed, visible, shortcuts } = useSidebarList();
  const activeCount = groups.reduce((n, g) => n + g.rows.length, 0);
  // The child workspaces of each parent shown, for its fold button.
  const childrenOf = useMemo(() => {
    const map = new Map<string, SidebarRow[]>();
    for (const group of groups)
      for (const row of group.rows)
        if (row.depth > 0 && row.workspace.parent_id) map.set(row.workspace.parent_id, [...(map.get(row.workspace.parent_id) ?? []), row]);
    return map;
  }, [groups]);
  // Several workspaces picked (⌘-click, ⇧-click, or Select in a row's menu) act together.
  const picked = useTransfers((s) => s.picked);
  const pickedWorkspaces = useMemo(() => picked.map((id) => workspaces[id]).filter((w): w is WorkspaceInfo => !!w), [picked, workspaces]);
  useEffect(() => {
    if (!picked.length) return;
    // Before the open chat's own Escape (a question's card takes it): the selection goes first,
    // unless a dialog or a menu is open, or the user types elsewhere.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || document.querySelector("[role=dialog], [role=menu]")) return;
      const focus = document.activeElement;
      if (focus && focus !== document.body && (!focus.closest("[data-sidebar]") || focus.matches("input, textarea, select"))) return;
      event.preventDefault();
      event.stopPropagation();
      clearPicked();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [picked.length]);
  // Archived workspaces stay out of the list: the footer's button finds them.
  const archivedCount = useMemo(() => Object.values(workspaces).filter((w) => w.state === "archived" || w.state === "archiving").length, [workspaces]);
  const { actions, transfer, dialogs } = useWorkspaceActions((workspace, range) => pick(workspace.id, range, visible));
  // The name of a new section, typed in place; for a workspace to file in it, when asked from its menu.
  const [newSection, setNewSection] = useState<{ workspace?: string } | null>(null);
  const fileInNewSection = useCallback((workspace: WorkspaceInfo) => setNewSection({ workspace: workspace.id }), []);
  const [sectionRepos, setSectionRepos] = useState<SectionReposAction | null>(null);
  // Drag a top-level workspace above or below another to reorder the sidebar; across groups, it is
  // pinned, unpinned or filed in another section; onto a heading, it goes on top of that group.
  // Drag a section's heading to reorder the sections.
  const movable = useMemo(() => new Set(topLevel(workspaces, sections).map((w) => w.id)), [workspaces, sections]);
  const [dragging, setDragging] = useState<Dragging>(null);
  const [drop, setDrop] = useState<Drop>(null);
  const workspaceList = useRef<HTMLElement>(null);
  const draggingWorkspace = dragging?.kind === "workspace";
  useEffect(() => {
    const list = workspaceList.current;
    if (!list || !draggingWorkspace) return;
    let timer: number | undefined;
    let step = 0;
    const stop = () => {
      window.clearInterval(timer);
      timer = undefined;
    };
    const onDragOver = (event: DragEvent) => {
      const { top, bottom } = list.getBoundingClientRect();
      step = sidebarScrollStep(event.clientY, top, bottom);
      if (!step) stop();
      // Drag events can be sparse when the pointer stays still at the edge.
      else timer ??= window.setInterval(() => { list.scrollTop += step; }, 16);
    };
    const onDragLeave = (event: DragEvent) => {
      if (!(event.relatedTarget instanceof Node) || !list.contains(event.relatedTarget)) stop();
    };
    const onDragEnd = () => {
      stop();
      setDragging(null);
      setDrop(null);
    };
    document.addEventListener("dragend", onDragEnd, true);
    list.addEventListener("dragover", onDragOver);
    list.addEventListener("dragleave", onDragLeave);
    list.addEventListener("drop", stop);
    return () => {
      stop();
      document.removeEventListener("dragend", onDragEnd, true);
      list.removeEventListener("dragover", onDragOver);
      list.removeEventListener("dragleave", onDragLeave);
      list.removeEventListener("drop", stop);
    };
  }, [draggingWorkspace]);
  const endDrag = () => {
    setDragging(null);
    setDrop(null);
  };
  const workspaceDropPlace = (id: string, target: NonNullable<Drop>) => {
    const workspace = workspaces[id];
    if (!workspace) return null;
    const place = target.kind === "row"
      ? dropPlace(workspaces, target.id, target.below, sections)
      : headingDropPlace(workspaces, target.id, sections);
    return place && canEnterSection(workspace, sections.find((s) => s.id === place.section)) ? place : null;
  };
  const onDropped = (target: NonNullable<Drop>) => {
    const moved = dragging;
    endDrag();
    if (!moved) return;
    if (moved.kind === "section") {
      if (target.kind !== "heading" || target.id === moved.id) return;
      const before = sectionDropBefore(sections, target.id, target.below);
      if (before !== moved.id) void moveSection(moved.id, before);
    } else {
      void moveWorkspace(moved.id, workspaceDropPlace(moved.id, target));
    }
  };
  /** Drag handlers of a group's heading: a workspace lands on top of the group, a section above or below another one. */
  const headingDrop = (key: string, isSection: boolean) => ({
    onDragOver: (event: React.DragEvent<HTMLElement>) => {
      if (!dragging || (dragging.kind === "section" && !isSection)) return;
      const below = dragging.kind === "section" && isBelowMiddle(event);
      if (dragging.kind === "workspace" && !workspaceDropPlace(dragging.id, { kind: "heading", id: key, below })) {
        setDrop(null);
        return;
      }
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      if (drop?.kind !== "heading" || drop.id !== key || drop.below !== below) setDrop({ kind: "heading", id: key, below });
    },
    onDrop: (event: React.DragEvent<HTMLElement>) => {
      event.preventDefault();
      if (dragging?.kind === "section" && !isSection) return;
      onDropped({ kind: "heading", id: key, below: dragging?.kind === "section" && isBelowMiddle(event) });
    },
  });
  const headingTarget = (key: string) => (drop?.kind === "heading" && drop.id === key ? drop : null);

  const renderRow = ({ workspace, depth }: SidebarRow) => (
    <div
      key={workspace.id}
      className="relative"
      draggable={movable.has(workspace.id)}
      onDragStart={(event) => {
        event.stopPropagation();
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData(DRAG_TYPE, workspace.id);
        setDragging({ kind: "workspace", id: workspace.id });
      }}
      onDragOver={(event) => {
        if (dragging?.kind !== "workspace") return;
        const below = isBelowMiddle(event);
        if (!workspaceDropPlace(dragging.id, { kind: "row", id: workspace.id, below })) {
          setDrop(null);
          return;
        }
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        if (drop?.kind !== "row" || drop.id !== workspace.id || drop.below !== below) setDrop({ kind: "row", id: workspace.id, below });
      }}
      onDrop={(event) => {
        event.preventDefault();
        onDropped({ kind: "row", id: workspace.id, below: isBelowMiddle(event) });
      }}
      data-workspace-row={workspace.id}
    >
      {drop?.kind === "row" && drop.id === workspace.id && dragging?.id !== workspace.id && (
        <span
          className={cx("pointer-events-none absolute inset-x-1 z-10 h-0.5 rounded-full bg-accent", drop.below ? "-bottom-px" : "-top-px")}
        />
      )}
      <div className={cx(dragging?.id === workspace.id && "opacity-40")}>
        <WorkspaceRow
          workspace={workspace}
          depth={depth}
          shortcut={shortcuts.get(workspace.id) ?? null}
          children={childrenOf.get(workspace.id) ?? null}
          childrenFolded={collapsed.has(workspace.id)}
          picked={picked.includes(workspace.id)}
          picking={picked.length > 0}
          actions={actions}
          onNewSection={fileInNewSection}
        />
      </div>
    </div>
  );

  const renderGroup = (group: SidebarGroup) => {
    if (group.kind === "section") {
      return (
        <div key={group.key} className="mb-1">
          <SectionHeading
            section={group.section}
            rows={group.rows}
            dragging={dragging?.kind === "section" && dragging.id === group.key}
            target={headingTarget(group.key)}
            draggingKind={dragging?.kind ?? null}
            onDragStart={(event) => {
              event.dataTransfer.effectAllowed = "move";
              event.dataTransfer.setData(SECTION_DRAG_TYPE, group.key);
              setDragging({ kind: "section", id: group.key });
            }}
            onDragEnd={endDrag}
            onEditRepos={() => setSectionRepos(group.section)}
            {...headingDrop(group.key, true)}
          />
          {!group.section.folded && shownRows(group.rows, collapsed).map(renderRow)}
        </div>
      );
    }
    const title = group.kind === "pinned" ? "Pinned" : "Workspaces";
    return (
      <Fragment key={group.key}>
        {group.kind === "workspaces" && newSection && (
          <NewSectionField workspace={newSection.workspace} onDone={() => setNewSection(null)} />
        )}
        <GroupHeading
          title={title}
          highlighted={dragging?.kind === "workspace" && !!headingTarget(group.key)}
          onNewSection={group.kind === "workspaces" ? () => setNewSection({}) : undefined}
          onAddRepos={group.kind === "workspaces" ? setSectionRepos : undefined}
          {...headingDrop(group.key, false)}
        />
        {group.kind === "workspaces" && activeCount === 0 ? (
          <button
            onClick={() => openCreate()}
            className="mx-1 mt-1 flex w-[calc(100%-8px)] items-center justify-between rounded-md border border-dashed border-line px-2.5 py-2 text-[12px] text-faint hover:border-line-strong hover:text-muted"
          >
            New workspace <Kbd>{kbd("⌘N")}</Kbd>
          </button>
        ) : (
          shownRows(group.rows, collapsed).map(renderRow)
        )}
      </Fragment>
    );
  };

  return (
    <aside
      className="relative flex h-full shrink-0 flex-col border-r border-line bg-sidebar"
      style={{ width: sidebarWidth }}
      data-sidebar
    >
      <div className="flex h-11 shrink-0 items-center justify-between pl-4 pr-2" data-tauri-drag-region>
        <div className="flex items-center gap-2" data-tauri-drag-region>
          <span className="font-semibold tracking-tight text-fg">Chauffeur</span>
          <ConnectionDot status={connection.status} />
        </div>
        <div className="flex items-center gap-0.5">
          <IconButton
            title={over ? "Close the sidebar (Esc)" : `Fold the sidebar (${labelOf("sidebar.toggle")})`}
            onClick={() => toggleSidebar(true)}
            data-folds-sidebar
            data-testid="fold-sidebar"
          >
            <PanelLeftClose size={14} />
          </IconButton>
          <IconButton title={`New exploration, read-only (${kbd("⇧⌘N")})`} onClick={() => openCreate(true, true)}>
            <Telescope size={14} />
          </IconButton>
          <IconButton title={`New workspace (${kbd("⌘N")})`} onClick={() => openCreate()}>
            <Plus size={15} />
          </IconButton>
        </div>
      </div>
      <button
        type="button"
        onClick={() => openSwitcher()}
        title="Messages, notes and pull requests of every workspace, archived ones included"
        className="mx-2 mb-1.5 flex h-8 shrink-0 items-center gap-2 rounded-md border border-line bg-bg px-2.5 text-[12.5px] text-muted hover:border-line-strong hover:text-fg"
        data-testid="sidebar-search"
      >
        <Search size={13} className="shrink-0" />
        <span className="min-w-0 flex-1 truncate text-left">Search everything</span>
        <Kbd>{labelOf("switcher.open")}</Kbd>
      </button>

      <InboxEntry selected={page === "inbox"} />
      <AutomationsEntry />
      {extensionPages.map(({ id, icon, label, hint, shortcut }) => (
        <PageEntry key={id} page={id} icon={icon} label={label} title={`${hint} (${labelOf(shortcut)})`} selected={page === id} />
      ))}
      <nav
        ref={workspaceList}
        className="min-h-24 flex-1 overflow-y-auto px-2 pb-3 [&::-webkit-scrollbar]:w-2"
        aria-label="Workspaces"
        onKeyDown={(event) => moveFocus(event, "button[data-workspace]")}
        data-arrow-keys
      >
        {!loaded && connection.status !== "open" ? (
          <>
            <SectionTitle>Workspaces</SectionTitle>
            <div className="px-2 py-2 text-[12px] text-faint">Connecting…</div>
          </>
        ) : (
          groups.map(renderGroup)
        )}
      </nav>
      {pickedWorkspaces.length > 0 && (
        <SelectionBar count={pickedWorkspaces.length} onTransfer={() => transfer(pickedWorkspaces)} />
      )}
      {canShare && (
        <button onClick={() => showPage("sharing")} data-testid="sharing-button" className={cx("mx-2 mb-2 flex items-center gap-2 rounded-md px-2 py-2 text-xs hover:bg-hover", page === "sharing" ? "bg-hover text-accent" : "text-muted")}>
          <Users size={14} /> Sharing
        </button>
      )}
      {/* Many in a small window, they scroll: the list above keeps a few rows, and the buttons below their place. */}
      <div className="min-h-0 overflow-y-auto [&::-webkit-scrollbar]:w-2" data-testid="sidebar-notices">
        <SidebarNotices />
      </div>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-y-0.5 border-t border-line px-2 py-1.5">
        <span className="flex flex-wrap items-center gap-0.5">
          <IconButton title={`Settings (${kbd("⌘,")})`} onClick={() => openSettings()}>
            <Settings size={14} />
          </IconButton>
          <IconButton title="Extension marketplace" onClick={() => openSettings(true, "extensions")} data-testid="open-extensions">
            <Package size={14} />
          </IconButton>
          {officeEnabled && <OfficeButton />}
          {linearMapEnabled && <LinearMapButton />}
          <MentionsButton />
          <PowerIndicator />
          <BatchPill />
        </span>
        {archivedCount > 0 && (
          <button
            onClick={() => openSwitcher(true, true)}
            title="Find an archived workspace, to read or restore it"
            className="ml-auto flex h-6 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-1.5 text-[11.5px] text-faint hover:bg-hover hover:text-muted"
            data-testid="archived-button"
          >
            <Archive size={12} /> Archived ({archivedCount})
          </button>
        )}
      </div>
      {dialogs}
      {sectionRepos && <SectionReposDialog action={sectionRepos} onClose={() => setSectionRepos(null)} />}
      <SidebarEdge />
    </aside>
  );
}

/** What the foot of the sidebar tells the user, above its last buttons; on its rail, as icons (`FootCard`). */
export function SidebarNotices() {
  // "Getting started" asks for the notifications itself, and one thing at a time.
  const tips = useTipsShown();
  return (
    <>
      <FinishSetup />
      <GettingStartedCard />
      {!tips && <BannerPermissionCard />}
      <MemoryWarningCard />
      <WorkerStillOnCard />
      <UsageMeter />
      <UpdateCard />
      <SlackSignedOutCard />
      {!tips && <SignInBanner />}
    </>
  );
}

/** The sidebar's right edge: dragged to resize it, double-clicked to give back its default width. */
function SidebarEdge() {
  const [resizing, setResizing] = useState(false);
  // The pointer's distance from the sidebar's left edge, in CSS pixels whatever the page's zoom.
  const widthAt = (event: React.PointerEvent<HTMLDivElement>) => {
    const aside = event.currentTarget.parentElement;
    if (!aside) return null;
    const rect = aside.getBoundingClientRect();
    return rect.width > 0 ? ((event.clientX - rect.left) * aside.offsetWidth) / rect.width : null;
  };
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize the sidebar"
      title="Drag to resize, double-click to reset"
      className="group absolute inset-y-0 -right-[3px] z-20 w-[6px] cursor-col-resize touch-none"
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        setResizing(true);
      }}
      onPointerMove={(event) => {
        if (!resizing) return;
        const width = widthAt(event);
        if (width != null) resizeSidebar(width, false);
      }}
      onPointerUp={(event) => {
        if (!resizing) return;
        setResizing(false);
        const width = widthAt(event);
        if (width != null) resizeSidebar(width, true);
      }}
      onPointerCancel={() => setResizing(false)}
      onDoubleClick={() => resizeSidebar(SIDEBAR_DEFAULT_WIDTH, true)}
      data-testid="sidebar-edge"
    >
      <div
        className={cx(
          "absolute inset-y-0 left-1/2 w-px -translate-x-1/2 transition-colors",
          resizing ? "bg-accent" : "group-hover:bg-accent/60",
        )}
      />
    </div>
  );
}

/** The workspaces picked in the list, and what they can do together. */
function SelectionBar({ count, onTransfer }: { count: number; onTransfer: () => void }) {
  const copy = transferCopy(navigator.language.startsWith("fr"));
  return (
    <div
      className="mx-2 mb-1.5 flex shrink-0 items-center gap-1 rounded-md border border-accent/30 bg-accent/5 py-1 pl-2.5 pr-1 text-[12px]"
      data-testid="selection-bar"
    >
      <span className="min-w-0 flex-1 truncate text-fg" aria-live="polite">
        {copy.picked(count)}
      </span>
      <Button size="sm" variant="primary" onClick={onTransfer} data-testid="selection-transfer">
        <ArrowRightLeft size={12} /> {copy.transferItem}
      </Button>
      <IconButton title={copy.clearPicked} onClick={clearPicked} data-testid="selection-clear">
        <X size={13} />
      </IconButton>
    </div>
  );
}

/** A batch of transfers kept after its view closed: how far it is, a click to see it again. */
function BatchPill() {
  const batch = useTransfers((s) => s.batch);
  const open = useTransfers((s) => s.batchOpen);
  if (!batch || open) return null;
  const copy = transferCopy(navigator.language.startsWith("fr"));
  const counts = batchCounts(batch.items);
  return (
    <button
      onClick={() => openBatch(true)}
      title={copy.batchPillTitle}
      className={cx(
        "flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-1.5 text-[11px] hover:bg-hover",
        counts.failed ? "text-danger" : "text-muted hover:text-fg",
      )}
      data-testid="transfer-batch-pill"
    >
      {counts.running > 0 ? <Spinner size={10} /> : <ArrowRightLeft size={11} />}
      {copy.batchPill(batch.items.length - counts.running, batch.items.length)}
    </button>
  );
}

/** Opens the Linear Map, which takes the whole window; its own "Workspaces" button (⌘B) comes back. */
function LinearMapButton() {
  return (
    <IconButton title={`Linear Map: your projects and their agents (${kbd("⇧⌘L")})`} onClick={() => showLinearMap(true)} data-testid="linear-map-button">
      <Network size={14} />
    </IconButton>
  );
}

/** Shows the 3D Office in the main area, or the workspace again. */
function OfficeButton() {
  const shown = useApp((s) => s.officeShown);
  return (
    <button
      onClick={() => showOffice()}
      title={shown ? `Back to the workspace (${kbd("⇧⌘O")})` : `3D Office: the village of your team's agents (${kbd("⇧⌘O")})`}
      aria-label={shown ? "Back to the workspace" : "3D Office"}
      aria-pressed={shown}
      className={cx(
        "inline-flex h-6 items-center justify-center rounded-md px-1.5 text-[11px] font-semibold tracking-tight",
        shown ? "bg-hover text-fg" : "text-muted hover:bg-hover hover:text-fg",
      )}
      data-testid="office-button"
    >
      3D
    </button>
  );
}

function ConnectionDot({ status }: { status: "connecting" | "open" | "closed" }) {
  return (
    <span
      title={status === "open" ? "Connected to chauffeurd" : "Not connected to chauffeurd"}
      className={cx(
        "h-1.5 w-1.5 rounded-full",
        status === "open" ? "bg-success" : status === "connecting" ? "bg-attention animate-pulse-dot" : "bg-danger",
      )}
    />
  );
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return <div className="px-2 pb-1 pt-2 text-[11px] font-medium uppercase tracking-wide text-faint">{children}</div>;
}

type DropHandlers = {
  onDragOver: (event: React.DragEvent<HTMLElement>) => void;
  onDrop: (event: React.DragEvent<HTMLElement>) => void;
};

/** "Pinned" or "Workspaces": a workspace dropped on it goes on top. */
function GroupHeading({
  title,
  highlighted,
  onNewSection,
  onAddRepos,
  ...drop
}: {
  title: string;
  highlighted: boolean;
  onNewSection?: () => void;
  onAddRepos?: (action: "repo" | "group") => void;
} & DropHandlers) {
  const [repoMenu, setRepoMenu] = useState(false);
  const repoMenuAnchor = useRef<HTMLSpanElement>(null);
  const addRepos = (action: "repo" | "group") => {
    repoMenuAnchor.current?.querySelector("button")?.focus();
    setRepoMenu(false);
    onAddRepos?.(action);
  };
  return (
    <div
      {...drop}
      data-group-heading={title}
      className={cx("flex items-center justify-between rounded-md", highlighted && "bg-accent/10 ring-1 ring-accent/40")}
    >
      <SectionTitle>{title}</SectionTitle>
      <div className="mr-1 flex items-center gap-px">
        {onNewSection && (
          <IconButton title="New manual section" onClick={onNewSection} data-testid="new-section">
            <FolderPlus size={14} />
          </IconButton>
        )}
        {onAddRepos && (
          <span ref={repoMenuAnchor}>
            <IconButton
              title="Add a repository or group to the sidebar"
              aria-expanded={repoMenu}
              className={cx(repoMenu && "bg-hover text-fg")}
              onClick={() => setRepoMenu(!repoMenu)}
            >
              <ListPlus size={14} />
            </IconButton>
          </span>
        )}
      </div>
      {onAddRepos && repoMenu && (
        <Popover anchor={repoMenuAnchor} width={210} height={68} className="p-1" onClose={() => setRepoMenu(false)}>
          <Button data-autofocus variant="ghost" className="justify-start" onClick={() => addRepos("repo")}>
            <GitBranch size={13} /> Add repository…
          </Button>
          <Button variant="ghost" className="justify-start" onClick={() => addRepos("group")}>
            <Layers size={13} /> New repository group…
          </Button>
        </Popover>
      )}
    </div>
  );
}

/**
 * A section's heading: its chevron folds it (remembered by the daemon), its count, and while
 * folded what its workspaces still need to tell (one working, one needing input). Dragged to
 * reorder the sections; a workspace dropped on it goes on top of the section.
 */
function SectionHeading({
  section,
  rows,
  dragging,
  draggingKind,
  target,
  onDragStart,
  onDragEnd,
  onEditRepos,
  ...drop
}: {
  section: SectionInfo;
  rows: SidebarRow[];
  dragging: boolean;
  draggingKind: "workspace" | "section" | null;
  target: { below: boolean } | null;
  onDragStart: (event: React.DragEvent<HTMLElement>) => void;
  onDragEnd: () => void;
  onEditRepos: () => void;
} & DropHandlers) {
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [creating, setCreating] = useState(false);
  const repos = section.repos ?? [];
  const busy = creating || rows.some(({ workspace }) => workspace.state === "creating");
  const indicator = section.folded ? foldedIndicator(rows) : null;
  const toggle = () => void foldSection(section.id, !section.folded);
  async function create() {
    setCreating(true);
    try {
      await createInSection(section);
    } catch (error) {
      toast(`Could not create a workspace in ${section.name}: ${errorMessage(error)}`, "error");
    } finally {
      setCreating(false);
    }
  }
  return (
    <div
      className="relative"
      draggable={!renaming}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      {...drop}
      data-section={section.name}
    >
      {target && draggingKind === "section" && !dragging && (
        <span className={cx("pointer-events-none absolute inset-x-1 z-10 h-0.5 rounded-full bg-accent", target.below ? "-bottom-px" : "-top-px")} />
      )}
      <div
        onContextMenu={(event) => {
          event.preventDefault();
          setMenu({ x: event.clientX, y: event.clientY });
        }}
        className={cx(
          "flex h-7 items-center gap-1.5 rounded-md pl-1 pr-2 text-[11px] font-medium uppercase tracking-wide text-muted hover:bg-hover/60",
          target && draggingKind === "workspace" && "bg-accent/10 ring-1 ring-accent/40",
          dragging && "opacity-40",
        )}
      >
        {renaming ? (
          <>
            <ChevronRight size={12} className={cx("shrink-0", !section.folded && "rotate-90")} />
            <NameField
              initial={section.name}
              onSave={(name) => (name === section.name ? undefined : renameSection(section.id, name))}
              onDone={() => setRenaming(false)}
            />
          </>
        ) : (
          <button
            type="button"
            onClick={toggle}
            title={repos.length ? repos.join(" · ") : section.folded ? "Unfold" : "Fold"}
            aria-expanded={!section.folded}
            className={cx("flex h-full min-w-0 flex-1 items-center gap-1 text-left", repos.length > 0 ? "normal-case tracking-normal" : "uppercase")}
          >
            <ChevronRight size={12} className={cx("shrink-0 text-faint transition-transform", !section.folded && "rotate-90")} />
            {repos.length === 1 && <GitBranch size={12} className="shrink-0 text-faint" />}
            {repos.length > 1 && <Layers size={12} className="shrink-0 text-faint" />}
            <span className="truncate">{section.name}</span>
          </button>
        )}
        {indicator?.needsInput && (
          <span title="A workspace in it needs input" aria-label="A workspace in it needs input" className="h-1.5 w-1.5 shrink-0 rounded-full bg-attention" />
        )}
        {indicator?.working && (
          <span title="A workspace in it is working" aria-label="A workspace in it is working" className="shrink-0 text-working">
            <Spinner size={10} />
          </span>
        )}
        <span title={`${rows.length} ${rows.length === 1 ? "workspace" : "workspaces"}`} className="min-w-3 shrink-0 text-center text-[11px] font-normal tabular-nums normal-case text-faint" data-testid="section-count">
          {rows.length}
        </span>
        {repos.length > 0 && !renaming && (
          <IconButton
            title={`New workspace in ${section.name}`}
            className="h-5 w-5 shrink-0"
            disabled={busy}
            aria-busy={busy}
            onClick={() => void create()}
            data-testid="section-new-workspace"
          >
            {busy ? <Spinner size={11} /> : <Plus size={13} />}
          </IconButton>
        )}
      </div>
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={[
            { label: "Rename", icon: <Pencil size={13} />, shortcut: "r", onSelect: () => setRenaming(true) },
            { label: "Edit default repos…", icon: <GitBranch size={13} />, onSelect: onEditRepos },
            { label: section.folded ? "Unfold" : "Fold", icon: <ChevronRight size={13} />, shortcut: "f", onSelect: toggle },
            "separator",
            {
              label: "Delete section",
              icon: <Trash2 size={13} />,
              danger: true,
              hint: "Its workspaces go back to Workspaces",
              onSelect: () => void deleteSection(section),
            },
          ]}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  );
}

/** A new section's name, typed in place above "Workspaces": Enter or leaving creates it, Escape cancels. */
export function NewSectionField({ workspace, onDone }: { workspace?: string; onDone: () => void }) {
  return (
    <div className="mt-1 flex h-7 items-center gap-1.5 pl-1 pr-2 text-faint">
      <FolderPlus size={12} className="shrink-0" />
      <NameField
        initial=""
        placeholder={workspace ? "Section name, to file it in" : "Section name"}
        onSave={async (name) => (name ? await createSection(name, workspace) : true)}
        saveOnBlur
        onDone={onDone}
        testId="new-section-field"
      />
    </div>
  );
}

/** A name edited in place: Enter saves (the field stays when saving fails), Escape cancels. */
function NameField({
  initial,
  placeholder,
  onSave,
  onDone,
  saveOnBlur = false,
  testId = "section-name-field",
}: {
  initial: string;
  placeholder?: string;
  /** False keeps the field open. */
  onSave: (name: string) => unknown;
  onDone: () => void;
  saveOnBlur?: boolean;
  testId?: string;
}) {
  const [value, setValue] = useState(initial);
  const input = useRef<HTMLInputElement>(null);
  const settled = useRef(false);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  const save = async () => {
    if (settled.current) return;
    settled.current = true;
    if ((await onSave(value.trim())) === false) {
      settled.current = false;
      input.current?.focus();
      return;
    }
    onDone();
  };
  return (
    <input
      ref={input}
      value={value}
      placeholder={placeholder}
      onChange={(event) => setValue(event.target.value)}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Enter") void save();
        if (event.key === "Escape") {
          settled.current = true;
          onDone();
        }
      }}
      onBlur={() => {
        if (settled.current) return;
        if (saveOnBlur && value.trim()) void save();
        else {
          settled.current = true;
          onDone();
        }
      }}
      maxLength={60}
      className="min-w-0 flex-1 rounded border border-line-strong bg-bg px-1 text-[12px] normal-case tracking-normal text-fg outline-none"
      data-autofocus
      data-testid={testId}
    />
  );
}

/** What a workspace's menu does, from its row or from its tile on the rail. */
export type WorkspaceActions = {
  archive: (workspace: WorkspaceInfo) => void;
  promote: (workspace: WorkspaceInfo) => void;
  retitle: (workspace: WorkspaceInfo) => void;
  /** ⌘-click picks it or not; ⇧-click (`range`) picks the rows up to it. */
  pick: (workspace: WorkspaceInfo, range: boolean) => void;
  transfer: (workspace: WorkspaceInfo) => void;
  services: (workspace: WorkspaceInfo) => void;
  share: (workspace: WorkspaceInfo) => void;
};

/**
 * The actions of the workspaces' menus and the dialogs they open. The rows and the tiles are
 * memoised: the actions take the workspace and stay the same objects.
 */
export function useWorkspaceActions(pick: WorkspaceActions["pick"]) {
  // Archived at once; the dialog only opens with the daemon's refusal.
  const [archiving, setArchiving] = useState<{ workspace: WorkspaceInfo; refusal: string } | null>(null);
  const [promoting, setPromoting] = useState<WorkspaceInfo | null>(null);
  const [retitling, setRetitling] = useState<WorkspaceInfo | null>(null);
  const [transferring, setTransferring] = useState<WorkspaceInfo[] | null>(null);
  const [servicesOf, setServicesOf] = useState<WorkspaceInfo | null>(null);
  const [sharing, setSharing] = useState<WorkspaceInfo | null>(null);
  const connected = useApp((s) => s.connection.status === "open");
  useEffect(() => {
    if (connected && !openApps) loadOpenApps();
  }, [connected]);
  const latestPick = useRef(pick);
  latestPick.current = pick;
  const actions = useMemo<WorkspaceActions>(
    () => ({
      archive: (workspace) =>
        void archiveWorkspace(workspace).then((refusal) => {
          if (refusal) setArchiving({ workspace, refusal });
        }),
      promote: setPromoting,
      retitle: setRetitling,
      pick: (workspace, range) => latestPick.current(workspace, range),
      transfer: (workspace) => {
        const { picked } = useTransfers.getState();
        const { workspaces } = useApp.getState();
        setTransferring(picked.length > 1 && picked.includes(workspace.id) ? picked.flatMap((id) => workspaces[id] ?? []) : [workspace]);
      },
      services: setServicesOf,
      share: setSharing,
    }),
    [],
  );
  const dialogs = (
    <>
      {archiving && (
        <ArchiveDialog open onClose={() => setArchiving(null)} workspace={archiving.workspace} refusal={archiving.refusal} />
      )}
      {promoting && <PromoteDialog open onClose={() => setPromoting(null)} workspace={promoting} />}
      {retitling && <RetitleWorkspaceDialog workspace={retitling} onClose={() => setRetitling(null)} />}
      {transferring && <TransferDialog workspaces={transferring} onClose={() => setTransferring(null)} />}
      {servicesOf && <DevServicesDialog workspace={servicesOf} onClose={() => setServicesOf(null)} />}
      {sharing && <WorkspaceShareDialog workspace={sharing} onClose={() => setSharing(null)} />}
    </>
  );
  return { actions, transfer: setTransferring, dialogs };
}

const WorkspaceRow = memo(function WorkspaceRow({
  workspace,
  depth,
  shortcut,
  children,
  childrenFolded,
  picked,
  picking,
  actions,
  onNewSection,
}: {
  workspace: WorkspaceInfo;
  /** Picked among several, to act on them together. */
  picked: boolean;
  /** Some workspaces are picked. */
  picking: boolean;
  depth: number;
  shortcut: number | null;
  /** Its child workspaces, when it has some: a button folds them. */
  children: SidebarRow[] | null;
  childrenFolded: boolean;
  actions: WorkspaceActions;
  /** Names a new section, to file it in. */
  onNewSection: (workspace: WorkspaceInfo) => void;
}) {
  const color = useApp((s) => s.workspaceColors[workspace.id]);
  const selected = useApp((s) => shownWorkspace(s) === workspace.id);
  const routine = useApp((s) => routineOfWorkspace(s.routines, workspace.id));
  // Marked unread from its menu, the workspace shown says so too.
  const unread = !!workspace.unread;
  const [menu, setMenu] = useState<{ x: number; y: number; anchor?: HTMLButtonElement } | null>(null);
  const [renaming, setRenaming] = useState(false);
  const repos = workspace.state === "archived" ? workspaceRepoNames(workspace) : workspaceRepos(workspace);
  const ticket = workspace.tickets[0]?.identifier;
  const indicator = children && childrenFolded ? foldedIndicator(children) : null;
  return (
    <div className={cx("group/row relative", children && "grid grid-cols-[minmax(0,1fr)_auto_2rem]")}>
      {/* A div while renaming: in a button, the field's spaces would press it. */}
      <RowTag
        renaming={renaming}
        onMouseDown={(event) => {
          // ⇧-click picks rows, it does not select their text.
          if (event.shiftKey) event.preventDefault();
        }}
        onClick={(event) => {
          if (event.metaKey || event.ctrlKey || event.shiftKey) {
            actions.pick(workspace, event.shiftKey);
            return;
          }
          clearPicked();
          selectWorkspace(workspace.id);
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          setMenu({ x: event.clientX, y: event.clientY });
        }}
        data-workspace={workspace.slug}
        aria-current={selected ? "page" : undefined}
        aria-pressed={picking ? picked : undefined}
        data-picked={picked ? "" : undefined}
        className={cx(
          "relative w-full rounded-md py-1 text-left",
          children ? "col-span-full col-start-1 row-start-1 grid grid-cols-subgrid" : "flex flex-col",
          picked ? "bg-accent/10 ring-1 ring-inset ring-accent/35" : selected ? "bg-hover" : "group-hover/row:bg-hover/60",
          // Extensions load their own px-2 utility later; it would overwrite a child's pl-6.
          depth > 0 ? "pl-6" : "pl-2",
          (selected || menu || children) && !renaming ? "pr-8" : "pr-2",
          !renaming && "group-hover/row:pr-8 group-focus-within/row:pr-8",
        )}
      >
        <div className={cx("flex w-full min-w-0 items-center gap-2", children && "pr-2")}>
          {depth > 0 ? (
            <CornerDownRight size={11} className="-ml-3.5 shrink-0 text-faint" />
          ) : null}
          {color && (
            <span
              aria-label={color + " workspace"}
              role="img"
              className="pointer-events-none absolute inset-y-1.5 -left-1.5 w-[3px] rounded-full"
              style={{ backgroundColor: palette[color] }}
            />
          )}
          <StatusDot workspace={workspace} />
          {renaming ? (
            <RenameField workspace={workspace} onDone={() => setRenaming(false)} />
          ) : (
            <span
              className={cx(
                "min-w-0 flex-1 truncate",
                selected || unread ? "text-fg" : "text-muted",
                selected && !unread && "font-medium",
                unread && "font-semibold",
                workspace.state === "archived" && "text-faint",
              )}
            >
              {workspaceName(workspace)}
            </span>
          )}
          {workspace.pinned && depth === 0 && <Pin size={10} className="shrink-0 text-faint" aria-label="Pinned" />}
          {unread && <span title="Unread" className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />}
          <TasksCount count={workspace.running_tasks ?? 0} />
          <ShareMark workspaceId={workspace.id} />
          <RowPrs workspaceId={workspace.id} />
          <RowBadge workspace={workspace} />
          {shortcut != null && (
            <span className="hidden shrink-0 text-[10.5px] text-faint group-hover/row:inline">{kbd(`⌘${shortcut}`)}</span>
          )}
        </div>
        <div className="col-span-full ml-4 flex min-w-0 items-center gap-1.5 text-[11px] text-faint">
          {routine ? (
            <Badge
              tone={routine.state === "active" ? "success" : routine.state === "paused" ? "attention" : "neutral"}
              title={`Automation: ${scheduleText(routine.spec.schedule)}${routine.state === "active" ? "" : ", runs only by hand until activated"}`}
              className="shrink-0"
            >
              <Repeat size={10} /> {stateText(routine, new Date())}
            </Badge>
          ) : workspace.daily_review_date ? (
            <Badge
              tone="accent"
              title={`Automatic session review for ${workspace.daily_review_date}${workspace.explore ? " · read-only exploration" : ""}`}
              className="shrink-0"
            >
              <ClipboardCheck size={10} /> daily review
            </Badge>
          ) : workspace.explore && (
            <span title="Exploration: read-only, at each repo's base branch" className="inline-flex shrink-0 items-center gap-1 text-muted/80">
              <Telescope size={10} /> explore
            </span>
          )}
          {ticket && <span className="shrink-0 text-muted/80">{ticket}</span>}
          <span title={repos.length ? repos.join(" · ") : undefined} className="truncate">
            {repos.join(" · ") || (workspace.state === "creating" ? "" : "no repos")}
          </span>
        </div>
      </RowTag>
      {menu && (
        <WorkspaceMenu
          workspace={workspace}
          depth={depth}
          at={menu}
          actions={actions}
          onRename={() => setRenaming(true)}
          onNewSection={() => onNewSection(workspace)}
          onClose={() => setMenu(null)}
        />
      )}
      {children && (
        <button
          type="button"
          onClick={() => toggleChildren(workspace.id)}
          title={childrenFolded ? `Show its ${children.length} sub-workspaces` : "Hide its sub-workspaces"}
          aria-label={childrenFolded ? "Show sub-workspaces" : "Hide sub-workspaces"}
          aria-expanded={!childrenFolded}
          data-testid="row-children-toggle"
          className="relative col-start-2 row-start-1 mt-1 flex h-5 items-center gap-0.5 self-start rounded px-0.5 text-[10.5px] tabular-nums text-faint hover:bg-hover hover:text-fg"
        >
          {indicator?.needsInput && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-attention" aria-label="A sub-workspace needs input" />}
          {indicator?.working && (
            <span className="shrink-0 text-working" aria-label="A sub-workspace is working">
              <Spinner size={10} />
            </span>
          )}
          {childrenFolded && <span data-testid="row-children-count">{children.length}</span>}
          <ChevronRight size={12} className={cx("shrink-0 transition-transform", !childrenFolded && "rotate-90")} />
        </button>
      )}
      {!renaming && (
        <IconButton
          title={`Actions for ${workspaceName(workspace)}`}
          aria-haspopup="menu"
          aria-expanded={menu !== null}
          className={cx(
            "absolute right-1 top-1/2 -translate-y-1/2",
            !selected && !menu && "opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100",
            menu && "bg-hover text-fg",
          )}
          onClick={(event) => setMenu(menu?.anchor ? null : { x: 0, y: 0, anchor: event.currentTarget })}
        >
          <Ellipsis size={14} />
        </IconButton>
      )}
    </div>
  );
});

/** The row's clickable body: a button, or a div while its name is edited. */
function RowTag({
  renaming,
  children,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { renaming: boolean } & Record<`data-${string}`, string | undefined>) {
  if (renaming) {
    const { className, "aria-current": current } = props;
    return (
      <div className={className} aria-current={current} data-workspace={props["data-workspace"]}>
        {children}
      </div>
    );
  }
  return (
    <button type="button" {...props}>
      {children}
    </button>
  );
}

function WorkspacePalette({ id, close }: { id: string; close: () => void }) {
  const picked = useTransfers((s) => s.picked);
  const ids = picked.includes(id) ? picked : [id];
  const colors = useApp((s) => s.workspaceColors);
  const scope = ids.length > 1 ? " for " + ids.length + " workspaces" : "";
  return (
    <div className="flex h-9 items-center justify-between">
      {colorChoices.map((color) => {
        const current = ids.every((key) => (colors[key] ?? null) === color);
        const label = color ? "Set color" + scope + ": " + color : "Clear color" + scope;
        return (
          <button
            key={color ?? "clear"}
            type="button"
            role="menuitem"
            title={label}
            aria-label={label}
            aria-current={current || undefined}
            onKeyDown={(event) => {
              if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
              event.preventDefault();
              const button = event.currentTarget;
              const next = event.key === "ArrowLeft" ? button.previousElementSibling : button.nextElementSibling;
              if (next instanceof HTMLElement) next.focus();
            }}
            className="flex size-7 items-center justify-center rounded-lg hover:bg-hover focus-visible:bg-hover"
            onClick={() => {
              close();
              setWorkspaceColor(ids, color);
            }}
          >
            {color ? (
              <span className="grid size-4 place-items-center rounded-full text-black" style={{ backgroundColor: palette[color] }}>
                {current && <Check size={11} strokeWidth={3} />}
              </span>
            ) : <Ban size={16} className="text-muted" />}
          </button>
        );
      })}
    </div>
  );
}

/** A workspace's menu, by a right click on its row or on its tile, or by its row's "…" button. */
export function WorkspaceMenu({
  workspace,
  depth,
  at,
  actions,
  onRename,
  onNewSection,
  onClose,
}: {
  workspace: WorkspaceInfo;
  depth: number;
  at: { x: number; y: number; anchor?: HTMLElement };
  actions: WorkspaceActions;
  onRename: () => void;
  onNewSection: () => void;
  onClose: () => void;
}) {
  const picked = useTransfers((s) => s.picked);
  // Under a search or a dialog opened from the keyboard, it would take the keys typed there.
  const covered = useApp((s) => s.switcherOpen || s.createOpen || s.settingsOpen);
  useEffect(() => {
    if (covered) onClose();
  }, [covered]);
  return (
    <ContextMenu
      x={at.x}
      y={at.y}
      anchor={at.anchor}
      label={`Actions for ${workspaceName(workspace)}`}
      items={rowMenu(workspace, {
        picked: picked.includes(workspace.id),
        pickedCount: picked.length,
        onPick: () => actions.pick(workspace, false),
        // A moved workspace comes back before it is archived: the daemon brings it back, then archives it.
        archivable: workspace.state === "ready" || workspace.state === "cleanup_failed",
        onArchive: () => actions.archive(workspace),
        onPromote: () => actions.promote(workspace),
        onTransfer: () => actions.transfer(workspace),
        onServices: () => actions.services(workspace),
        onShare: () => actions.share(workspace),
        onRename,
        onAutoRename: () => actions.retitle(workspace),
        // A child shown under its parent follows it.
        sections: depth === 0 ? sectionsFor(workspace, useApp.getState()) : null,
        onNewSection,
      })}
      onClose={onClose}
    />
  );
}

function rowMenu(
  workspace: WorkspaceInfo,
  actions: {
    picked: boolean;
    pickedCount: number;
    onPick: () => void;
    archivable: boolean;
    onArchive: () => void;
    onPromote: () => void;
    onTransfer: () => void;
    onServices: () => void;
    onShare: () => void;
    onRename: () => void;
    onAutoRename: () => void;
    sections: SectionInfo[] | null;
    onNewSection: () => void;
  },
): MenuItem[] {
  const ready = workspace.state === "ready";
  const items: MenuItem[] = [
    workspace.unread
      ? { label: "Mark as read", icon: <MailOpen size={13} />, shortcut: "r", onSelect: () => void setUnread(workspace.id, false) }
      : { label: "Mark as unread", icon: <Mail size={13} />, shortcut: "r", onSelect: () => void setUnread(workspace.id, true) },
    ...(ready ? [reminderItem({ workspace })] : []),
    workspace.pinned
      ? { label: "Unpin", icon: <PinOff size={13} />, shortcut: "p", onSelect: () => void pinWorkspace(workspace.id, false) }
      : { label: "Pin", icon: <Pin size={13} />, shortcut: "p", onSelect: () => void pinWorkspace(workspace.id, true) },
    {
      label: "Workspace color",
      inline: (close) => <WorkspacePalette id={workspace.id} close={close} />,
    },
    { label: "Rename", icon: <Pencil size={13} />, onSelect: actions.onRename },
    { label: "Auto-rename…", icon: <Sparkles size={13} />, disabled: !ready, hint: ready ? "Name from recent messages" : "Available once the workspace is ready", onSelect: actions.onAutoRename },
  ];
  if (actions.sections) {
    items.unshift({ label: "Move to section", icon: <FolderInput size={13} />, submenu: sectionSubmenu(workspace, actions.sections, actions.onNewSection) });
  }
  // A moved workspace is read-only here: it comes back before anything else.
  const here = ready && !workspace.moved_to;
  if (here && !workspace.explore && !workspace.parent_id) {
    items.push({ label: "New sub-workspace…", icon: <Plus size={13} />, onSelect: () => openCreate(true, false, workspace.id) });
  }
  if (here) items.push({ label: "Open in", icon: <ExternalLink size={13} />, submenu: openSubmenu(workspace) });
  if (ready && sharingOffered(useApp.getState().identity)) items.push({ label: "Share workspace…", icon: <Users size={13} />, onSelect: actions.onShare });
  items.push("separator");
  if (workspace.branch) {
    items.push({ label: "Copy branch name", icon: <GitBranch size={13} />, onSelect: () => void copy(workspace.branch, "Branch name") });
  }
  items.push({ label: "Copy path", icon: <Copy size={13} />, onSelect: () => void copy(workspace.path, "Path") });
  if (workspace.explore && here) {
    items.push("separator", { label: "Continue as workspace", icon: <GitBranch size={13} />, onSelect: actions.onPromote });
  }
  const french = navigator.language.startsWith("fr"),
    transfer = transferCopy(french);
  items.push({
    label: actions.picked ? transfer.deselect : transfer.select,
    icon: <SquareCheck size={13} />,
    shortcut: "s",
    hint: "⌘-click",
    onSelect: actions.onPick,
  });
  if (actions.picked && actions.pickedCount > 1) {
    items.push("separator", {
      label: transfer.transferMany(actions.pickedCount),
      icon: <ArrowRightLeft size={13} />,
      onSelect: actions.onTransfer,
    });
  } else if (workspace.moved_to) {
    items.push("separator", { label: transfer.bringBack, icon: <Undo2 size={13} />, onSelect: actions.onTransfer });
  } else {
    const unavailable = transferUnavailable(workspace, french);
    items.push("separator", {
      label: transfer.transferItem,
      icon: <ArrowRightLeft size={13} />,
      disabled: unavailable != null,
      hint: unavailable ?? undefined,
      onSelect: actions.onTransfer,
    });
    if (here) {
      items.push({
        label: devServicesCopy(french).menu,
        icon: <Container size={13} />,
        onSelect: actions.onServices,
      });
    }
  }
  if (actions.archivable) {
    items.push("separator", { label: "Archive", icon: <Archive size={13} />, onSelect: actions.onArchive });
  }
  return items;
}

/** The sections a workspace can be filed in, "No section", and a new one. */
function sectionSubmenu(workspace: WorkspaceInfo, sections: SectionInfo[], onNewSection: () => void): MenuItem[] {
  const current = sections.some((s) => s.id === workspace.section_id) ? workspace.section_id : null;
  const items: MenuItem[] = sections.map((section) => {
    const matches = canEnterSection(workspace, section);
    return {
      label: section.name,
      icon: <SectionIcon section={section} size={13} />,
      current: section.id === current,
      disabled: section.id === current || !matches,
      hint: section.id === current ? "It is in this section" : matches ? undefined
        : workspace.state === "creating" ? "Available once the repos are ready" : `Requires ${section.repos?.join(", ")}`,
      onSelect: () => void setWorkspaceSection(workspace.id, section.id),
    };
  });
  items.push({
    label: "No section",
    current: current == null,
    disabled: current == null,
    hint: current == null ? "It is in no section" : "Back to Workspaces",
    onSelect: () => void setWorkspaceSection(workspace.id, null),
  });
  items.push("separator", { label: "New section…", icon: <FolderPlus size={13} />, onSelect: onNewSection });
  return items;
}

/** The apps the workspace folder opens in, read once and kept. */
let openApps: OpenApp[] | null = null;

function loadOpenApps() {
  void client
    .call("open.apps", {})
    .then((result) => (openApps = result.apps))
    .catch(() => {});
}

function openSubmenu(workspace: WorkspaceInfo): MenuItem[] {
  const open = async (app: string) => {
    try {
      await client.call("workspace.open", { workspace: workspace.id, app });
    } catch (error) {
      toast(`Could not open: ${errorMessage(error)}`, "error");
    }
  };
  if (!openApps) {
    loadOpenApps();
    return [{ label: "Looking for apps…", icon: <FolderOpen size={13} /> }];
  }
  return openApps.map((app) => ({ label: app.name, icon: <AppIcon kind={app.kind} size={13} />, onSelect: () => void open(app.id) }));
}

async function copy(text: string, what: string) {
  try {
    await copyText(text);
    toast(`${what} copied`);
  } catch {
    toast(`Could not copy the ${what.toLowerCase()}`, "error");
  }
}

/** The name, edited in place: Enter saves, Escape or leaving cancels. */
export function RenameField({ workspace, onDone }: { workspace: WorkspaceInfo; onDone: () => void }) {
  const [value, setValue] = useState(workspaceName(workspace));
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  const save = async () => {
    onDone();
    if (value.trim() === workspaceName(workspace)) return;
    try {
      upsertWorkspace(await client.call("workspace.rename", { workspace: workspace.id, title: value }));
    } catch (error) {
      toast(`Could not rename: ${errorMessage(error)}`, "error");
    }
  };
  return (
    <input
      ref={input}
      value={value}
      onChange={(event) => setValue(event.target.value)}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Enter") void save();
        if (event.key === "Escape") onDone();
      }}
      onBlur={onDone}
      className="min-w-0 flex-1 rounded border border-line-strong bg-bg px-1 text-[13px] text-fg outline-none"
      data-autofocus
      data-testid="rename-field"
    />
  );
}

/** The tasks its agents run now (background commands, subagents), from the daemon. */
function TasksCount({ count }: { count: number }) {
  if (count <= 0) return null;
  const tip =
    count === 1
      ? "1 agent task running: a background command or a subagent"
      : `${count} agent tasks running: background commands or subagents`;
  return <RowCount icon={Layers} tip={tip} testId="row-tasks" text={String(count)} />;
}

/** A count on a workspace's row, its meaning in its tooltip. */
function RowCount({ icon: Icon, tip, testId, text }: { icon: LucideIcon; tip: string; testId: string; text: string }) {
  return (
    <span title={tip} aria-label={tip} data-testid={testId} className="inline-flex shrink-0 items-center gap-0.5 text-[10.5px] tabular-nums text-muted">
      <Icon size={10} />
      {text}
    </span>
  );
}

/**
 * A shared workspace (story 53): who looks at it, and the guests' suggestions waiting for the
 * user, in its chats.
 */
function ShareMark({ workspaceId }: { workspaceId: string }) {
  const indicator = shareIndicator(useWorkspaceShares((s) => s.shares[workspaceId]));
  const chatIds = useApp(useShallow((s) => chatIdsOf(s.chats, workspaceId)));
  const pending = useWorkspaceShares((s) => pendingCount(s.suggestions, chatIds));
  return (
    <>
      {pending > 0 && (
        <Badge tone="attention" title={`${pending} ${pending === 1 ? "suggestion waits" : "suggestions wait"} for you`}>
          {pending}
        </Badge>
      )}
      {indicator && (
        <span title={indicator.title} aria-label={indicator.title} data-testid="row-shared" className="inline-flex shrink-0 items-center gap-0.5 text-[10.5px] text-accent">
          <Users size={11} />
          {indicator.viewers > 0 && <span className="tabular-nums">{indicator.viewers}</span>}
        </span>
      )}
    </>
  );
}

/** Lucide's glyph for each state, tinted by how much it needs the user. */
const PR_GLYPH: Record<PrStatusKind, [typeof GitPullRequest, string]> = {
  failing: [GitPullRequest, "text-danger"],
  conflict: [GitPullRequest, "text-danger"],
  changes: [GitPullRequest, "text-danger"],
  running: [GitPullRequest, "text-attention"],
  review: [GitPullRequest, "text-muted"],
  open: [GitPullRequest, "text-muted"],
  ready: [GitPullRequest, "text-success"],
  draft: [GitPullRequestDraft, "text-faint"],
  merged: [GitMerge, "text-accent"],
  closed: [GitPullRequestClosed, "text-faint"],
};

/**
 * The workspace's pull requests: the most urgent state's glyph and the number of its PR, `+N` for
 * the others. A click opens the PR on GitHub, or with several a menu of them; the row itself is not
 * selected. A question mark when it shows none and GitHub, for more than a moment, could not say.
 */
function RowPrs({ workspaceId }: { workspaceId: string }) {
  const shown = useApp((s) => !!s.appearance?.sidebar_pr_status);
  const prs = useWorkspacePrs((s) => s[workspaceId]);
  const summary = useMemo(() => prSummary(prs), [prs]);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const words = forgeWords(useForge());
  if (!shown) return null;
  if (!summary) {
    const failure = lastingFailure((prs ?? []).filter(prUnknown), Date.now());
    const title = failure && `Its ${words.shorts} could not be read: ${failure.error}`;
    return title ? (
      <span role="img" aria-label={title} title={title} data-testid="row-prs-unread" className="inline-flex shrink-0 items-center text-[10.5px] leading-none text-faint">
        <GitPullRequest size={12} />?
      </span>
    ) : null;
  }
  const [Glyph, tone] = PR_GLYPH[summary.kind];
  const first = summary.prs[0]!.pr;
  const others = summary.prs.length - 1;
  const unread = (prs ?? []).map(readFailureText).find(Boolean);
  const open = (event: React.MouseEvent | React.KeyboardEvent) => {
    event.stopPropagation();
    event.preventDefault();
    if (others === 0) {
      if (first.url) void openExternal(first.url);
      return;
    }
    const box = event.currentTarget.getBoundingClientRect();
    setMenu({ x: box.left, y: box.bottom + 4 });
  };
  const items: MenuItem[] = summary.prs.map(({ pr, kind }) => {
    const [Icon, color] = PR_GLYPH[kind];
    return {
      // The menu is narrow: the state is the icon's colour, and in words in the tooltip.
      label: `${words.number(pr.number)} ${pr.group ? `${pr.group} · ` : ""}${pr.repo}`,
      icon: <Icon size={13} className={color} />,
      hint: `${PR_STATUS_LABEL[kind]}${pr.title ? ` — ${pr.title}` : ""}`,
      disabled: !pr.url,
      onSelect: () => pr.url && void openExternal(pr.url),
    };
  });
  return (
    <>
      <span
        role="link"
        tabIndex={0}
        aria-label={`${words.shorts}: ${PR_STATUS_LABEL[summary.kind]}`}
        title={[`${others === 0 ? "Open it" : "Open one"} on ${words.name}`, prSummaryTitle(summary, words.number), unread].filter(Boolean).join("\n")}
        onClick={open}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") open(event);
        }}
        data-testid="row-prs"
        data-pr-status={summary.kind}
        className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded px-0.5 text-[10.5px] leading-none tabular-nums text-muted hover:bg-hover hover:text-fg"
      >
        <Glyph size={12} className={tone} />
        {words.number(first.number)}
        {others > 0 && <span className="text-faint">+{others}</span>}
      </span>
      {menu && (
        // The menu is a portal: its clicks would still reach the row's button through React.
        <span onClick={(event) => event.stopPropagation()} onContextMenu={(event) => event.stopPropagation()}>
          <ContextMenu x={menu.x} y={menu.y} items={items} onClose={() => setMenu(null)} />
        </span>
      )}
    </>
  );
}

function RowBadge({ workspace }: { workspace: WorkspaceInfo }) {
  if (workspace.moved_to) {
    const copy = transferCopy(navigator.language.startsWith("fr"));
    const idle = workspace.idle_since && copy.idleTitle(workspace.moved_to, clockTime(workspace.idle_since));
    return (
      <>
        {idle && (
          <span title={idle} aria-label={idle} data-testid="row-idle" className="inline-flex shrink-0 text-attention">
            <AlarmClock size={11} />
          </span>
        )}
        <Badge tone="accent" title={copy.movedBadgeTitle(workspace.moved_to)}>
          {copy.movedBadge(workspace.moved_to)}
        </Badge>
      </>
    );
  }
  if (workspace.state === "creating")
    return (
      <Badge tone="working">
        <Spinner size={10} /> creating
      </Badge>
    );
  if (workspace.state === "archiving")
    return (
      <Badge>
        <Spinner size={10} /> archiving
      </Badge>
    );
  if (workspace.state === "cleanup_failed") return <Badge tone="danger">cleanup failed</Badge>;
  if (workspace.state !== "ready") return null;
  const activity = shownActivity(workspace);
  if (activity === "needs_input") return <Badge tone="attention">needs input</Badge>;
  if (activity === "error") return <Badge tone="danger">error</Badge>;
  if (activity === "working")
    return (
      <span title="Working" className="text-working">
        <Spinner size={11} />
      </span>
    );
  return null;
}

/** A page of the main area, always at the same place above the workspaces. */
function PageEntry({
  page,
  icon: Icon,
  label,
  title,
  selected,
  lit = selected,
  children,
}: {
  page: Page;
  icon: LucideIcon;
  label: string;
  title: string;
  selected: boolean;
  /** Its icon takes the accent colour. */
  lit?: boolean;
  /** What it has to tell, at its end. */
  children?: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={() => showPage(page)}
      aria-current={selected ? "page" : undefined}
      title={title}
      className={cx("mx-2 mb-1 flex h-8 shrink-0 items-center gap-2 rounded-md px-2.5 text-[12.5px]", selected ? "bg-hover text-fg" : "text-muted hover:bg-hover hover:text-fg")}
      data-testid={`${page}-entry`}
    >
      <Icon size={14} className={cx("shrink-0", lit && "text-accent")} />
      <span className="flex-1 text-left">{label}</span>
      {children}
    </button>
  );
}

/** What waits for the user, every workspace together (docs/adr/inbox.md). */
function InboxEntry({ selected }: { selected: boolean }) {
  const count = useInboxCount();
  return (
    <PageEntry page="inbox" icon={Inbox} label="Inbox" title={`What waits for you, in every workspace (${labelOf("inbox.show")})`} selected={selected} lit={count > 0}>
      {count > 0 && (
        <span className="min-w-[18px] rounded-full bg-accent/20 px-1.5 text-center text-[11px] leading-[18px] font-medium text-fg" data-testid="inbox-count">
          {count}
        </span>
      )}
    </PageEntry>
  );
}

/** What Chauffeur does by itself (docs/adr/automations-page.md). */
function AutomationsEntry() {
  const { selected, failing } = useAutomationsEntry();
  return (
    <PageEntry page="automations" icon={Repeat} label="Automations" title="What Chauffeur does by itself: your automations, and the weekly review" selected={selected}>
      {failing && <span role="img" aria-label="An automation needs attention" title="An automation needs attention" className="mr-1 h-2 w-2 rounded-full bg-danger" />}
    </PageEntry>
  );
}
