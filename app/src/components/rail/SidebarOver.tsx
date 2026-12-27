import { type RefObject, useEffect, useLayoutEffect, useRef } from "react";
import { closeSidebarOver, type SidebarOver as Purpose } from "@/state/app";
import { clearPicked, useTransfers } from "@/state/transfers";
import { Sidebar } from "../Sidebar";

/** What takes the keyboard as the sidebar opens: the workspace shown, or the first; what a card offers, or its cross. */
const landings = (purpose: Purpose) =>
  purpose === "list"
    ? ["[data-workspace][aria-current]", "[data-workspace]"]
    : ["button:not([data-closes-card])", "button"].map((button) => `[data-card="${CSS.escape(purpose.card)}"] ${button}`);

/**
 * The whole sidebar over the page, beside the rail. The page stays as it is behind, out of reach
 * (`App` makes it inert), until the user picks something in the sidebar, presses Esc or clicks
 * outside. `opener` is what to give the keyboard back to.
 */
export function SidebarOver({ purpose, opener }: { purpose: Purpose; opener: RefObject<HTMLElement | null> }) {
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const own = panel.current!;
    opener.current ??= document.activeElement as HTMLElement | null;
    const first = landings(purpose).map((selector) => own.querySelector<HTMLElement>(selector)).find(Boolean);
    (first ?? own).focus();
    // All of the card, not only what took the keyboard.
    first?.closest("[data-card]")?.scrollIntoView({ block: "nearest" });
  }, [purpose]);

  useEffect(() => {
    const own = panel.current!;
    // What opened from the sidebar since (a menu, a dialog, a picker) takes Esc and the clicks first;
    // not what the page behind holds of the sort.
    const covered = () => [...document.querySelectorAll("[role=dialog], [role=menu], [data-popover]")].some((one) => one !== own && !one.closest("[inert]"));
    const onKey = (event: KeyboardEvent) => {
      // A name being typed keeps its Esc.
      if (event.key !== "Escape" || covered() || (event.target as Element | null)?.closest?.("input, textarea")) return;
      event.preventDefault();
      event.stopPropagation();
      if (useTransfers.getState().picked.length > 0) clearPicked();
      else closeSidebarOver();
    };
    const onDown = (event: MouseEvent) => {
      const target = event.target as Element;
      // A button of the rail closes it by what it does: closed here, the page behind would be read on
      // the way to another workspace.
      if (own.contains(target) || covered() || target.closest("[data-sidebar] button, [data-global-feedback]")) return;
      // The click only closes: on the page it would also take the keyboard from the rail.
      event.preventDefault();
      closeSidebarOver();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("mousedown", onDown, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("mousedown", onDown, true);
    };
  }, []);

  return (
    <>
      <div className="fixed inset-y-0 right-0 left-14 z-40 bg-bg/65" data-testid="sidebar-over-page" />
      <div
        ref={panel}
        role="dialog"
        aria-label="Sidebar"
        tabIndex={-1}
        className="fixed bottom-0 left-14 z-40 shadow-[18px_0_40px_#000a] outline-none"
        // Under the banner that says the daemon is away.
        style={{ top: "var(--global-feedback-height, 0px)" }}
        data-testid="sidebar-over"
      >
        <Sidebar />
      </div>
    </>
  );
}
