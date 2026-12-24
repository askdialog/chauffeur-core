// LaTeX's own delimiters, which some models write instead of dollars: `\(x\)` within a line, `\[x\]`
// on its own. They give the tokens of `micromark-extension-math`, so that a formula is drawn, copied
// and found the same way however it is written. It does not read a bare `\begin{…}`.
import type {} from "micromark-extension-math";
import type { Code, Construct, Extension, State, TokenizeContext } from "micromark-util-types";

const BACKSLASH = 92;
const PARENTHESIS = { open: 40, close: 41 };
const BRACKET = { open: 91, close: 93 };

const isLineEnding = (code: Code) => code !== null && code < -2;
const isSpace = (code: Code) => code === -2 || code === -1 || code === 32;
/** A tab is one code, followed by the columns it fills. */
const charOf = (code: Code) => (code === null || code === -1 ? "" : code === -2 ? "\t" : String.fromCharCode(code));

/** Markdown also escapes a bracket to show it (`\[to do\]`): only what reads as TeX is a formula. */
const TEX = /\\[a-z]|[\^=+<>]|_(?:\{|\w\b)/i;
export const readsAsTex = (source: string) => TEX.test(source);
/** Nobody needs to escape a parenthesis to show it, but a pattern does: `\(foo\)`. */
const reads = (source: string, open: Code) =>
  readsAsTex(source) || (open === PARENTHESIS.open && source.trim() !== "" && !/\p{Ll}{3}/u.test(source));

const nextLineOfTheSameBlock: Construct = {
  partial: true,
  tokenize(effects, ok, nok) {
    return (code) => {
      effects.enter("lineEnding");
      effects.consume(code);
      effects.exit("lineEnding");
      return (next) => (this.parser.lazy[this.now().line] ? nok(next) : ok(next));
    };
  },
};

/** `\` followed by `close`. */
const ending = (close: number): Construct => ({
  partial: true,
  tokenize(effects, ok, nok) {
    return (code) => {
      effects.enter("mathTextSequence");
      effects.consume(code);
      return (next) => {
        if (next !== close) return nok(next);
        effects.consume(next);
        effects.exit("mathTextSequence");
        return ok;
      };
    };
  },
});

/** The texts whose end was read without a close: every later `\(` or `\[` would read it again. */
const unclosed = new Map([PARENTHESIS, BRACKET].map(({ open }) => [open, new WeakSet<TokenizeContext>()]));

/** Within a paragraph, a heading or a cell. */
const inText: Construct = {
  name: "texText",
  tokenize(effects, ok, nok) {
    const text = this;
    let source = "";
    let open: Code = null;
    let end = ending(PARENTHESIS.close);
    const take = (code: Code, then: State) => {
      source += charOf(code);
      effects.consume(code);
      return then;
    };

    const between: State = (code) => {
      if (code === null) {
        unclosed.get(open!)!.add(text);
        return nok(code);
      }
      if (isLineEnding(code)) {
        source += "\n";
        effects.enter("lineEnding");
        effects.consume(code);
        effects.exit("lineEnding");
        return between;
      }
      return code === BACKSLASH ? effects.attempt(end, close, value)(code) : value(code);
    };
    const value: State = (code) => {
      effects.enter("mathTextData");
      return code === BACKSLASH ? take(code, escaped) : inValue(code);
    };
    const inValue: State = (code) => {
      if (code === null || isLineEnding(code)) return leaveValue(code);
      return code === BACKSLASH ? effects.check(end, leaveValue, (next) => take(next, escaped))(code) : take(code, inValue);
    };
    // `\\` breaks a line in TeX: the second backslash opens nothing.
    const escaped: State = (code) => (code === null || isLineEnding(code) ? leaveValue(code) : take(code, inValue));
    const leaveValue: State = (code) => {
      effects.exit("mathTextData");
      return between(code);
    };
    const close: State = (code) => {
      if (!reads(source, open)) return nok(code);
      effects.exit("mathText");
      return ok(code);
    };

    return (code) => {
      effects.enter("mathText");
      effects.enter("mathTextSequence");
      effects.consume(code);
      return (next) => {
        if (next !== PARENTHESIS.open && next !== BRACKET.open) return nok(next);
        if (unclosed.get(next)!.has(text)) return nok(next);
        open = next;
        if (next === BRACKET.open) end = ending(BRACKET.close);
        effects.consume(next);
        effects.exit("mathTextSequence");
        return between;
      };
    };
  },
};

/** On lines of its own. Left open, it runs to the end of its block, as `$$` and a code fence do. */
const inFlow: Construct = {
  name: "texFlow",
  concrete: true,
  tokenize(effects, ok, nok) {
    const { interrupt } = this;
    const end = ending(BRACKET.close);
    let first = "";
    let onFirstLine = true;
    const take = (code: Code, then: State) => {
      if (onFirstLine) first += charOf(code);
      effects.consume(code);
      return then;
    };

    const line: State = (code) => {
      if (code === null || isLineEnding(code)) return lineEnd(code);
      if (isSpace(code)) {
        effects.enter("whitespace");
        return space(code);
      }
      return code === BACKSLASH ? effects.check(end, close, enterValue)(code) : enterValue(code);
    };
    const enterValue: State = (code) => {
      effects.enter("mathFlowValue");
      return code === BACKSLASH ? take(code, escaped) : value(code);
    };
    const space: State = (code) => {
      if (isSpace(code)) return take(code, space);
      effects.exit("whitespace");
      return line(code);
    };
    const value: State = (code) => {
      if (code === null || isLineEnding(code)) return leaveValue(lineEnd)(code);
      return code === BACKSLASH ? effects.check(end, leaveValue(close), (next) => take(next, escaped))(code) : take(code, value);
    };
    const escaped: State = (code) => (code === null || isLineEnding(code) ? value(code) : take(code, value));

    const leaveValue = (then: State): State => (code) => {
      effects.exit("mathFlowValue");
      return then(code);
    };

    const lineEnd: State = (code) => {
      if (onFirstLine && first.trim() !== "" && !readsAsTex(first)) return nok(code);
      if (interrupt) return ok(code);
      onFirstLine = false;
      return code === null ? done(code) : effects.attempt(nextLineOfTheSameBlock, line, done)(code);
    };

    // The sentence's punctuation stays with the formula, as TeX's users write it. Any other text
    // after it makes the whole a paragraph, whose formula `inText` reads.
    const close: State = (code) => {
      effects.enter("mathFlowFence");
      effects.enter("mathFlowFenceSequence");
      effects.consume(code);
      return (bracket) => {
        effects.consume(bracket);
        effects.exit("mathFlowFenceSequence");
        effects.exit("mathFlowFence");
        return punctuation;
      };
    };
    const punctuation: State = (code) => {
      if (code === null || !/[.,;:]/.test(charOf(code))) return tail(code);
      effects.enter("mathFlowValue");
      effects.consume(code);
      effects.exit("mathFlowValue");
      return tail;
    };
    const tail: State = (code) => {
      if (isSpace(code)) {
        effects.enter("whitespace");
        effects.consume(code);
        effects.exit("whitespace");
        return tail;
      }
      if (code !== null && !isLineEnding(code)) return nok(code);
      return onFirstLine && !readsAsTex(first) ? nok(code) : done(code);
    };
    const done: State = (code) => {
      effects.exit("mathFlow");
      return ok(code);
    };

    return (code) => {
      effects.enter("mathFlow");
      effects.enter("mathFlowFence");
      effects.enter("mathFlowFenceSequence");
      effects.consume(code);
      return (next) => {
        if (next !== BRACKET.open) return nok(next);
        effects.consume(next);
        effects.exit("mathFlowFenceSequence");
        effects.exit("mathFlowFence");
        return line;
      };
    };
  },
};

export const texDelimiters: Extension = { text: { [BACKSLASH]: inText }, flow: { [BACKSLASH]: inFlow } };
