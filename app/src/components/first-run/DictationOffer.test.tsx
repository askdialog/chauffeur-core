import { expect } from "bun:test";
import type { WorkspaceInfo } from "@chauffeur/protocol";
import { act } from "react";
import { isMac } from "@/lib/keys";
import { dictationDaemon, MISSING, READY, speakFor } from "@/test/dictationDaemon";
import { domTest, press } from "@/test/dom";
import { firstRunDaemon } from "@/test/firstRunDaemon";
import { repo } from "@/test/repos";

const file = import.meta.path;
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const offer = () => byId("dictation-offer")?.textContent ?? "";
const go = () => byId("first-run-go") as HTMLButtonElement;
const message = () => byId("first-message") as HTMLTextAreaElement;
const choose = (label: string) => act(async () => [...document.querySelectorAll<HTMLButtonElement>("button")].find((one) => one.textContent === label || one.title === label)!.click());
const lastStep = () => firstRunDaemon({ state: { phase: "steps", step: "start", phone_paired: false } }, { repos: [repo("web", true)] });
const tips = () => firstRunDaemon({ state: { phase: "tips", step: "start", phone_paired: false } }, { workspaces: { w: { id: "w", slug: "w", title: null, state: "ready", worktrees: [], tickets: [] } as unknown as WorkspaceInfo } });
const lines = () => [...document.querySelectorAll("[data-tip]")].map((line) => line.getAttribute("data-tip"));

domTest("the last step offers to speak under the message, and holds nothing back", file, async ({ render, until }) => {
  const daemon = await dictationDaemon(MISSING, lastStep);
  const { StartStep } = await import("./StartStep");
  await render(<StartStep />);
  await until(() => offer() !== "");
  expect(offer()).toContain("Say it instead of typing");
  expect(offer()).toContain("671 MB to download.");
  // ↵ still starts.
  expect(document.activeElement).toBe(go());
  expect(byId("dictate")).toBeNull();
  await choose("Download");
  expect(daemon.asked).toEqual(["dictation.download"]);
  expect(offer()).toContain("Downloading, 0%");
  expect(go().disabled).toBe(false);
  expect(document.activeElement).toBe(go());
});

domTest("turned down, it is offered again neither there nor in Getting started", file, async ({ render, until }) => {
  let first!: Awaited<ReturnType<typeof firstRunDaemon>>;
  const daemon = await dictationDaemon(MISSING, async () => { first = await lastStep(); });
  const { StartStep } = await import("./StartStep");
  await render(<StartStep />);
  await until(() => offer() !== "");
  await choose("Do not offer it again");
  expect(byId("dictation-offer")).toBeNull();
  expect(document.activeElement).toBe(go());
  await render(<></>);
  await render(<StartStep />);
  await until(() => !!message());
  expect(byId("dictation-offer")).toBeNull();
  expect(daemon.asked).toEqual([]);

  const { loadFirstRun } = await import("@/state/firstRun");
  const { GettingStartedCard } = await import("./GettingStarted");
  await render(<></>);
  first.daemon.state = { ...first.daemon.state, phase: "tips" };
  await act(loadFirstRun);
  await render(<GettingStartedCard />);
  await until(() => lines().length > 0);
  expect(lines()).not.toContain("dictation");
  expect(localStorage.getItem("chauffeur.dictationDeclined")).toBe("1");
});

domTest("once ready, what one says takes the place of the example, and not of one's own words", file, async (dom) => {
  const daemon = await dictationDaemon(READY, lastStep);
  const { StartStep } = await import("./StartStep");
  await dom.render(<StartStep />);
  await dom.until(() => !!byId("dictate"));
  expect(byId("dictation-offer")).toBeNull();
  expect(message().value).toContain("How does web work?");
  daemon.understood = { settled: null, text: "" };
  const say = async () => {
    await dom.click('[data-testid="dictate"]');
    await dom.until(() => (byId("dictate-done") as HTMLButtonElement | null)?.disabled === false);
    expect(go().disabled).toBe(true);
    speakFor();
    await daemon.understands("where is");
    await dom.until(() => byId("dictate-so-far")?.textContent === "where is");
    const gone = message().classList.contains("text-transparent") && byId("dictate-so-far")!.classList.contains("absolute");
    await dom.click('[data-testid="dictate-done"]');
    await dom.until(() => !!byId("dictate"));
    return gone;
  };
  // The example goes as soon as words show, which are in its place, unlike one's own.
  daemon.written = "Where is the cart?";
  expect(await say()).toBe(true);
  expect(message().value).toBe("Where is the cart?");
  daemon.written = "And the search?";
  expect(await say()).toBe(false);
  expect(message().value).toBe("Where is the cart? And the search?");
});

domTest("what is said for one start goes in its message, though the user turned to the other meanwhile", file, async (dom) => {
  const daemon = await dictationDaemon(READY, lastStep);
  const written = Promise.withResolvers<string>();
  daemon.written = written.promise;
  const { StartStep } = await import("./StartStep");
  await dom.render(<StartStep />);
  await dom.until(() => !!byId("dictate"));
  const turnTo = (start: string) => dom.click(`[data-start="${start}"]`);
  const speak = async () => {
    await dom.click('[data-testid="dictate"]');
    await dom.until(() => (byId("dictate-done") as HTMLButtonElement | null)?.disabled === false);
    speakFor();
  };
  await speak();
  await dom.click('[data-testid="dictate-done"]');
  await turnTo("change");
  const example = message().value;
  // The other message does not wait for it.
  expect(go().disabled).toBe(false);
  await act(async () => written.resolve("Where is the cart?"));
  await turnTo("ask");
  await dom.until(() => message().value === "Where is the cart?");
  await turnTo("change");
  expect(message().value).toBe(example);

  // Turned to with an arrow while one speaks: the microphone closes, its words go where they were said,
  // and the next arrow is still for the starts.
  daemon.written = "Fix the cart.";
  await speak();
  await act(async () => document.querySelector<HTMLElement>('[data-start="change"]')!.focus());
  await press("ArrowLeft");
  expect(byId("dictating")).toBeNull();
  expect(document.activeElement!.getAttribute("data-start")).toBe("ask");
  expect(message().value).toBe("Where is the cart?");
  await turnTo("change");
  await dom.until(() => message().value === "Fix the cart.");

  // A message shown again has its caret at its start, as a browser leaves it: one goes on at its end.
  await turnTo("ask");
  message().setSelectionRange(0, 0);
  daemon.written = "And the search?";
  await speak();
  await dom.click('[data-testid="dictate-done"]');
  await dom.until(() => message().value === "Where is the cart? And the search?");
});

domTest("what was said for the first message is still there to write or forget once the daemon no longer answers", file, async (dom) => {
  const daemon = await dictationDaemon(READY, lastStep);
  const { StartStep } = await import("./StartStep");
  const { readDictation } = await import("@/state/dictation");
  await dom.render(<StartStep />);
  await dom.until(() => !!byId("dictate"));
  await dom.click('[data-testid="dictate"]');
  await dom.until(() => (byId("dictate-done") as HTMLButtonElement | null)?.disabled === false);
  speakFor();
  // One goes on speaking meanwhile.
  daemon.status = new Error("The daemon does not answer.");
  await act(readDictation);
  expect(byId("dictating")).not.toBeNull();
  expect(daemon.asked).toEqual(["start_recording"]);

  daemon.written = new Error("The daemon does not answer.");
  await dom.click('[data-testid="dictate-done"]');
  await dom.until(() => byId("dictate-bubble")?.textContent?.includes("What you said is not written yet") === true);
  daemon.written = "Where is the cart?";
  await choose("Try again");
  await dom.until(() => message().value === "Where is the cart?");
  // Nothing is left to say of it, and one cannot speak.
  expect(byId("dictate")).toBeNull();
});

domTest("⌘↵ held to end what one says starts nothing, and the download offered takes no keyboard later", file, async (dom) => {
  const daemon = await dictationDaemon(READY, lastStep);
  const { StartStep } = await import("./StartStep");
  await dom.render(<StartStep />);
  await dom.until(() => !!byId("dictate"));
  const started = () => daemon.call.mock.calls.some(([method]) => method === "workspace.create");
  await dom.click('[data-testid="dictate"]');
  await dom.until(() => (byId("dictate-done") as HTMLButtonElement | null)?.disabled === false);
  speakFor();
  const held = (repeat: boolean) => act(async () => void message().dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", metaKey: isMac, ctrlKey: !isMac, repeat, bubbles: true, cancelable: true })));
  await held(false);
  await dom.until(() => message().value === "Fix the login page." && !go().disabled);
  await held(true);
  expect(started()).toBe(false);

  // The daemon takes a moment to answer, and the user writes meanwhile: a space typed on the button would start.
  daemon.status = MISSING;
  const { readDictation } = await import("@/state/dictation");
  await act(readDictation);
  const answer = Promise.withResolvers<void>();
  daemon.answering = answer.promise;
  await choose("Download");
  await act(async () => message().focus());
  await act(async () => answer.resolve());
  await dom.until(() => offer().includes("Downloading"));
  expect(document.activeElement).toBe(message());
});

domTest("Getting started offers it to who did not take it, follows it, then lets it go", file, async ({ render, until }) => {
  const every = globalThis.setInterval;
  globalThis.setInterval = ((run: () => void) => every(run, 1)) as typeof setInterval;
  const daemon = await dictationDaemon(MISSING, tips);
  const { GettingStartedCard } = await import("./GettingStarted");
  await render(<GettingStartedCard />);
  await until(() => lines().includes("dictation"));
  const line = () => document.querySelector('[data-tip="dictation"]')!;
  expect(line().getAttribute("title")).toContain("671 MB to download.");
  await act(async () => line().querySelector("button")!.click());
  daemon.status = { ...MISSING, state: "downloading", completed: 302_000_000 };
  await until(() => line().textContent === "Dictate messages45%");
  daemon.status = READY;
  await until(() => !lines().includes("dictation"));
  expect(lines()).toEqual(["linear", "automation"]);
});

domTest("nothing is offered in a browser, which does not record", file, async ({ render, until }) => {
  const { daemon, asked } = await lastStep();
  const { StartStep } = await import("./StartStep");
  await render(<StartStep />);
  await until(() => !!message() && asked("dictation.status").length > 0);
  expect(daemon.state.step).toBe("start");
  expect(byId("dictation-offer")).toBeNull();
  expect(byId("dictate")).toBeNull();
});
