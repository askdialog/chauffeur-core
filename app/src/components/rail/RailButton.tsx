import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";
import { cx, Kbd } from "../ui";

/** What a button of the rail has to say besides its name: in its tooltip, and to who does not see it. */
export type Says = { text: string; tone?: keyof typeof TONE };

const TONE = {
  attention: "text-attention",
  working: "text-working",
  danger: "text-danger",
  accent: "text-accent",
};

type Tip = { name: string; says?: Says | null; /** Its shortcut, as this platform names it. */ keys?: string };
type RailButtonProps = Omit<React.ComponentProps<"button">, "name" | "title" | "aria-label"> & Tip;

/** The one button whose name shows: the last that the mouse or the keyboard reached. */
const useTipped = create<{ button: HTMLElement | null }>(() => ({ button: null }));

/** A button of the folded sidebar: it has no room for its name, which shows beside it on hover and on keyboard focus. */
export function RailButton({ name, says, keys, className, children, onClick, onContextMenu, ...rest }: RailButtonProps) {
  const button = useRef<HTMLButtonElement>(null);
  /** Clicked, or its name put away: it does not show again before the mouse comes back. */
  const done = useRef(false);
  const tipped = useTipped((s) => s.button !== null && s.button === button.current);
  const show = () => useTipped.setState({ button: button.current });
  const hide = () => tipped && useTipped.setState({ button: null });
  const putAway = () => {
    done.current = true;
    hide();
  };
  return (
    <>
      <button
        {...rest}
        ref={button}
        type="button"
        aria-label={says ? `${name}, ${says.text[0].toLowerCase()}${says.text.slice(1)}` : name}
        onMouseEnter={() => void (done.current = false)}
        // Not as it enters: a tile that comes under a still mouse, while the user types, was not pointed at.
        onMouseMove={() => !tipped && !done.current && show()}
        onMouseLeave={hide}
        // A click's focus is not the keyboard's.
        onFocus={(event) => event.currentTarget.matches(":focus-visible") && show()}
        onBlur={hide}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || !tipped) return;
          // Taken here: it would interrupt the agent of the page.
          event.preventDefault();
          event.stopPropagation();
          putAway();
        }}
        onClick={(event) => {
          putAway();
          onClick?.(event);
        }}
        onContextMenu={(event) => {
          putAway();
          onContextMenu?.(event);
        }}
        className={cx("relative flex shrink-0 items-center justify-center rounded-lg", className)}
      >
        {children}
      </button>
      {tipped && <RailTip anchor={button.current!} name={name} says={says} keys={keys} />}
    </>
  );
}

function RailTip({ anchor, name, says, keys }: Tip & { anchor: HTMLElement }) {
  const [at, setAt] = useState(() => anchor.getBoundingClientRect());
  // A tile the keyboard reaches is scrolled into view once it has the focus.
  useEffect(() => {
    const follow = () => setAt(anchor.getBoundingClientRect());
    window.addEventListener("scroll", follow, true);
    return () => window.removeEventListener("scroll", follow, true);
  }, [anchor]);
  return createPortal(
    <div
      role="tooltip"
      style={{ left: at.right + 12, top: at.top + at.height / 2 }}
      className="pointer-events-none fixed z-[45] max-w-[320px] -translate-y-1/2 rounded-lg border border-line-strong bg-raised px-2.5 py-1.5 text-[12.5px] leading-[18px] shadow-xl shadow-black/60"
    >
      <div className="flex items-center gap-2">
        <span className="min-w-0 break-words font-semibold text-fg">{name}</span>
        {keys && <Kbd>{keys}</Kbd>}
      </div>
      {says && <div className={cx("break-words", says.tone ? TONE[says.tone] : "text-muted")}>{says.text}</div>}
    </div>,
    document.body,
  );
}

/** At a button's corner: something of it failed. */
export function RailDot() {
  return <span className="absolute top-1 right-1 size-2 rounded-full bg-danger" />;
}

/** A button of the rail that stands for a page or an action, above and below its tiles. */
export function RailIcon({ selected, className, ...rest }: RailButtonProps & { selected?: boolean }) {
  return (
    <RailButton
      {...rest}
      aria-current={selected ? "page" : undefined}
      className={cx("h-[34px] w-9", selected ? "bg-hover text-accent" : "text-muted hover:bg-hover hover:text-fg", className)}
    />
  );
}
