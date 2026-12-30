// The sidebar folded to a rail (docs/adr/sidebar-rail.md): the pages, a tile for each workspace that
// is pinned, needs the user or works, and the sidebar's buttons. `+N` opens the whole sidebar over
// the page. Which workspaces have a tile, and what it says, is worked out in `lib/rail.ts`.

import { ChevronDown, Inbox, PanelLeftOpen, Plus, Repeat, Search, Settings, Users } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { useExtensionPages } from "@/extensions";
import { moveFocus } from "@/lib/arrowKeys";
import { labelOf } from "@/lib/shortcuts";
import { shownWorkspace } from "@/lib/workspaceInFront";
import { closeSidebarOver, openCreate, openSettings, openSidebarOver, openSwitcher, shownPage, showPage, type SidebarOver as Purpose, toggleSidebar, useApp } from "@/state/app";
import { useSharingOffered } from "@/state/identity";
import { useAutomationsEntry } from "@/state/automations";
import { useInboxCount } from "@/state/inbox";
import { useSidebarList } from "@/state/sidebar";
import { clearPicked, pick } from "@/state/transfers";
import { OnRail } from "../FootCard";
import { SidebarNotices, useWorkspaceActions } from "../Sidebar";
import { cx } from "../ui";
import { RailButton, RailDot, RailIcon } from "./RailButton";
import { RailScroll } from "./RailScroll";
import { RailTile } from "./RailTile";
import { SidebarOver } from "./SidebarOver";
import { TileMenu } from "./TileMenu";
import { useTiles } from "./useTiles";

/** The room of the first `count` tiles: 32 px each, 5 between them and 4 around. */
const roomFor = (count: number) => count * 37 + 3;

export function Rail() {
  const { groups, visible, shortcuts } = useSidebarList();
  const shown = useApp(shownWorkspace);
  const page = useApp((s) => s.page);
  const canShare = useSharingOffered();
  const extensionPages = useExtensionPages();
  const over = useApp((s) => s.sidebarOver);
  const rail = useRef<HTMLElement>(null);
  const { tiles, others, menu, menuRow, setMenu, mouse } = useTiles(groups, shown, rail);
  const { actions, dialogs } = useWorkspaceActions((workspace, range) => {
    // Several are picked in the list, where they show.
    pick(workspace.id, range, visible);
    openSidebarOver("list");
  });

  const opener = useRef<HTMLElement | null>(null);
  const toggleOver = useCallback((purpose: Purpose, button: HTMLElement) => {
    if (useApp.getState().sidebarOver && opener.current === button) return closeSidebarOver();
    opener.current = button;
    openSidebarOver(purpose);
  }, []);
  const openCard = useCallback((card: string, icon: HTMLElement) => toggleOver({ card }, icon), [toggleOver]);
  useLayoutEffect(() => {
    if (over || !opener.current) return;
    // Closed by another button of the rail, that one keeps the keyboard. The card that opened it may be
    // dealt with since.
    if (document.activeElement === document.body) (opener.current.isConnected ? opener.current : rail.current?.querySelector("button"))?.focus();
    opener.current = null;
  }, [over]);
  // Picked in the list, workspaces are no more once it is closed.
  useEffect(() => {
    if (!over) clearPicked();
  }, [over]);

  return (
    <>
      <nav
        ref={rail}
        aria-label="Folded sidebar"
        className="flex h-full w-14 shrink-0 flex-col items-center gap-[5px] border-r border-line bg-sidebar pt-2 pb-2.5"
        onKeyDown={(event) => moveFocus(event, "button")}
        data-arrow-keys
        data-sidebar
        data-testid="sidebar-rail"
      >
        <RailIcon name="Unfold the sidebar" keys={labelOf("sidebar.toggle")} onClick={() => toggleSidebar(false)} data-folds-sidebar data-testid="unfold-sidebar">
          <PanelLeftOpen size={17} />
        </RailIcon>
        <InboxIcon />
        <AutomationsIcon />
        {extensionPages.map(({ id, icon: Icon, label, shortcut }) => (
          <RailIcon key={id} name={label} keys={labelOf(shortcut)} selected={page === id} onClick={() => showPage(id)} data-testid={`rail-${id}`}>
            <Icon size={17} />
          </RailIcon>
        ))}
        <hr className="my-[5px] w-7 shrink-0 border-line-strong" />
        {/* The tiles give way first, down to three of them and half of the next, which fades; then the notices scroll. */}
        <RailScroll className="shrink-[9999]" style={{ minHeight: roomFor(Math.min(tiles.length, 3.5)) }} {...mouse} data-testid="rail-tiles">
          {tiles.map(({ id, row }) =>
            row ? (
              <RailTile key={id} workspace={row.workspace} shortcut={shortcuts.get(id) ?? null} shown={id === shown} onMenu={setMenu} />
            ) : (
              <span key={id} className="size-8 shrink-0" />
            ),
          )}
        </RailScroll>
        {others > 0 && (
          <RailButton
            name={`${others} other ${others === 1 ? "workspace" : "workspaces"}`}
            says={{ text: "Open the list" }}
            onClick={(event) => toggleOver("list", event.currentTarget)}
            aria-expanded={over !== null}
            className={cx("size-8 border border-dashed border-line-strong text-[11.5px] font-semibold", over ? "bg-hover text-accent" : "text-muted hover:bg-hover hover:text-fg")}
            data-testid="rail-others"
          >
            +{others}
          </RailButton>
        )}
        {/* The arrow takes no room: 12 px, less the gap before it. */}
        <RailScroll className="mt-auto" more={<ChevronDown size={12} className="relative -mt-[17px] shrink-0 text-muted" data-testid="rail-more-notices" />} data-testid="rail-notices">
          <OnRail.Provider value={openCard}>
            <SidebarNotices />
          </OnRail.Provider>
        </RailScroll>
        <RailIcon name="New workspace" keys={labelOf("workspace.new")} onClick={() => openCreate()}>
          <Plus size={17} />
        </RailIcon>
        <RailIcon name="Search everything" keys={labelOf("switcher.open")} onClick={() => openSwitcher()}>
          <Search size={17} />
        </RailIcon>
        {canShare && (
          <RailIcon name="Sharing" selected={page === "sharing"} onClick={() => showPage("sharing")}>
            <Users size={17} />
          </RailIcon>
        )}
        <RailIcon name="Settings" keys={labelOf("settings.open")} onClick={() => openSettings()}>
          <Settings size={17} />
        </RailIcon>
      </nav>
      {menu && menuRow && <TileMenu row={menuRow} menu={menu} onMenu={setMenu} actions={actions} />}
      {over && <SidebarOver purpose={over} opener={opener} />}
      {dialogs}
    </>
  );
}

function InboxIcon() {
  const selected = useApp((s) => shownPage(s) === "inbox");
  const count = useInboxCount();
  return (
    <RailIcon
      name="Inbox"
      says={count > 0 ? { text: count === 1 ? "1 item waits for you" : `${count} items wait for you` } : null}
      keys={labelOf("inbox.show")}
      selected={selected}
      onClick={() => showPage("inbox")}
      data-testid="rail-inbox"
    >
      <Inbox size={17} />
      {count > 0 && (
        <span className="absolute -top-[3px] -right-[3px] min-w-4 rounded-full bg-accent-strong px-1 text-center text-[11px] leading-4 font-semibold text-white">
          {count > 99 ? "99+" : count}
        </span>
      )}
    </RailIcon>
  );
}

function AutomationsIcon() {
  const { selected, failing } = useAutomationsEntry();
  return (
    <RailIcon
      name="Automations"
      says={failing ? { text: "An automation needs attention", tone: "danger" } : null}
      selected={selected}
      onClick={() => showPage("automations")}
      data-testid="rail-automations"
    >
      <Repeat size={17} />
      {failing && <RailDot />}
    </RailIcon>
  );
}
