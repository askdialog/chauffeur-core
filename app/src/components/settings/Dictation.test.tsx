import { expect, spyOn } from "bun:test";
import { act } from "react";
import { MISSING, READY } from "@/test/dictationDaemon";
import { type DomTest, domTest } from "@/test/dom";
import { settingsWindow } from "@/test/settingsWindow";

const file = import.meta.path;
const row = () => document.querySelector('[data-setting="dictation"]')?.textContent ?? "";
const buttons = () => [...document.querySelectorAll('[data-setting="dictation"] [data-control] button')].map((button) => button.textContent);
const press = (label: string) => act(async () => [...document.querySelectorAll<HTMLButtonElement>('[data-setting="dictation"] button')].find((button) => button.textContent === label)!.click());

/** Settings › This Mac on dictation, its status read as often as it changes. */
async function open(dom: DomTest, status: unknown) {
  const every = globalThis.setInterval;
  spyOn(globalThis, "setInterval").mockImplementation(((run: () => void) => every(run, 1)) as typeof setInterval);
  const { useApp } = await import("@/state/app");
  useApp.setState({ connection: { status: "open", daemonVersion: "test" } });
  const daemon = await settingsWindow(dom, { link: "dictation", answers: { "dictation.status": status } });
  return daemon.answers;
}

domTest("the settings download it, follow it, and give its room back", file, async (dom) => {
  const answers = await open(dom, MISSING);
  await dom.until(() => row().includes("671 MB to download."));
  expect(buttons()).toEqual(["Download"]);
  const downloading = { ...MISSING, state: "downloading", completed: 302_000_000 };
  answers["dictation.status"] = answers["dictation.download"] = downloading;
  const button = document.querySelector<HTMLButtonElement>('[data-testid="dictation"]')!;
  button.focus();
  await press("Download");
  await dom.until(() => row().includes("Downloading, 45%"));
  expect(buttons()).toEqual(["Cancel"]);
  expect(document.activeElement).toBe(button);
  answers["dictation.status"] = READY;
  await dom.until(() => row().includes("Removing it frees 671 MB."));
  expect(buttons()).toEqual(["Remove"]);
  answers["dictation.status"] = answers["dictation.remove"] = MISSING;
  await press("Remove");
  await dom.until(() => row().includes("671 MB to download."));
  expect(buttons()).toEqual(["Download"]);
  // Its licence asks for it.
  expect(row()).toContain("Parakeet, by NVIDIA (CC BY 4.0)");
});

domTest("a download that stopped says why, and can be taken up or given up", file, async (dom) => {
  await open(dom, { ...MISSING, completed: 302_000_000, error: "Not enough room: free 1.5 GB, then try again." });
  await dom.until(() => row().includes("Not enough room"));
  expect(buttons()).toEqual(["Remove", "Try again"]);
});

domTest("a computer that cannot run it is told so, and a status that cannot be read can be asked again", file, async (dom) => {
  const answers = await open(dom, new Error("unknown method"));
  await dom.until(() => row().includes("Could not check dictation: unknown method"));
  answers["dictation.status"] = { ...MISSING, state: "unsupported" };
  await press("Try again");
  await dom.until(() => row().includes("cannot run it."));
  expect(buttons()).toEqual([]);
});
