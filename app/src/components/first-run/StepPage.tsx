import { type ReactNode, useEffect, useId, useRef } from "react";
import { Button } from "../ui";

/** One step's question, its answers under it. */
export function StepPage({ title, intro, width, children }: { title: string; intro: string; width: number; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="mx-auto w-full px-6 pt-[clamp(20px,11vh,112px)] pb-3" style={{ maxWidth: width + 48 }}>
      <h1 id={id} className="text-[21px] leading-7 font-semibold tracking-[-0.01em] text-fg">{title}</h1>
      <p className="mt-1 mb-5 text-[13px] text-muted">{intro}</p>
      {children}
    </section>
  );
}

/** What a step goes on with. Its button takes the keyboard as soon as it can be pressed: ↵ is then enough. */
export function StepFoot({ note, error, action, disabled, busy, onAction }: {
  note: ReactNode;
  error: string | null;
  action: string;
  disabled: boolean;
  busy: boolean;
  onAction: () => void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!disabled && document.activeElement === document.body) button.current?.focus();
  }, [disabled]);
  return (
    // In reach however long the lists above are.
    <div className="sticky bottom-0 mt-2 flex items-center gap-3 bg-bg py-3" data-keep-clear>
      <p className="min-w-0 flex-1 text-[12.5px] text-muted">{error ? <span role="alert" className="text-danger selectable">{error}</span> : note}</p>
      <Button ref={button} variant="primary" className="h-8 px-3.5 text-[13px]" disabled={disabled} busy={busy} onClick={onAction} data-testid="first-run-go">
        {action}
      </Button>
    </div>
  );
}
