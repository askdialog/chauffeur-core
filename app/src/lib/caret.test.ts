import { expect, test } from "bun:test";
import { domTest } from "@/test/dom";
import { type Left, movedTo, placeIn, spaced, wordsIn } from "./caret";

const file = import.meta.path;

test("words take a space where they would stick to others, and none elsewhere", () => {
  expect(spaced("", "Fix it.", "")).toBe("Fix it.");
  expect(spaced("Hello", "fix it", "now")).toBe(" fix it ");
  expect(spaced("Bonjour à tous,", "corrige ça.", "")).toBe(" corrige ça.");
  expect(spaced("Is it ready?", "Yes.", "\nThen")).toBe(" Yes.");
  expect(spaced("Hello ", "fix it", ", please")).toBe("fix it");
  expect(spaced("(", "fix it", ")")).toBe("fix it");
  expect(spaced("- ", "fix it", "")).toBe("fix it");
  expect(spaced("line\n", "fix it", "(soon)")).toBe("fix it ");
});

/** `|` is the place in `before`, and the caret in `now` once the edit is done; the place is shown in the result. */
const moved = (before: string, now: string, caret = now.indexOf("|")) => {
  const text = now.replace("|", "");
  const at = movedTo(before.replace("|", ""), text, before.indexOf("|"), caret < 0 ? null : caret);
  return `${text.slice(0, at)}|${text.slice(at)}`;
};

test("a place follows what is written around it", () => {
  // Typed at the place: it comes after the words.
  expect(moved("Hello|", "Hello, thanks|")).toBe("Hello|, thanks");
  // Before it, after it, and taken away around it.
  expect(moved("one three|", "one two |three")).toBe("one two three|");
  expect(moved("one| three", "one three, four|")).toBe("one| three, four");
  expect(moved("one two| three", "one|two three")).toBe("onetwo| three");
  expect(moved("one two| three", "one| three")).toBe("one| three");
  expect(moved("Hello|", "|")).toBe("|");
  // The same letters on both sides: the caret tells which were typed.
  expect(moved("a|a", "a|aa")).toBe("aa|a");
  expect(moved("a|a", "aa|a")).toBe("a|aa");
  // A text set by the page says nothing of its caret.
  expect(moved("one| three", "one two three")).toBe("one| two three");
  expect(moved("one three|", "one two three")).toBe("one two three|");
});

test("words that come once the field is gone go where its caret was, or at the end of a message that changed", () => {
  const left: Left = { text: "First, then the tests.", start: 6, end: 6 };
  expect(wordsIn(left.text, left, "fix it")).toBe("First, fix it then the tests.");
  expect(wordsIn("Something else.", left, "Fix it.")).toBe("Something else. Fix it.");
  expect(wordsIn("fix this now", { text: "fix this now", start: 4, end: 8 }, "that")).toBe("fix that now");
  expect(wordsIn("", { text: "", start: 0, end: 0 }, "Fix it.")).toBe("Fix it.");
});

/** A message with its caret at `|`, or its selection between two. */
function field(text: string) {
  const area = document.createElement("textarea");
  document.body.append(area);
  area.value = text.replaceAll("|", "");
  area.setSelectionRange(text.indexOf("|"), text.lastIndexOf("|") - (text.split("|").length - 2));
  return area;
}

/** As a browser types in a field at a caret the user moved there. */
function type(area: HTMLTextAreaElement, at: number, words: string) {
  area.value = area.value.slice(0, at) + words + area.value.slice(at);
  area.setSelectionRange(at + words.length, at + words.length);
  area.dispatchEvent(new window.Event("input", { bubbles: true }));
}

domTest("written with the keyboard elsewhere, the words leave the end of the message in sight if it was", file, async () => {
  /** A message that shows 80 px of its text, this far down it, once its words are there. */
  const after = (text: string, down: number) => {
    const area = field(text);
    const sizes = { scrollHeight: () => (area.value.includes("Fix it.") ? 300 : area.value ? 200 : 80), clientHeight: () => 80 };
    for (const [name, get] of Object.entries(sizes)) Object.defineProperty(area, name, { get });
    area.scrollTop = down;
    const place = placeIn(area);
    place.hold();
    place.write("Fix it.");
    expect(document.activeElement).not.toBe(area);
    return area.scrollTop;
  };
  expect(after("|", 0)).toBeGreaterThanOrEqual(220);
  expect(after("Hello.|", 120)).toBeGreaterThanOrEqual(220);
  // One reads higher in it, or they came higher.
  expect(after("Hello.|", 40)).toBe(40);
  expect(after("Hello. | Thanks.", 120)).toBe(120);
});

domTest("written on both sides of the place meanwhile, the words still come there", file, async () => {
  const area = field("AB|CD");
  const place = placeIn(area);
  place.hold();
  type(area, 1, "x");
  type(area, 5, "y");
  place.write("-");
  expect(area.value).toBe("AxB - CDy");
});

domTest("a selection is written over, unless it was meanwhile", file, async () => {
  const area = field("Do |this| now");
  const place = placeIn(area);
  place.hold();
  type(area, 11, ", please");
  place.write("that");
  expect(area.value).toBe("Do that now, please");

  const other = field("Do |this| now");
  const second = placeIn(other);
  second.hold();
  other.value = "Do it now";
  other.setSelectionRange(5, 5);
  other.dispatchEvent(new window.Event("input", { bubbles: true }));
  second.write("only");
  expect(other.value).toBe("Do only it now");
});

domTest("the words go in their own field whatever has the keyboard, and leave it there", file, async () => {
  // As a browser writes: in the field that has the keyboard, whichever it is.
  Object.assign(document, {
    execCommand: (_: string, _ui: boolean, words: string) => {
      const active = document.activeElement as HTMLTextAreaElement;
      active.value += words;
      return true;
    },
  });
  const area = field("Hello.|");
  const search = document.createElement("input");
  document.body.append(search);
  const told: string[] = [];
  area.addEventListener("input", () => told.push(area.value));
  const blurred: string[] = [];
  search.addEventListener("blur", () => blurred.push("blur"));
  const place = placeIn(area);
  place.hold();
  search.focus();
  place.write("Fix it.");
  expect(area.value).toBe("Hello. Fix it.");
  // The page hears of it as of an edit.
  expect(told).toEqual(["Hello. Fix it."]);
  expect(search.value).toBe("");
  expect(document.activeElement).toBe(search);
  expect(blurred).toEqual([]);
});

domTest("a field that does not take typed words gets them all the same, and keeps its caret", file, async () => {
  Object.assign(document, { execCommand: () => false });
  const area = field("Do |it| now");
  area.focus();
  const place = placeIn(area);
  place.hold();
  type(area, 9, " please");
  area.setSelectionRange(1, 1);
  place.write("that");
  expect([area.value, area.selectionStart, area.selectionEnd]).toEqual(["Do that now please", 1, 1]);

  const second = placeIn(area);
  area.setSelectionRange(3, 7);
  second.hold();
  area.setSelectionRange(11, 11);
  second.write("the other one");
  expect([area.value, area.selectionStart, area.selectionEnd]).toEqual(["Do the other one now please", 20, 20]);
});

domTest("written at the end of a full field, the words are in sight; elsewhere it stays where it was", file, async () => {
  Object.assign(document, { execCommand: () => false });
  const scrolled = (text: string) => {
    const area = field(text);
    Object.defineProperty(area, "scrollHeight", { value: 200 });
    area.scrollTop = 30;
    area.focus();
    const place = placeIn(area);
    place.hold();
    place.write("Fix it.");
    return area.scrollTop;
  };
  expect(scrolled("Hello.|")).toBe(200);
  expect(scrolled("Hello.| Thanks.")).toBe(30);
});

domTest("a place let go follows nothing more, and one without a field left writes where it is kept", file, async () => {
  const area = field("Hello.|");
  const removed: string[] = [];
  const remove = area.removeEventListener.bind(area);
  area.removeEventListener = ((name: string, ...rest: [never]) => { removed.push(name); remove(name, ...rest); }) as typeof area.removeEventListener;
  const dropped = placeIn(area);
  dropped.hold();
  dropped.drop();
  expect(removed).toEqual(["input"]);

  const kept: [Left, string][] = [];
  const place = placeIn(area, { keep: (left, words) => kept.push([left, words]) });
  expect([dropped.keeps, place.keeps]).toEqual([false, true]);
  // The field is gone before the user is done.
  area.remove();
  place.hold();
  place.write("Fix it.");
  expect(kept).toEqual([[{ text: "Hello.", start: 6, end: 6 }, "Fix it."]]);
  expect(area.value).toBe("Hello.");
});
