import { expect, test } from "bun:test";
import type { DictationStatus } from "@chauffeur/protocol";
import { dictationRow, noticeText, settledDictation, spokenFor } from "./dictation";
import { isMac } from "./keys";

const THIS = isMac ? "this Mac" : "this computer";

const status = (changes: Partial<DictationStatus>): DictationStatus => ({ state: "missing", completed: 0, total: 671_000_000, error: null, ...changes });

test("what is missing is offered with what it brings, where the voice stays and its real size", () => {
  expect(dictationRow(status({}))).toEqual({
    title: "Say it instead of typing",
    detail: `Your voice becomes text on ${THIS}, and never leaves it. 25 European languages, 671 MB to download.`,
    action: "Download",
  });
  expect(dictationRow(status({ total: 0 }))?.detail).toBe(`Your voice becomes text on ${THIS}, and never leaves it. 25 European languages.`);
});

test("the download says how far it is and that it goes on by itself, without naming what it downloads", () => {
  const downloading = dictationRow(status({ state: "downloading", completed: 301_950_000 }))!;
  expect(downloading).toEqual({ title: "Downloading, 45%", detail: "302 MB of 671 MB. It goes on by itself.", percent: 45 });
  expect(dictationRow(status({ state: "downloading", total: 0 }))).toEqual({ title: "Downloading…", detail: "It goes on by itself." });
  expect(dictationRow(status({ state: "preparing" }))).toEqual({ title: "Getting it ready…", detail: "It goes on by itself." });
  for (const row of [downloading, dictationRow(status({}))!]) expect(`${row.title} ${row.detail}`).not.toMatch(/parakeet|onnx|model/i);
});

test("a download that stopped says why, with a way to try again", () => {
  const error = "Not enough room on this computer: free 1.5 GB, then try again.";
  expect(dictationRow(status({ completed: 100, error }))).toEqual({ title: "The download stopped", detail: error, action: "Try again" });
});

test("ready or impossible here, there is nothing to offer, and the settings say so", () => {
  expect(dictationRow(status({ state: "ready" }))).toBeNull();
  expect(dictationRow(status({ state: "unsupported" }))).toBeNull();
  expect(settledDictation(status({ state: "ready" })).detail).toBe("Ready: the microphone is beside what you write. Removing it frees 671 MB.");
  expect(settledDictation(status({ state: "unsupported" })).detail).toBe(`${THIS.replace("this", "This")} cannot run it.`);
});

test("a microphone that did not hear says what to do about it, in the words of the system", () => {
  expect(noticeText({ why: "denied" }, true)).toEqual({
    title: "Chauffeur cannot hear you",
    detail: "Allow it in System Settings › Privacy & Security › Microphone, then press the microphone again.",
    action: "Open System Settings",
  });
  expect(noticeText({ why: "denied" }, false).action).toBeUndefined();
  expect(noticeText({ why: "no_microphone" }, true).detail).toBe("Connect one, or choose it in System Settings › Sound › Input.");
  expect(noticeText({ why: "silence" }, false).detail).toBe("Speak closer to the microphone, or choose another one in your system's sound settings.");
  expect(noticeText({ why: "failed", detail: "busy" }, true)).toMatchObject({ title: "The microphone did not open", answer: "busy" });
  const goOn = "Press the microphone to go on.";
  expect(noticeText({ why: "too_long" }, true)).toEqual({ title: "Stopped after 5 minutes", detail: `What you said is written. ${goOn}` });
  expect(noticeText({ why: "hidden" }, true)).toEqual({ title: "Stopped while Chauffeur was out of sight", detail: `What you said until then is written. ${goOn}` });
  expect(noticeText({ why: "hidden" }, false).title).toBe("Stopped when you left Chauffeur");
  expect(noticeText({ why: "microphone_gone" }, true).title).toBe("The microphone was disconnected");
  expect(noticeText({ why: "unwritten", detail: "Out of memory." }, true)).toEqual({ title: "What you said is not written yet", detail: "Out of memory.", action: "Try again" });
});

test("how long one speaks is counted in minutes and seconds", () => {
  expect([0, 999, 7_400, 125_000].map(spokenFor)).toEqual(["0:00", "0:00", "0:07", "2:05"]);
});
