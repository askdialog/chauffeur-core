import { ChevronRight, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

/**
 * What stands in the way of a line of the first launch, in its place: what it is, what to do, and
 * what was answered, folded. The other lines stay usable.
 */
export function Stuck({ icon: Icon, title, children, actions, detail, testId }: {
  icon: LucideIcon;
  title: string;
  children: ReactNode;
  actions: ReactNode;
  detail?: string | null;
  testId: string;
}) {
  return (
    <div role="group" aria-label={title} className="rounded-[10px] border border-attention/40 bg-attention/[0.06] px-4 py-3.5" data-testid={testId}>
      <div className="flex items-center gap-2 text-[14px] font-semibold text-fg">
        <Icon size={16} className="shrink-0 text-attention" /> {title}
      </div>
      <p className="mt-1 text-[12.5px] leading-[1.5] text-muted">{children}</p>
      <div className="mt-3 flex flex-wrap items-center gap-2">{actions}</div>
      {detail && <Disclosure label="Show details" className="mt-2"><p className="font-mono text-[11.5px] break-words text-muted selectable">{detail}</p></Disclosure>}
    </div>
  );
}

/** A line that unfolds what it says less of. */
export function Disclosure({ label, className, onOpen, children }: { label: string; className?: string; onOpen?: (open: boolean) => void; children: ReactNode }) {
  return (
    <details className={className} onToggle={(event) => onOpen?.(event.currentTarget.open)}>
      <summary className="group inline-flex h-7 cursor-pointer list-none items-center gap-1.5 text-[12.5px] text-muted hover:text-fg [&::-webkit-details-marker]:hidden">
        <ChevronRight size={13} className="shrink-0 transition-transform [details[open]>summary>&]:rotate-90" /> {label}
      </summary>
      {children}
    </details>
  );
}
