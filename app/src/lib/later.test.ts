import { expect, test } from "bun:test";
import { hourText } from "./clock";
import { laterChoices } from "./inbox";
import { choiceText, fieldValue, momentText, pickable, usualChoice } from "./later";

/** The space before AM and PM is not an ordinary one everywhere. */
const plain = (text: string) => text.replace(/\s/g, " ");

test("an hour is written as the Mac writes it, whatever the language of the web view", () => {
  const late = new Date(2026, 11, 27, 23, 10);
  const morning = new Date(2026, 11, 28, 9);
  expect([late, morning].map((at) => plain(hourText(at, true)))).toEqual(["23:10", "09:00"]);
  expect([late, morning].map((at) => plain(hourText(at, false)))).toEqual(["11:10 PM", "9:00 AM"]);
  // Nothing told: as the web view does.
  expect(plain(hourText(late, null))).toBe(plain(late.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })));
});

test("each choice says its exact hour", () => {
  const said = (now: Date) => laterChoices(now).map((one) => choiceText(one, now, (at) => hourText(at, true)));
  expect(said(new Date(2026, 11, 29, 20, 10))).toEqual([
    "In 30 minutes · 20:40",
    "In 1 hour · 21:10",
    "In 3 hours · 23:10",
    "Tomorrow at 09:00",
    "Monday at 09:00",
  ]);
  expect(said(new Date(2026, 11, 29, 2, 10)).slice(3)).toEqual(["This morning at 09:00", "Monday at 09:00"]);
});

test("a moment ends a sentence, with the day it needs", () => {
  const now = new Date(2026, 11, 27, 20, 10);
  const text = (at: Date) => momentText(at, now, (one) => hourText(one, true));
  expect(text(new Date(2026, 11, 27, 23, 10))).toBe("at 23:10");
  // Tomorrow is the next day, not the next twenty-four hours.
  expect(text(new Date(2026, 11, 28, 0, 5))).toBe("tomorrow at 00:05");
  expect(text(new Date(2027, 0, 2, 9))).toBe("on Saturday at 09:00");
  expect(text(new Date(2027, 0, 3, 9))).toBe("on 3 January at 09:00");
});

test("the keyboard starts on the last choice taken, on tomorrow when it is not offered", () => {
  const sunday = new Date(2026, 11, 27, 20, 10);
  expect(usualChoice(null, sunday)).toBe("tomorrow");
  expect(usualChoice("3h", sunday)).toBe("3h");
  expect(usualChoice("monday", sunday)).toBe("tomorrow");
  expect(usualChoice("monday", new Date(2026, 11, 28, 20))).toBe("monday");
  expect(usualChoice("next year", sunday)).toBe("tomorrow");
});

test("a moment of the user's own goes from the next minute to as far as the daemon keeps one", () => {
  const { min, max } = pickable(new Date(2026, 11, 27, 20, 10, 30));
  expect([min, max].map(fieldValue)).toEqual(["2026-12-27T20:11", "2027-01-27T20:10"]);
});
