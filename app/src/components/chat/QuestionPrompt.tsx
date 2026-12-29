// The agent's questions, answered in place of the composer, as in Claude Code's terminal: a tab
// per question, numbered options, a free answer, a review before sending, Esc to answer in the
// chat instead. Or among other tasks (the Tasks view), where the options are framed as buttons and
// the free answer has its field at once.

import type { RequestResponse } from "@chauffeur/protocol";
import { ArrowUp, Check, ChevronLeft, ChevronRight } from "lucide-react";
import { Fragment, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { QuestionItem } from "@/lib/chat";
import {
  answerOf,
  type Choice,
  choose,
  complete,
  confirmOther,
  goToTab,
  hasPreviews,
  initialState,
  moveCursor,
  needsReview,
  previewMarkdown,
  previewOf,
  rowsOf,
  typeOther,
} from "@/lib/questions";
import { guessLanguage } from "@/lib/highlight";
import { AutoFocusContext } from "./autoFocus";
import { Markdown } from "../Markdown";
import { cx, IconButton, proseFieldProps, Spinner } from "../ui";
import { SETTLE_MS, useSteadyPresses } from "../useSteadyPresses";

export const DECLINED =
  "The user declined to answer these questions and will reply in the chat instead.";

/**
 * Whether the user is in another view (the Tasks view beside the chat) or types in a field: a question that
 * comes up meanwhile leaves them the keyboard, since their next key would answer it unread.
 */
function keyboardElsewhere(prompt: HTMLElement | null): boolean {
  const focus = document.activeElement;
  if (!focus?.isConnected || prompt?.contains(focus)) return false;
  const view = focus.closest('[data-view]:not([data-pane="hidden"])');
  return focus.matches("input, textarea, select, [contenteditable=true]") || (!!view && !view.contains(prompt));
}

export function QuestionPrompt({
  item,
  respond,
  onEscape,
  embedded = false,
  writing,
}: {
  item: QuestionItem;
  respond: (requestId: string, response: RequestResponse) => Promise<void>;
  /** Esc sets the question aside rather than declining it: a child's, answered from its parent. */
  onEscape?: () => void;
  /** Among other tasks: it takes the keyboard only once the user is in it. */
  embedded?: boolean;
  /** Whether the user is writing where it comes up, in what it takes the place of. */
  writing?: () => boolean;
}) {
  const questions = item.questions;
  const [state, setState] = useState(() => initialState(questions));
  const [busy, setBusy] = useState(false);
  /** The option row under the pointer: its preview shows over the focused one's. */
  const [hovered, setHovered] = useState<number | null>(null);
  /** The preview box only grows while a question shows: a shorter preview under the pointer would
   * shrink the prompt, move the options under a still pointer, hover another one, and loop. */
  const [previewFloor, setPreviewFloor] = useState(0);
  const previewBox = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  // Among other tasks, their list does it.
  const steady = useSteadyPresses(root, !embedded);
  const other = useRef<HTMLInputElement>(null);
  const [focused, setFocused] = useState(!embedded);
  // Asked at its first drawing, while what it takes the place of is still there.
  const [interrupts] = useState(() => writing?.() ?? false);
  /** The keyboard answers it. Else the user was writing, or pressed a key before they could read it: it waits for a click, Tab or an arrow. */
  const [awake, setAwake] = useState(!interrupts);
  /** When the question on display came. */
  const cameAt = useRef(Date.now());
  const review = needsReview(questions);
  const onReview = state.tab >= questions.length;

  const autoFocus = useContext(AutoFocusContext);
  // Where it waits for the user, it keeps the keyboard once they are in it.
  const taken = useRef(autoFocus);
  useEffect(() => {
    if (!embedded && taken.current && !keyboardElsewhere(root.current)) root.current?.focus();
  }, [item.requestId, embedded]);
  useEffect(() => {
    if (embedded) return;
    if (state.editing) other.current?.focus();
    else if (!busy && taken.current && !keyboardElsewhere(root.current)) root.current?.focus();
  }, [state.editing, busy, embedded]);

  const apply = async ({ state: next, send, decline }: Choice) => {
    if (next.tab !== state.tab) cameAt.current = Date.now();
    setState(next);
    if (!send && !decline) return;
    setBusy(true);
    try {
      if (decline) await respond(item.requestId, { type: "deny", message: DECLINED });
      else {
        const answers: Record<string, string> = {};
        questions.forEach((q, i) => {
          answers[q.question] = answerOf(next, i);
        });
        await respond(item.requestId, { type: "answer", answers });
      }
    } finally {
      setBusy(false);
    }
  };

  useLayoutEffect(() => setPreviewFloor(0), [item.requestId, state.tab]);
  useLayoutEffect(() => {
    const height = previewBox.current?.offsetHeight ?? 0;
    if (height > previewFloor) setPreviewFloor(height);
  });

  /** Up or down the rows; among other tasks the free answer's is its field, where the keyboard then goes. */
  const move = (delta: number) => {
    const next = moveCursor(questions, state, delta);
    const row = next.cursor[next.tab];
    const typing = embedded && !onReview && rowsOf(questions[next.tab])[row].kind === "other";
    setState(typing ? choose(questions, next, row).state : next);
    if (embedded) (typing ? other : root).current?.focus();
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (busy || event.metaKey || event.ctrlKey || event.altKey) return;
    // The keyboard leads again: the preview follows the focused option, not the pointer.
    setHovered(null);
    const key = event.key;
    if (embedded && key === "Escape") {
      event.preventDefault();
      onEscape?.();
      return;
    }
    if (state.editing) {
      if (key === "Enter") {
        event.preventDefault();
        void apply(confirmOther(questions, state));
      } else if (key === "Escape" || key === "ArrowUp" || key === "ArrowDown") {
        event.preventDefault();
        move(key === "ArrowUp" ? -1 : key === "ArrowDown" ? 1 : 0);
      }
      return;
    }
    // The button that sends the free answer is the browser's to press.
    if ((key === "Enter" || key === " ") && (event.target as Element).closest("button:not([role=tab])")) return;
    const early = Date.now() - cameAt.current < SETTLE_MS;
    const moves = key === "Tab" || key.startsWith("Arrow");
    // Set aside, a child's question gives the composer back: Escape answers nothing.
    const answers = key.length === 1 || key === "Enter" || (key === "Escape" && !onEscape);
    if (moves ? !awake && early : answers && (!awake || early)) {
      event.preventDefault();
      if (!embedded) setAwake(false);
      return;
    }
    if (moves && !awake) {
      setAwake(true);
      // An arrow moves as well, Tab only comes into it.
      if (key === "Tab" && !event.shiftKey) return event.preventDefault();
    }
    const row = onReview ? state.review : state.cursor[state.tab];
    if (key === "ArrowUp" || key === "k") move(-1);
    else if (key === "ArrowDown" || key === "j") move(1);
    else if (key === "Enter" || key === " ") void apply(choose(questions, state, row));
    else if (/^[1-9]$/.test(key)) void apply(choose(questions, state, Number(key) - 1));
    else if (review && key === "ArrowRight") setState(goToTab(questions, state, state.tab + 1));
    else if (review && key === "ArrowLeft") setState(goToTab(questions, state, state.tab - 1));
    else if (key === "Tab") {
      // From one question to the next, then out of them; among other tasks it is the browser's from the start.
      const step = state.tab + (event.shiftKey ? -1 : 1);
      if (embedded || !review || step < 0 || step > questions.length) return;
      setState(goToTab(questions, state, step));
    }
    else if (key === "Escape") {
      if (onEscape) onEscape();
      else void apply({ state, send: false, decline: true });
    }
    else return;
    event.preventDefault();
  };

  return (
    <div className={embedded ? undefined : "mx-auto w-full max-w-[860px] px-5 pb-4 pt-1"}>
      <div
        ref={root}
        tabIndex={0}
        onFocus={() => {
          taken.current = true;
          if (embedded) setFocused(true);
        }}
        {...steady}
        onKeyDown={onKeyDown}
        onClick={() => setAwake(true)}
        {...(embedded
          ? {
              role: "group",
              "aria-label": questions[state.tab]?.question ?? "Your answers",
              onBlur: (event: React.FocusEvent) => setFocused(!!root.current?.contains(event.relatedTarget)),
            }
          : {})}
        className={
          embedded
            ? "rounded-md"
            : "max-h-[55vh] overflow-y-auto rounded-lg border border-accent/50 bg-raised px-4 py-3 shadow-lg outline-none focus-visible:border-accent"
        }
        data-request-state="open"
        data-testid="question-prompt"
      >
        {review && (
          <div className="mb-3 flex flex-wrap items-center gap-1.5 text-[12px]" role="tablist">
            <ChevronLeft size={13} className="text-faint" />
            {questions.map((q, i) => {
              const answered = answerOf(state, i).length > 0;
              return (
                <button
                  key={q.question}
                  role="tab"
                  tabIndex={-1}
                  aria-selected={state.tab === i}
                  onClick={() => setState(goToTab(questions, state, i))}
                  className={cx(
                    "flex items-center gap-1 rounded px-1.5 py-0.5",
                    state.tab === i ? "bg-accent/20 text-fg" : "text-muted hover:text-fg",
                  )}
                >
                  <Box checked={answered} round={false} />
                  {q.header || `Question ${i + 1}`}
                </button>
              );
            })}
            <button
              role="tab"
              tabIndex={-1}
              aria-selected={onReview}
              onClick={() => setState(goToTab(questions, state, questions.length))}
              className={cx(
                "flex items-center gap-1 rounded px-1.5 py-0.5",
                onReview ? "bg-accent/20 text-fg" : "text-muted hover:text-fg",
              )}
            >
              <Check size={11} className={complete(questions, state) ? "text-success" : "text-faint"} /> Submit
            </button>
            <ChevronRight size={13} className="text-faint" />
          </div>
        )}

        {/* By question: an answer that reads as the one before is another. */}
        {onReview ? (
          <Fragment key="review">
            <div className="mb-2 font-medium text-fg">Review your answers</div>
            <div className="mb-3 space-y-1.5">
              {questions.map((q, i) => (
                <div key={q.question}>
                  <div className="text-muted">● {q.question}</div>
                  <div className={cx("pl-4", answerOf(state, i) ? "text-fg" : "text-attention")}>
                    → {answerOf(state, i) || "no answer yet"}
                  </div>
                </div>
              ))}
            </div>
            <div className="mb-1 text-muted">Ready to send your answers?</div>
            {["Send answers", "Answer in the chat instead"].map((label, row) => (
              <OptionRow
                key={label}
                number={row + 1}
                label={label}
                active={focused && awake && state.review === row}
                framed={embedded}
                onClick={() => void apply(choose(questions, state, row))}
              />
            ))}
          </Fragment>
        ) : (
          (() => {
            const question = questions[state.tab];
            const previews = hasPreviews(question);
            const options = (
              <div onMouseLeave={() => setHovered(null)} className={previews ? "min-w-0 @2xl:w-[38%] @2xl:shrink-0" : undefined}>
                {rowsOf(question).map((row, index) => {
                  const active = focused && awake && state.cursor[state.tab] === index;
                  if (row.kind === "option") {
                    const picked = state.picked[state.tab].includes(row.label);
                    return (
                      <OptionRow
                        key={row.label}
                        number={index + 1}
                        label={row.label}
                        description={row.description}
                        active={active}
                        box={question.multi_select ? picked : undefined}
                        picked={!question.multi_select && picked}
                        framed={embedded}
                        onClick={() => void apply(choose(questions, state, index))}
                        onHover={previews ? () => setHovered(index) : undefined}
                      />
                    );
                  }
                  if (row.kind === "next") {
                    return (
                      <OptionRow
                        key="next"
                        number={index + 1}
                        label={state.tab === questions.length - 1 ? "Review" : "Next question"}
                        active={active}
                        framed={embedded}
                        onClick={() => void apply(choose(questions, state, index))}
                        onHover={previews ? () => setHovered(index) : undefined}
                      />
                    );
                  }
                  if (embedded) {
                    return (
                      <div key="other" className="mt-1.5 flex items-center rounded-md border border-line-strong bg-bg pr-0.5 focus-within:border-accent">
                        <input
                          {...proseFieldProps}
                          ref={other}
                          value={state.other[state.tab]}
                          onFocus={() => setState(choose(questions, state, index).state)}
                          onBlur={() => setState((current) => moveCursor(questions, current, 0))}
                          onChange={(e) => setState(typeOther(state, e.target.value))}
                          readOnly={busy}
                          placeholder="Or answer something else…"
                          aria-label="Another answer"
                          className="h-7 min-w-0 flex-1 bg-transparent px-2 text-[12.5px] text-fg outline-none placeholder:text-faint"
                          data-testid="question-other"
                        />
                        <IconButton
                          title="Send this answer"
                          disabled={busy || !state.other[state.tab].trim()}
                          onClick={() => void apply(confirmOther(questions, state))}
                        >
                          <ArrowUp size={14} />
                        </IconButton>
                      </div>
                    );
                  }
                  return (
                    <div
                      key="other"
                      onClick={() => void apply(choose(questions, state, index))}
                      onMouseEnter={previews ? () => setHovered(index) : undefined}
                      className={cx("flex cursor-pointer items-baseline gap-2 rounded px-1.5 py-1", active && "bg-hover")}
                    >
                      <Cursor active={active} />
                      <span className="w-4 shrink-0 text-right text-faint">{index + 1}.</span>
                      {state.editing && active ? (
                        <input
                          {...proseFieldProps}
                          ref={other}
                          value={state.other[state.tab]}
                          onChange={(e) => setState(typeOther(state, e.target.value))}
                          placeholder="Type your answer, then Enter"
                          className="min-w-0 flex-1 bg-transparent text-fg placeholder:text-faint focus:outline-none"
                          data-testid="question-other"
                        />
                      ) : (
                        <span className={state.other[state.tab] ? "text-fg" : "text-muted"}>
                          {state.other[state.tab] || "Type something…"}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            );
            const shown = previewOf(question, hovered ?? state.cursor[state.tab]);
            return (
              <Fragment key={state.tab}>
                <div className="mb-2 font-medium text-fg selectable">{question.question}</div>
                {previews ? (
                  // Beside the options, or below them in a narrow chat.
                  <div className="@container">
                    <div className="flex flex-col gap-3 @2xl:flex-row">
                      {options}
                      <div
                        ref={previewBox}
                        style={{ minHeight: previewFloor || undefined }}
                        className="max-h-[38vh] min-h-[72px] min-w-0 flex-1 overflow-auto rounded-md border border-line bg-panel px-3 py-2 font-mono text-[12px]"
                        data-testid="question-preview"
                      >
                        {shown ? (
                          <Markdown text={previewMarkdown(shown, guessLanguage)} />
                        ) : (
                          <div className="text-[11.5px] text-faint">No preview for this choice</div>
                        )}
                      </div>
                    </div>
                  </div>
                ) : (
                  options
                )}
              </Fragment>
            );
          })()
        )}

        {!embedded && (
          <div className="mt-3 flex items-center gap-2 text-[11px] text-faint">
            {busy && <Spinner size={10} />}
            {awake ? (
              <span>
                Enter to select · ↑↓ to move{review ? " · ←→ between questions" : ""} · Esc {onEscape ? "to set it aside" : "to answer in the chat"}
              </span>
            ) : (
              <span className="text-muted">
                {interrupts && `Your message is kept${onEscape ? ": Esc to go on with it" : ""} · `}
                Tab or ↑↓ to answer from the keyboard
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function OptionRow({
  number,
  label,
  description,
  active,
  box,
  picked = false,
  framed = false,
  onClick,
  onHover,
}: {
  number: number;
  label: string;
  description?: string;
  active: boolean;
  /** A multi-select option: its checkbox state. */
  box?: boolean;
  picked?: boolean;
  /** Drawn as a button, among other tasks. */
  framed?: boolean;
  onClick: () => void;
  /** The pointer is over it: its preview shows. */
  onHover?: () => void;
}) {
  return (
    <div
      onClick={onClick}
      onMouseEnter={onHover}
      className={cx(
        "flex cursor-pointer items-baseline gap-2",
        framed ? "mt-1.5 rounded-md border bg-raised px-2 py-1 hover:border-line-strong hover:bg-hover" : "rounded px-1.5 py-1",
        framed && (active ? "border-accent" : "border-line"),
        active && "bg-hover",
      )}
      data-option={label}
    >
      {!framed && <Cursor active={active} />}
      <span className={cx("shrink-0 text-right text-faint", framed ? "w-3" : "w-4")}>{number}.</span>
      {box !== undefined && <Box checked={box} round={false} />}
      <span className="min-w-0">
        <span className={cx(active || picked || framed ? "text-fg" : "text-muted", picked && "font-medium")}>{label}</span>
        {picked && <Check size={11} className="ml-1.5 inline text-success" />}
        {description && <span className="block text-[11.5px] leading-snug text-faint">{description}</span>}
      </span>
    </div>
  );
}

function Cursor({ active }: { active: boolean }) {
  return <span className={cx("w-3 shrink-0 text-accent", !active && "invisible")}>❯</span>;
}

function Box({ checked, round }: { checked: boolean; round: boolean }) {
  return (
    <span
      className={cx(
        "inline-flex h-3 w-3 shrink-0 items-center justify-center self-center border",
        round ? "rounded-full" : "rounded-[3px]",
        checked ? "border-accent-strong bg-accent-strong text-white" : "border-faint",
      )}
    >
      {checked && <Check size={8} strokeWidth={3} />}
    </span>
  );
}
