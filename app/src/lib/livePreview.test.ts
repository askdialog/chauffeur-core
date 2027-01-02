import { afterEach, expect, setSystemTime, test } from "bun:test";
import type { DictationPreviewResult } from "@chauffeur/protocol";
import { livePreview } from "./livePreview";

const START = 1_000_000;
afterEach(() => void setSystemTime());

/** A dictation whose microphone hears from `START` on, and whose sound reads as where it starts. */
function dictation() {
  setSystemTime(START);
  const asked: string[] = [];
  const shown: string[] = [];
  let answer = (_: DictationPreviewResult) => {};
  let fail = () => {};
  const hears = livePreview({
    read: async (from) => `from ${from}`,
    ask: ({ audio }) => {
      asked.push(audio);
      return new Promise((resolve, reject) => { answer = resolve; fail = () => reject(new Error("no preview")); });
    },
    show: (words) => shown.push(words),
  });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  return {
    asked, shown,
    /** The microphone hears, this long after it began to. */
    at: async (ms: number) => { setSystemTime(START + ms); hears(START); await settle(); },
    answers: async (text: string, settled: DictationPreviewResult["settled"] = null) => { answer({ text, settled }); await settle(); },
    fails: async () => { fail(); await settle(); },
  };
}

test("the model is got ready as the microphone is pressed, then asked about once a second, never twice at a time", async () => {
  const { asked, shown, at, answers } = dictation();
  expect(asked).toEqual([""]);
  await at(1000);
  expect(asked).toEqual([""]);
  await answers("");
  // What got it ready is not shown.
  expect(shown).toEqual([]);
  await at(1080);
  expect(asked).toEqual(["", "from 0"]);
  // The answer takes longer than the next question's turn: it waits.
  await at(2160);
  expect(asked).toHaveLength(2);
  await answers("Open a poule");
  expect(shown).toEqual(["Open a poule"]);
  await at(2240);
  expect(asked).toHaveLength(3);
  await answers("Open a pull request.");
  expect(shown.at(-1)).toBe("Open a pull request.");
  await at(3160);
  expect(asked).toHaveLength(3);
  await at(3240);
  expect(asked).toHaveLength(4);
});

test("a microphone that took long to open is asked about once there is something to hear", async () => {
  setSystemTime(START - 20_000);
  const asked: string[] = [];
  const hears = livePreview({ read: async () => "sound", ask: async ({ audio }) => { asked.push(audio); return { settled: null, text: "" }; }, show: () => {} });
  await new Promise((resolve) => setImmediate(resolve));
  for (const ms of [80, 900, 1000]) {
    setSystemTime(START + ms);
    hears(START);
    await new Promise((resolve) => setImmediate(resolve));
    expect(asked).toHaveLength(ms < 1000 ? 1 : 2);
  }
});

test("what is settled stays, and its sound is not sent again", async () => {
  const { asked, shown, at, answers } = dictation();
  await answers("");
  await at(1000);
  await answers("Then run", { samples: 24_000, text: "Open a pull request." });
  await at(2000);
  await answers("", { samples: 16_000, text: "Then run the tests." });
  await at(3000);
  await answers("And tell");
  expect(asked).toEqual(["", "from 0", "from 24000", "from 40000"]);
  expect(shown).toEqual(["Open a pull request. Then run", "Open a pull request. Then run the tests.", "Open a pull request. Then run the tests. And tell"]);
});

test("the first answer that fails ends it, whatever it was asked", async () => {
  const first = dictation();
  await first.fails();
  await first.at(1000);
  await first.at(9000);
  expect(first.asked).toEqual([""]);

  const later = dictation();
  await later.answers("");
  await later.at(1000);
  await later.answers("Open a");
  await later.at(2000);
  await later.fails();
  await later.at(3000);
  expect(later.asked).toHaveLength(3);
  // What was seen of it stays.
  expect(later.shown).toEqual(["Open a"]);
});

test("an answer more than five seconds late ends it, and is not shown, whether or not the microphone told of a level meanwhile", async () => {
  for (const heard of [[11_000, 11_081], []]) {
    const { asked, shown, at, answers } = dictation();
    await answers("");
    await at(1000);
    setSystemTime(START + 6000);
    await answers("Just in time");
    await at(6080);
    expect(asked).toHaveLength(3);
    for (const ms of heard) await at(ms);
    setSystemTime(START + 11_090);
    await answers("Too late");
    await at(13_000);
    expect(asked).toHaveLength(3);
    expect(shown).toEqual(["Just in time"]);
  }

  // So does a model that took as long to get ready.
  const { asked, at, answers } = dictation();
  setSystemTime(START + 5010);
  await answers("");
  await at(6100);
  expect(asked).toEqual([""]);
});
