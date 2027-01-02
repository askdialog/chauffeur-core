// What the pages of Settings are made of: a setting's line, with its name, one sentence, its control
// and, once changed, the way back to its first value; and the controls the lines share.

import { Check, ChevronDown, ChevronRight, RotateCcw } from "lucide-react";
import { createContext, type CSSProperties, type KeyboardEvent, type ReactNode, type Ref, useContext, useEffect, useId, useRef, useState } from "react";
import { useDesktopNotifications } from "@/lib/desktopNotifications";
import { plural } from "@/lib/reviews";
import { isModified, type Now, type SettingId, settingOf, whereText } from "@/lib/settings";
import type { Update } from "@/state/settings";
import { Button, cx, inputClass, Popover, searchFieldProps, Select, type SelectOption, Toggle } from "../ui";

/** The keyboard goes to it with `focus`; `lit`, it stands out. */
export type Found = { id: SettingId; focus: boolean; lit: boolean };

/** What the window gives the lines of its pages. */
export interface SettingsWindow {
  now: Now;
  /** A change is on its way to the daemon. */
  busy: boolean;
  update: Update;
  read: () => void;
  /** Opens a setting's own panel, in place of its page. */
  open: (id: SettingId) => void;
  /** Shows a setting on its page. */
  show: (id: SettingId) => void;
  /** The setting a link, the search or its closed panel leads to. */
  found: Found | null;
  /** The lines show apart from their pages (Modified): each says where it is. */
  apart: boolean;
}

export const SettingsContext = createContext<SettingsWindow | null>(null);

export function useSettings(): SettingsWindow {
  const settings = useContext(SettingsContext);
  if (!settings) throw new Error("a setting shows outside the settings window");
  return settings;
}

const titleId = (id: string) => `setting-${id}`;
/** A control takes its name and its description from its line. */
export const named = (id: string) => ({ "aria-labelledby": titleId(id), "aria-describedby": `${titleId(id)}-hint` });

/** Lines in one frame, as every list of settings. */
export function Lines({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cx("divide-y divide-line rounded-lg border border-line bg-raised", className)}>{children}</div>;
}

export interface Back {
  /** The first value, in words. */
  said: string;
  run: () => void;
}

export function Line({ ref, id, title, hint, where, back, found = false, children, below }: {
  ref?: Ref<HTMLDivElement>;
  id: string;
  title: string;
  hint?: ReactNode;
  /** Over its name: where it is. */
  where?: ReactNode;
  /** Once it has another value than at first. */
  back?: Back;
  found?: boolean;
  /** Its control. */
  children?: ReactNode;
  below?: ReactNode;
}) {
  return (
    <div
      ref={ref}
      role="group"
      // A search leads the keyboard here when the control takes none.
      tabIndex={-1}
      aria-labelledby={titleId(id)}
      data-setting={id}
      data-found={found ? "" : undefined}
      className={cx(
        "relative focus:outline-none first:rounded-t-[7px] last:rounded-b-[7px]",
        back && "before:absolute before:inset-y-2 before:left-0 before:w-[3px] before:rounded-r-sm before:bg-accent",
        found && "bg-accent/10 !outline outline-accent -outline-offset-1",
      )}
    >
      <div className="flex min-h-[54px] items-center gap-4 py-2 pr-3 pl-4">
        <div className="min-w-0 flex-1">
          {where}
          <div id={titleId(id)} className="font-medium text-fg">{title}</div>
          {hint && <div id={`${titleId(id)}-hint`} className="text-[12px] leading-snug text-muted wrap-anywhere">{hint}</div>}
          {back && (
            <button type="button" onClick={back.run} className="flex min-h-6 items-center gap-1.5 text-left text-[12px] text-accent hover:underline" data-testid={`${id}-back`}>
              <RotateCcw size={12} className="shrink-0" /> Back to “{back.said}”
            </button>
          )}
        </div>
        {children && <div className="flex max-w-[60%] shrink-0 items-center gap-2" data-control>{children}</div>}
      </div>
      {below && <div className="space-y-2 px-4 pb-3">{below}</div>}
    </div>
  );
}

const CONTROL = ["button", "input", "select", "textarea"].map((tag) => `[data-control] ${tag}:not(:disabled)`).join();
/** The keyboard goes to what sets a line's setting. */
export const focusLine = (line: Element | null | undefined) => (line?.querySelector<HTMLElement>(CONTROL) ?? (line as HTMLElement | null | undefined))?.focus({ preventScroll: true });

/** A setting of the list, by its id; `hint` when what it says now is worth more than what it is for. */
export function Row({ id, hint, children, below }: { id: SettingId; hint?: ReactNode; children?: ReactNode; below?: ReactNode }) {
  const { now, update, show, found, apart } = useSettings();
  const setting = settingOf(id);
  const line = useRef<HTMLDivElement>(null);
  const here = found?.id === id ? found : null;
  useEffect(() => {
    if (!here) return;
    line.current?.scrollIntoView({ block: "center" });
    if (here.focus) focusLine(line.current);
  }, [here]);
  const back = isModified(setting, now) && setting.first
    ? {
        said: setting.first.said(now),
        run: () => {
          const change = setting.first?.back(now);
          // The way back goes with the change: the keyboard moves on to the control.
          focusLine(line.current);
          if (change && "desktop" in change) useDesktopNotifications.setState(change.desktop);
          else if (change) void update(change.settings);
        },
      }
    : undefined;
  return (
    <Line
      ref={line}
      id={id}
      title={setting.title}
      hint={apart ? undefined : (hint ?? setting.hint)}
      where={apart && (
        <button type="button" onClick={() => show(id)} className="block min-h-6 text-left text-[12px] text-muted hover:text-fg hover:underline">
          {whereText(setting)}
        </button>
      )}
      back={back}
      found={here?.lit}
      below={below}
    >
      {children}
    </Line>
  );
}

export function Switch({ id, on, disabled, onChange }: { id: string; on: boolean; disabled?: boolean; onChange: (on: boolean) => void }) {
  return (
    <button type="button" role="switch" aria-checked={on} {...named(id)} disabled={disabled} onClick={() => onChange(!on)}
      className="flex h-6 items-center rounded-full disabled:opacity-60" data-testid={id}>
      <Toggle on={on} />
    </button>
  );
}

/** A choice among a few values, one set by hand in settings.toml included. */
export function Choice<T extends string | number>({ id, title, value, choices, text, detail, width, onChange }: {
  id: string;
  /** The setting's name. */
  title: string;
  value: T;
  choices: readonly T[];
  text: (value: T) => string;
  detail?: (value: T) => string;
  width?: number;
  onChange: (value: T) => void;
}) {
  const all = choices.includes(value) ? choices : [value, ...choices];
  const options: SelectOption<string>[] = all.map((choice) => ({ value: String(choice), label: text(choice), description: detail?.(choice) }));
  return (
    <Select
      value={String(value)}
      options={options}
      title={`${title}: ${text(value)}`}
      width={width}
      onChange={(picked) => {
        const choice = all.find((one) => String(one) === picked);
        if (choice !== undefined) onChange(choice);
      }}
      className="!h-7 border border-line-strong bg-panel !px-2.5 !text-fg"
      testId={id}
    />
  );
}

const FIELD_WIDTH = 208;

/**
 * Text saved when the field loses the keyboard, or on Enter. Suggestions open under it, those that
 * hold what is typed; any other text is as good.
 */
export function TextControl({ id, value, placeholder, suggestions = [], disabled, style, onSave }: {
  id: string;
  value: string;
  placeholder?: string;
  suggestions?: readonly string[];
  disabled?: boolean;
  style?: CSSProperties;
  onSave: (value: string) => void;
}) {
  const [text, setText] = useState(value);
  const [open, setOpen] = useState(false);
  /** The suggestion the arrows are on: none until they move, Enter then saving the text. */
  const [active, setActive] = useState(-1);
  const field = useRef<HTMLInputElement>(null);
  const list = useId();
  const { busy } = useSettings();
  /** Typed since the daemon was last given the text: its answer leaves that alone. */
  const draft = useRef(false);
  // What it kept shows once it has answered everything, also when it refused the text.
  useEffect(() => {
    if (!busy && !draft.current) setText(value);
  }, [value, busy]);
  /** The arrows moved, not the mouse: under it, a row half hidden would scroll away. */
  const byKeys = useRef(false);
  useEffect(() => {
    if (byKeys.current) document.getElementById(`${list}-${active}`)?.scrollIntoView({ block: "nearest" });
    byKeys.current = false;
  }, [active, list]);
  // All of them until something else is typed: a name already saved would hide the others.
  const offered = text === value ? suggestions : suggestions.filter((name) => name.toLowerCase().includes(text.trim().toLowerCase()));
  const shown = open && offered.length > 0;
  const show = (on: boolean) => {
    setOpen(on);
    setActive(-1);
  };
  const save = (next: string) => {
    show(false);
    setText(next);
    draft.current = false;
    // With a change on its way, the value it had is a change too.
    if (next.trim() !== value || busy) onSave(next.trim());
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Enter") save((shown && offered[active]) || text);
    if (!offered.length || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
    event.preventDefault();
    const step = event.key === "ArrowDown" ? 1 : -1;
    setOpen(true);
    byKeys.current = true;
    setActive((at) => (at < 0 ? (step > 0 ? 0 : offered.length - 1) : (at + step + offered.length) % offered.length));
  };
  return (
    <>
      <span className="relative">
        <input ref={field} {...named(id)} {...searchFieldProps} value={text} placeholder={placeholder} disabled={disabled} style={{ ...style, width: FIELD_WIDTH }}
          {...(suggestions.length > 0 && {
            role: "combobox", "aria-autocomplete": "list", "aria-expanded": shown, "aria-controls": list,
            "aria-activedescendant": shown && active >= 0 ? `${list}-${active}` : undefined,
          })}
          onChange={(event) => {
            draft.current = true;
            setText(event.target.value);
            show(true);
          }}
          onClick={() => show(true)} onBlur={() => (draft.current ? save(text) : show(false))} onKeyDown={onKeyDown} className={cx(inputClass, suggestions.length > 0 && "!pr-6")} data-testid={id} />
        {suggestions.length > 0 && <ChevronDown size={12} className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 text-faint" />}
      </span>
      {shown && (
        <Popover anchor={field} width={FIELD_WIDTH} height={offered.length * 28 + 10} onClose={() => show(false)} testId={`${id}-suggestions`}>
          <div id={list} role="listbox" aria-labelledby={titleId(id)} className="min-h-0 overflow-y-auto p-1">
            {offered.map((name, i) => (
              <div key={name} id={`${list}-${i}`} role="option" aria-selected={name === value}
                // The field keeps the keyboard: losing it saves what is typed.
                onMouseDown={(event) => event.preventDefault()} onMouseMove={() => active !== i && setActive(i)} onClick={() => save(name)}
                className={cx("flex h-7 cursor-default items-center gap-2 rounded-[5px] px-2 text-[12.5px] text-fg", active === i && "bg-hover")}>
                <span className="min-w-0 flex-1 truncate">{name}</span>
                {name === value && <Check size={14} className="shrink-0" />}
              </div>
            ))}
          </div>
        </Popover>
      )}
    </>
  );
}

/** A number saved when the field loses the keyboard, or on Enter; one out of range goes back. */
export function NumberControl({ id, label, value, min, max, onSave }: {
  id: string;
  /** Its own name, when its line has other fields. */
  label?: string;
  value: number;
  min: number;
  max: number;
  onSave: (value: number) => void;
}) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const save = () => {
    const next = Number(text);
    if (next === value) return;
    if (!Number.isInteger(next) || next < min || next > max) return setText(String(value));
    onSave(next);
  };
  return (
    <input type="number" {...(label ? { "aria-label": label } : named(id))} min={min} max={max} value={text}
      onChange={(event) => setText(event.target.value)} onBlur={save} onKeyDown={(event) => event.key === "Enter" && save()}
      className={cx(inputClass, "!w-20")} data-testid={id} />
  );
}

/** How many of its things a setting's panel holds, on its button; while that is not known, only that it opens. */
export const heldText = (count: number | undefined, thing: string, none = "Add") => (count === undefined ? "Open" : count ? plural(count, thing) : none);

/** Opens a setting's panel; it says the value the panel changes. */
export function OpenPanel({ id, children }: { id: SettingId; children: string }) {
  const { open } = useSettings();
  return (
    <Button onClick={() => open(id)} aria-label={`${settingOf(id).title}: ${children}`} className="max-w-60" data-testid={id}>
      <span className="truncate">{children}</span>
      <ChevronRight size={13} className="shrink-0 text-muted" />
    </Button>
  );
}
