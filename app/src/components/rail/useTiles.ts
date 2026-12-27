import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { railTiles } from "@/lib/rail";
import { MODIFIER_KEYS } from "@/lib/shortcuts";
import type { SidebarGroup } from "@/lib/workspaceOrder";
import type { OpenMenu } from "./TileMenu";

/**
 * The rail's tiles as they are drawn, and the menu open on one. Nothing moves while the mouse is on
 * them or the menu is open: a tile that came or went above would put another under a second click.
 */
export function useTiles(groups: SidebarGroup[], shown: string | null, rail: RefObject<HTMLElement | null>) {
  const [mouseOn, setMouseOn] = useState(false);
  // Once the window is left, nothing says that the mouse leaves the tiles.
  useEffect(() => {
    const left = () => setMouseOn(false);
    window.addEventListener("blur", left);
    return () => window.removeEventListener("blur", left);
  }, []);
  const [menu, setMenu] = useState<OpenMenu | null>(null);
  const menuRow = menu && groups.flatMap((group) => group.rows).find(({ workspace }) => workspace.id === menu.workspace);
  // Its workspace left the sidebar: the menu goes with it.
  if (menu && !menuRow) setMenu(null);
  const menuOpen = menu !== null;
  // Nor does it leave them when the user turns to the page to type: the key says it. Not one of the
  // menu, which leaves the keyboard where it was, nor ⌘ or ⇧ alone, which come before a click.
  useEffect(() => {
    if (!mouseOn || menuOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (!MODIFIER_KEYS.includes(event.key) && !rail.current?.contains(event.target as Node)) setMouseOn(false);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [mouseOn, menuOpen]);
  const still = mouseOn || menuOpen;
  const drawn = useRef<string[]>([]);
  const { tiles, others } = useMemo(() => railTiles(groups, shown, still ? drawn.current : null), [groups, shown, still]);
  drawn.current = tiles.map(({ id }) => id);

  // The tile of the workspace shown, chosen elsewhere, may be among those that do not fit: brought into
  // view once, when it may move, and once it is there (at launch, the workspaces come later).
  const revealed = useRef<string | null>(null);
  const hasTile = tiles.some(({ id }) => id === shown);
  useEffect(() => {
    if (still || revealed.current === shown || (shown && !hasTile)) return;
    revealed.current = shown;
    rail.current?.querySelector('[data-tile][aria-current="page"]')?.scrollIntoView({ block: "nearest" });
  }, [still, shown, hasTile]);

  // Let go, they are held again as the mouse moves, or clicks without having moved.
  const on = () => setMouseOn(true);
  return { tiles, others, menu, menuRow, setMenu, mouse: { onMouseEnter: on, onMouseMove: on, onMouseDownCapture: on, onMouseLeave: () => setMouseOn(false) } };
}
