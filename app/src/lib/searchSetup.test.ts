import { expect, test } from "bun:test";
import type { SearchSetup, SearchStatus } from "@chauffeur/protocol";
import { keptSize, settledRow, setupRow } from "./searchSetup";

const status = (changes: Partial<SearchStatus>): SearchStatus => ({
  semantic: "ready", model: "embeddinggemma", embedded: 0, total: 0, messages: 60_000, messages_read: 60_000, download_size: 803_200_266, kept: 0, setup: null, ...changes,
});
const setup = (changes: Partial<SearchSetup>): SearchSetup => ({ step: "downloading", completed: 0, total: 803_200_266, error: null, ...changes });

test("what is missing is offered with an example, its real size and where it stays, without naming what runs it", () => {
  const offered = setupRow(status({ semantic: "no_ollama" }));
  expect(offered).toEqual({
    title: "Find it even when the words differ",
    detail: "“the page was slow” also finds “high latency on checkout”. 803 MB to download. Stays on this computer.",
    action: "Turn on",
  });
  expect(setupRow(status({ semantic: "no_model", download_size: 621_875_917 }))?.detail).toContain("622 MB to download");
  // A model of the user's own choice, whose size nobody measured.
  expect(setupRow(status({ semantic: "no_model", download_size: null }))?.detail).toBe("“the page was slow” also finds “high latency on checkout”. Stays on this computer.");
});

test("turning it on says its step and how far it is, in everyday words, and that it may be closed", () => {
  const during = (changes: Partial<SearchStatus>) => setupRow(status({ messages_read: 12_000, ...changes }))!;
  const downloading = during({ semantic: "no_model", setup: setup({ completed: 361_440_120 }) });
  expect(downloading).toEqual({ title: "Downloading, 45%", detail: "361 MB of 803 MB. You can close this: it goes on by itself.", percent: 45 });
  expect(during({ semantic: "no_model", setup: setup({ total: 0 }) }).title).toBe("Downloading…");
  expect(during({ semantic: "no_model", setup: setup({ step: "preparing" }) }).title).toBe("Getting it ready…");
  const reading = during({ setup: setup({ step: "reading" }) });
  expect(reading.title).toBe("Reading your history, 12,000 of 60,000 messages");
  expect(reading.percent).toBe(20);
  expect(during({ messages: 0, messages_read: 0, setup: setup({ step: "reading" }) }).title).toBe("Reading your history…");
  const waiting = during({ semantic: "on_battery", setup: setup({ step: "reading" }) });
  expect(waiting.title).toBe("Waiting for the charger");
  expect(waiting.detail).toContain("12,000 of 60,000 messages read: plug this computer in for the rest.");
  for (const row of [downloading, reading, waiting]) {
    expect(row.action).toBeUndefined();
    expect(`${row.title} ${row.detail}`).not.toMatch(/ollama|embedding|model/i);
  }
});

test("a failure says what to do, with a way to try again, whatever the step", () => {
  const error = "No internet connection. It goes on by itself once you are back online.";
  for (const step of ["downloading", "reading"] as const) {
    expect(setupRow(status({ semantic: "no_model", setup: setup({ step, error }) }))).toEqual({ title: "Search by meaning is on hold", detail: error, action: "Try again" });
  }
});

test("nothing is said once it is ready, for the few messages just written, or once the user turned it off", () => {
  expect(setupRow(status({}))).toBeNull();
  expect(setupRow(status({ messages_read: 59_990 }))).toBeNull();
  expect(setupRow(status({ semantic: "on_battery", messages_read: 59_990 }))).toBeNull();
  expect(setupRow(status({ semantic: "disabled", messages_read: 0 }))).toBeNull();
  // The model changed, or the index was built again: the history is read again.
  expect(setupRow(status({ messages_read: 10_000 }))?.title).toBe("Reading your history, 10,000 of 60,000 messages");
});

test("Settings says it is on, or off with what it still takes on the disk", () => {
  expect(settledRow(status({}))).toEqual({ title: "Find it even when the words differ", detail: "On, 60,000 messages read. Stays on this computer." });
  expect(settledRow(status({ messages: 0, messages_read: 0 })).detail).toBe("On. Stays on this computer.");
  const off = status({ semantic: "disabled", kept: 861_000_000, download_size: 0 });
  expect(settledRow(off)).toEqual({ title: "Find it even when the words differ", detail: "Off: only exact words are found. It still takes 861 MB on this computer.", action: "Turn on" });
  expect(keptSize(off)).toBe("861 MB");
  // Turned off halfway: the button downloads the rest.
  expect(settledRow(status({ semantic: "disabled", kept: 181_000_000, download_size: 621_875_917 })).detail)
    .toBe("Off: only exact words are found. It still takes 181 MB on this computer. Turning it on downloads 622 MB.");
  // Its room given back, it is offered as it was the first time.
  expect(settledRow(status({ semantic: "disabled" }))).toEqual(setupRow(status({ semantic: "no_ollama" }))!);
  expect(keptSize(status({ semantic: "disabled", kept: 40_000 }))).toBeNull();
});
