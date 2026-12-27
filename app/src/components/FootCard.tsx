// What the foot of the sidebar has to tell the user until they deal with it: a card. On the rail of
// the folded sidebar (docs/adr/sidebar-rail.md) a card is its icon alone, which opens the sidebar
// over the page, on the card. So whatever a card tells reaches who lives with the rail too.

import { X, type LucideIcon } from "lucide-react";
import { createContext, type ReactNode, useContext } from "react";
import { create } from "zustand";
import { RailIcon } from "./rail/RailButton";
import { cx, IconButton } from "./ui";

/** On the rail, opens the sidebar over the page on a card, from its icon; null in the sidebar itself. */
export const OnRail = createContext<((card: string, icon: HTMLElement) => void) | null>(null);

const useClosed = create<{ closed: string[] }>(() => ({ closed: [] }));

/** A card the user closes for as long as the app runs, in the sidebar and on its rail at once. */
export function useClosable(card: string): [closed: boolean, close: () => void] {
  const closed = useClosed((s) => s.closed.includes(card));
  return [closed, () => useClosed.setState((s) => ({ closed: [...s.closed, card] }))];
}

export function FootCard({
  id,
  icon: Icon,
  tone,
  title,
  children,
  actions,
  onClose,
  closeTitle = "Close",
}: {
  id: string;
  icon: LucideIcon;
  /** How much it matters, on its icon. */
  tone: "attention" | "accent";
  title: string;
  children?: ReactNode;
  /** Under the text, as wide as the card. */
  actions?: ReactNode;
  onClose?: () => void;
  closeTitle?: string;
}) {
  const openSidebar = useContext(OnRail);
  const color = tone === "attention" ? "text-attention" : "text-accent";
  if (openSidebar) {
    return (
      <RailIcon name={title} onClick={(event) => openSidebar(id, event.currentTarget)} data-testid={`rail-${id}`}>
        <Icon size={17} className={color} />
      </RailIcon>
    );
  }
  return (
    <div className="mx-2 mb-2 shrink-0 rounded-lg border border-line bg-raised p-2.5 text-[12px] shadow-sm" data-card={id} data-testid={id}>
      <div className="flex items-start gap-2">
        <Icon size={14} className={cx("mt-px shrink-0", color)} />
        <div className="min-w-0 flex-1">
          <div className="font-medium text-fg">{title}</div>
          {children}
        </div>
        {onClose && (
          <IconButton title={closeTitle} onClick={onClose} className="-mt-1 -mr-2 shrink-0" data-closes-card data-testid={`${id}-close`}>
            <X size={12} />
          </IconButton>
        )}
      </div>
      {actions}
    </div>
  );
}
