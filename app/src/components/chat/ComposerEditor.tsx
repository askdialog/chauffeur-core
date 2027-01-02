// The chat composer's text field: CodeMirror in markdown mode, so that `inline code` and ``` fenced
// blocks are highlighted while the user types, a fence's info string naming the language, and
// previewed as chips and cards while the caret is elsewhere. The text stays the markdown typed,
// sent as it is: the preview only hides its marks, no language is picked elsewhere.

import { history, historyKeymap, insertNewline, isolateHistory, standardKeymap } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { HighlightStyle, syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { Compartment, EditorSelection, EditorState, type Extension, Prec, type Range } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  keymap,
  placeholder as placeholderWidget,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { type Ref, useEffect, useImperativeHandle, useRef } from "react";
import { type Left, type Place, spaced } from "@/lib/caret";
import { fenceLanguage } from "@/lib/codeLanguages";
import { codePreview } from "@/lib/codePreview";
import { editedByUser, externalText } from "@/lib/composerText";

export type ComposerEditorHandle = {
  focus: () => void;
  /** Whether the caret (no selection) is on the first / last line of the text: ↑ and ↓ leave the editor there. */
  edges: () => { top: boolean; bottom: boolean };
  /** Types `text` at the caret, over the selection if any, the caret after it, and focuses the editor. */
  insert: (text: string) => void;
  /**
   * Where words that come later go: typed there, before what is written meanwhile, the keyboard left
   * where it is. Once the editor is gone, `keep` writes them in its message.
   */
  place: (keep: (left: Left, words: string) => void) => Place;
};

type Box = { top: number; bottom: number };

/**
 * Whether the caret is on the text's first / last line as shown: a paragraph wrapped over several
 * rows is several lines here, so ↑ from its second row moves the caret, not out of the editor.
 * `caret`, `start` and `end` are the boxes of the caret and of the text's first and last
 * positions; without them (the editor not laid out), the text's own lines decide.
 */
export function visualEdges(
  caret: Box | null,
  start: Box | null,
  end: Box | null,
  lines: { top: boolean; bottom: boolean },
): { top: boolean; bottom: boolean } {
  if (!caret || !start || !end) return lines;
  // A box on the same row overlaps it vertically; rows of different heights (an inline chip) too.
  return {
    top: lines.top && caret.top < start.bottom,
    bottom: lines.bottom && caret.bottom > end.top,
  };
}

export function ComposerEditor({
  ref,
  value,
  disabled = false,
  placeholder,
  onChange,
  onKeyDown,
  onPaste,
}: {
  ref?: Ref<ComposerEditorHandle>;
  /** Replaces the text when it is not the one shown, the caret at its end, out of the undo history. */
  value: string;
  disabled?: boolean;
  placeholder: string;
  /** The text the user changed (typing, paste, undo); not called for a new `value`. */
  onChange: (text: string) => void;
  /** Runs before the editor's own keys: a key it prevents never reaches the editor. */
  onKeyDown: (event: KeyboardEvent) => void;
  /** Runs before the editor pastes the text: a paste it prevents inserts nothing. */
  onPaste: (event: ClipboardEvent) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const props = useRef({ value, onChange, onKeyDown, onPaste });
  props.current = { value, onChange, onKeyDown, onPaste };
  const options = useRef(new Compartment());
  const places = useRef(new Set<Awaited>());
  const deferredKeys = useRef(false);
  const handleKey = (event: KeyboardEvent) => {
    // WebKit may finish composition before its confirming Enter (keyCode 229).
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    props.current.onKeyDown(event);
  };
  useImperativeHandle(
    ref,
    () => ({
      focus: () => view.current?.focus(),
      edges: () => {
        const current = view.current;
        const main = current?.state.selection.main;
        if (!current || !main?.empty) return { top: false, bottom: false };
        const { doc } = current.state;
        const line = doc.lineAt(main.head);
        return visualEdges(
          current.coordsAtPos(main.head, main.assoc < 0 ? -1 : 1),
          current.coordsAtPos(0, 1),
          current.coordsAtPos(doc.length, -1),
          { top: line.number === 1, bottom: line.number === doc.lines },
        );
      },
      insert: (text) => {
        const current = view.current;
        if (!current) return;
        // As typed: it reaches `onChange` and the undo history.
        current.dispatch(current.state.replaceSelection(text), { userEvent: "input", scrollIntoView: true });
        current.focus();
      },
      place: (keep) => {
        const place: Awaited = { text: "", start: 0, end: 0, held: false, soFar: "" };
        places.current.add(place);
        return {
          keeps: true,
          show: (soFar) => {
            place.soFar = soFar;
            if (view.current) followSoFar(view.current);
          },
          hold: () => {
            if (view.current) leave(view.current.state, place);
            place.held = true;
            view.current?.dispatch({});
          },
          write: (words) => {
            places.current.delete(place);
            const current = view.current;
            if (!current) return keep(place, words);
            const { state } = current;
            const { start: from, end: to } = place;
            const insert = spaced(state.sliceDoc(0, from), words, state.sliceDoc(to));
            const changes = state.changes({ from, to, insert });
            const { main } = state.selection;
            current.dispatch({
              changes,
              // Left there, the caret comes after the words; elsewhere, it follows its own text.
              selection: main.from === from && main.to === to ? EditorSelection.cursor(from + insert.length) : state.selection.map(changes, 1),
              // ⌘Z takes them back, without what is typed right before or after.
              annotations: isolateHistory.of("full"),
              userEvent: "input",
              scrollIntoView: true,
            });
          },
          drop: () => {
            places.current.delete(place);
            view.current?.dispatch({});
          },
        };
      },
    }),
    [],
  );

  useEffect(() => {
    if (!host.current) return;
    const nav = host.current.ownerDocument.defaultView?.navigator;
    // Mobile CodeMirror defers native keys and replays them after reading the edited text.
    deferredKeys.current =
      /Android|Mobile/.test(nav?.userAgent ?? "") ||
      (/Apple Computer/.test(nav?.vendor ?? "") && (nav?.maxTouchPoints ?? 0) > 2);
    const { value: doc } = props.current;
    const created = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc,
        selection: { anchor: doc.length },
        extensions: [
          base,
          options.current.of(optionsFor(disabled, placeholder)),
          Prec.highest(
            EditorView.domEventHandlers({
              keydown: (event) => {
                if (deferredKeys.current) handleKey(event);
                return event.defaultPrevented;
              },
              paste: (event) => {
                props.current.onPaste(event);
                return event.defaultPrevented;
              },
              // Files dropped become attachments (the composer's drop target), never their text.
              drop: (event) => event.dataTransfer?.types.includes("Files") ?? false,
            }),
          ),
          // Before what is understood so far is drawn there.
          ViewPlugin.define(() => ({
            update: (update) => {
              if (update.docChanged) for (const place of places.current) if (place.held) follow(update, place);
            },
          })),
          // Before the placeholder, which goes meanwhile.
          Prec.high(EditorView.decorations.of(({ state }) => heardSoFar(state, places.current))),
          EditorView.updateListener.of((update) => {
            if (editedByUser(update.transactions)) props.current.onChange(update.state.doc.toString());
          }),
        ],
      }),
    });
    view.current = created;
    return () => {
      for (const place of places.current) leave(created.state, place);
      created.destroy();
      view.current = null;
    };
    // The view is made once; its options and text follow below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    view.current?.dispatch({ effects: options.current.reconfigure(optionsFor(disabled, placeholder)) });
  }, [disabled, placeholder]);

  useEffect(() => {
    const current = view.current;
    const spec = current && externalText(current.state, value);
    if (spec) current.dispatch(spec);
  }, [value]);

  return (
    <div
      ref={host}
      className="min-w-0"
      onKeyDownCapture={(event) => {
        // Desktop shortcuts must run before CodeMirror's post-composition filter.
        if (!deferredKeys.current) handleKey(event.nativeEvent);
      }}
    />
  );
}

/** Where words still to come go: where the caret is, and once it is `held` right there, followed as the text changes. */
type Awaited = Left & { held: boolean; /** What is understood of them so far. */ soFar: string };

/** Words still to come, as they are understood so far: seen where they will be written, and no part of the text. */
class SoFar extends WidgetType {
  constructor(readonly words: string) {
    super();
  }
  eq(other: SoFar) {
    return other.words === this.words;
  }
  toDOM() {
    const words = document.createElement("span");
    words.className = "cm-composer-so-far";
    // Read once they are written: until then they change every second.
    words.setAttribute("aria-hidden", "true");
    words.textContent = this.words;
    return words;
  }
  // A press there puts the caret beside them.
  ignoreEvent() {
    return false;
  }
}

const replaced = Decoration.mark({ class: "cm-composer-replaced" });

function heardSoFar(state: EditorState, places: Iterable<Awaited>): DecorationSet {
  const decorations: Range<Decoration>[] = [];
  for (const { soFar, held, start, end } of places) {
    if (!soFar) continue;
    const { from, to } = held ? { from: start, to: end } : state.selection.main;
    if (from < to) decorations.push(replaced.range(from, to));
    const widget = new SoFar(spaced(state.sliceDoc(0, to), soFar, state.sliceDoc(to)));
    // What is typed there goes before them as one speaks, and after them once one is done.
    decorations.push(Decoration.widget({ widget, side: held ? -1 : 1 }).range(to));
  }
  return Decoration.set(decorations, true);
}

/** What the editor leaves under the caret when it scrolls to it. */
const UNDER = 5;

/** Draws what is understood so far. Its end stays in sight if it was, as the caret does: one may be reading elsewhere in the message. */
function followSoFar(view: EditorView) {
  const below = () => (view.contentDOM.querySelector(".cm-composer-so-far")?.getBoundingClientRect().bottom ?? 0) - view.scrollDOM.getBoundingClientRect().bottom;
  const followed = below() <= 0;
  view.dispatch({});
  if (followed) view.scrollDOM.scrollTop += Math.max(0, below() + UNDER);
}

/** What `place` is to go by once the editor is gone: its text, and where the words go in it. */
function leave(state: EditorState, place: Awaited) {
  place.text = state.doc.toString();
  if (!place.held) [place.start, place.end] = [state.selection.main.from, state.selection.main.to];
}

/** What is written at a place comes after the words. What was selected there and is written over leaves its place alone. */
function follow({ startState, state, changes }: ViewUpdate, place: Left) {
  const selected = startState.sliceDoc(place.start, place.end);
  place.start = changes.mapPos(place.start, -1);
  place.end = Math.max(place.start, changes.mapPos(place.end, -1));
  if (state.sliceDoc(place.start, place.end) !== selected) place.end = place.start;
}

function optionsFor(disabled: boolean, placeholder: string): Extension {
  return [
    EditorState.readOnly.of(disabled),
    EditorView.editable.of(!disabled),
    placeholderWidget(placeholder),
  ];
}

/** The code previewed while the caret is elsewhere (lib/codePreview): chips and cards. */
const codePreviewPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = previewDecorations(view);
    }
    update(update: ViewUpdate) {
      if (
        update.docChanged ||
        update.selectionSet ||
        update.focusChanged ||
        update.viewportChanged ||
        syntaxTree(update.startState) !== syntaxTree(update.state)
      )
        this.decorations = previewDecorations(update.view);
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

/** A fenced block's language, in its card's corner while its fences are folded. */
class LanguageLabel extends WidgetType {
  constructor(readonly language: string) {
    super();
  }
  eq(other: LanguageLabel) {
    return other.language === this.language;
  }
  toDOM() {
    const label = document.createElement("span");
    label.className = "cm-composer-language";
    label.textContent = this.language;
    label.title = this.language;
    return label;
  }
}

// Code is not prose: the spelling is not checked there.
const noSpellcheck = { spellcheck: "false" };
const chip = Decoration.mark({ class: "cm-composer-chip", attributes: noSpellcheck });
const shownMark = Decoration.mark({ class: "cm-composer-mark" });
const hiddenMark = Decoration.replace({});

function previewDecorations(view: EditorView): DecorationSet {
  const { state } = view;
  const { from, to } = view.viewport;
  const selection = view.hasFocus ? state.selection.ranges : null;
  const { inline, blocks } = codePreview(state.doc, syntaxTree(state), selection, from, to);
  const decorations: Range<Decoration>[] = [];
  for (const { from, to, marks, open } of inline) {
    if (open) decorations.push(chip.range(from, to), ...marks.map((mark) => shownMark.range(mark.from, mark.to)));
    else decorations.push(chip.range(marks[0].to, marks[1].from), ...marks.map((mark) => hiddenMark.range(mark.from, mark.to)));
  }
  for (const { lines, fences, language, open } of blocks) {
    lines.forEach((at, index) => {
      const last = index === lines.length - 1;
      const fence = index === 0 || (last && fences.length === 2);
      const classes = ["cm-composer-code"];
      if (index === 0) classes.push("cm-composer-code-first");
      if (last) classes.push("cm-composer-code-last");
      if (fence && !open) classes.push(index === 0 && language ? "cm-composer-fence-label" : "cm-composer-fence-folded");
      decorations.push(Decoration.line({ class: classes.join(" "), attributes: noSpellcheck }).range(at));
    });
    fences.forEach((fence, index) => {
      const label = index === 0 && language ? new LanguageLabel(language) : undefined;
      decorations.push((open ? shownMark : Decoration.replace({ widget: label })).range(fence.from, fence.to));
    });
  }
  return Decoration.set(decorations, true);
}

// The Files editor's palette (CodeEditor) for the code; in the prose only the marks of markdown
// (fences, backticks, list marks) are dimmed, and inline code is set in the code font.
const highlightStyle = HighlightStyle.define([
  { tag: tags.monospace, fontFamily: "var(--font-mono)", fontSize: "var(--code-size)" },
  { tag: [tags.processingInstruction, tags.labelName], color: "var(--hl-meta)" },
  { tag: tags.comment, color: "var(--hl-comment)", fontStyle: "italic" },
  { tag: [tags.keyword, tags.modifier, tags.controlKeyword, tags.operatorKeyword, tags.definitionKeyword], color: "var(--hl-keyword)" },
  { tag: [tags.string, tags.special(tags.string), tags.regexp, tags.attributeValue], color: "var(--hl-string)" },
  { tag: [tags.number, tags.bool, tags.null, tags.atom, tags.constant(tags.name)], color: "var(--hl-number)" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.className], color: "var(--hl-function)" },
  { tag: [tags.typeName, tags.standard(tags.name), tags.namespace], color: "var(--hl-type)" },
  { tag: [tags.propertyName, tags.attributeName], color: "var(--hl-property)" },
  { tag: tags.tagName, color: "var(--hl-tag)" },
  { tag: tags.meta, color: "var(--hl-meta)" },
  { tag: tags.invalid, color: "#f06363" },
]);

// Sized and coloured as the textarea it replaced: it grows with the text up to 40% of the window,
// then scrolls.
const theme = EditorView.theme(
  {
    "&": { maxHeight: "40vh", minHeight: "38px", fontSize: "13px", color: "var(--color-fg)" },
    "&.cm-focused": { outline: "none" },
    // Lines wrap: in WebKit, the bar of a sideways scroll came and went under a line that wraps, and
    // the field's height with it.
    ".cm-scroller": { overflow: "hidden auto", fontFamily: "var(--font-sans)", lineHeight: "1.45" },
    ".cm-content": { padding: "10px 0 4px", caretColor: "var(--color-fg)" },
    ".cm-line": { padding: "0 12px" },
    ".cm-placeholder": { color: "var(--color-faint)" },
    ".cm-composer-so-far": { color: "var(--color-muted)", userSelect: "none", WebkitUserSelect: "none" },
    ".cm-composer-so-far ~ .cm-placeholder": { display: "none" },
    ".cm-composer-replaced": { opacity: "0.7" },
    // A fenced block's card: its lines side by side, the first and last ones closing it. Lines take
    // no vertical margin (the editor measures their boxes), and the fence lines, folded, give it
    // its top and bottom padding.
    ".cm-composer-code": {
      fontFamily: "var(--font-mono)",
      fontSize: "var(--code-size)",
      backgroundColor: "var(--code-bg)",
      margin: "0 8px",
      padding: "0 10px",
      borderLeft: "1px solid var(--color-line-strong)",
      borderRight: "1px solid var(--color-line-strong)",
    },
    ".cm-composer-code-first": {
      borderTop: "1px solid var(--color-line-strong)",
      borderTopLeftRadius: "6px",
      borderTopRightRadius: "6px",
    },
    ".cm-composer-code-last": {
      borderBottom: "1px solid var(--color-line-strong)",
      borderBottomLeftRadius: "6px",
      borderBottomRightRadius: "6px",
    },
    ".cm-composer-fence-folded": { lineHeight: "6px" },
    ".cm-composer-fence-label": { lineHeight: "18px", textAlign: "right" },
    // A very long info string ends with an ellipsis rather than widening the card.
    ".cm-composer-language": {
      display: "inline-block",
      maxWidth: "24ch",
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
      verticalAlign: "top",
      fontFamily: "var(--font-sans)",
      fontSize: "10.5px",
      color: "var(--color-faint)",
      userSelect: "none",
    },
    ".cm-composer-chip": {
      fontFamily: "var(--font-mono)",
      fontSize: "var(--code-size)",
      backgroundColor: "var(--code-bg)",
      border: "1px solid var(--color-line-strong)",
      borderRadius: "4px",
      padding: "1px 4px",
      boxDecorationBreak: "clone",
      WebkitBoxDecorationBreak: "clone",
    },
    // Backticks and fences shown while the caret is on their code: there, but out of the way.
    ".cm-composer-mark": { opacity: "0.5" },
  },
  { dark: true },
);

const base: Extension = [
  history(),
  // Shift+Enter breaks the line as typed, without the indentation markdown would add.
  keymap.of([{ key: "Shift-Enter", run: insertNewline }, ...standardKeymap, ...historyKeymap]),
  markdown({ codeLanguages: fenceLanguage, addKeymap: false, pasteURLAsLink: false, completeHTMLTags: false }),
  syntaxHighlighting(highlightStyle),
  codePreviewPlugin,
  EditorView.lineWrapping,
  // Spelling is checked and words stay as typed, as in the other text fields (`proseFieldProps`).
  // Tests and the window's shortcuts find the composer by these, and whether it is empty (chatJump).
  EditorView.contentAttributes.of({ spellcheck: "true", autocorrect: "off", writingsuggestions: "false", "aria-label": "Message", "data-testid": "composer" }),
  EditorView.contentAttributes.of((view) => ({ "data-composer": view.state.doc.length ? "text" : "empty" })),
  theme,
];
