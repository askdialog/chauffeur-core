import { expect, spyOn } from "bun:test";
import type { DictationPreviewResult } from "@chauffeur/protocol";
import { undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { act } from "react";
import { dictationDaemon, putWindowAway, READY, speakFor } from "@/test/dictationDaemon";
import { type DomTest, domTest } from "@/test/dom";

const file = import.meta.path;
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const key = (target: Element, name: string, keys: KeyboardEventInit = {}) =>
  act(async () => void target.dispatchEvent(new window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...keys })));
const speak = async ({ click, until }: DomTest) => {
  await until(() => !!byId("dictate"));
  await click('[data-testid="dictate"]');
  await until(() => (byId("dictate-done") as HTMLButtonElement | null)?.disabled === false);
  speakFor();
};

/** A chat's composer, its agent at work. */
async function chat(dom: DomTest) {
  const { ComposerBox } = await import("./ChatPanel");
  const sent: string[] = [];
  let interrupted = 0;
  const show = (id: string) => dom.render(
    <ComposerBox key={id} draftKey={id} working placeholder="Message" commandsFor={{ workspaceId: "w", agent: "claude" }} connectorSetup={false} controls={null}
      onSend={async (text) => { sent.push(text); }} onInterrupt={() => { interrupted++; }} />,
  );
  await show("c1");
  const box = () => byId("composer")!;
  const view = () => EditorView.findFromDOM(box())!;
  return { show, box, view, sent, text: () => view().state.doc.toString(), interrupted: () => interrupted };
}

domTest("in a chat, ↵ ends what one says: the words come in the message, and only another ↵ sends them", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  const { box, sent, text } = await chat(dom);
  await speak(dom);
  const send = () => [...document.querySelectorAll("button")].find((button) => button.textContent?.includes("Steer"))!;
  await key(box(), "Enter");
  await dom.until(() => text() === "Fix the login page.");
  expect(daemon.asked.at(-1)).toBe("dictation.transcribe c291bmQ=");
  expect(sent).toEqual([]);
  await dom.until(() => !send().disabled);
  await key(box(), "Enter");
  expect(sent).toEqual(["Fix the login page."]);
});

domTest("nothing is sent while words are on their way", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  const written = Promise.withResolvers<string>();
  daemon.written = written.promise;
  const { box, view, sent, text } = await chat(dom);
  await act(async () => { view().dispatch(view().state.replaceSelection("On the site:"), { userEvent: "input.type" }); });
  await speak(dom);
  await dom.click('[data-testid="dictate-done"]');
  await key(box(), "Enter");
  expect(sent).toEqual([]);
  await act(async () => written.resolve("fix the login page."));
  await dom.until(() => text() === "On the site: fix the login page.");
});

domTest("Esc gives up what one says, and leaves the agent at its work", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  const { box, interrupted } = await chat(dom);
  await speak(dom);
  await key(box(), "Escape");
  expect(daemon.asked).toEqual(["start_recording", "cancel_recording"]);
  expect(interrupted()).toBe(0);
  await key(box(), "Escape");
  expect(interrupted()).toBe(1);
});

domTest("in a chat, the words come before what is typed meanwhile, and ⌘Z takes them back", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  const written = Promise.withResolvers<string>();
  daemon.written = written.promise;
  const { view, text } = await chat(dom);
  await act(async () => { view().dispatch(view().state.replaceSelection("Hello."), { userEvent: "input.type" }); });
  await speak(dom);
  await dom.click('[data-testid="dictate-done"]');
  await act(async () => { view().dispatch(view().state.replaceSelection(" Thanks"), { userEvent: "input.type" }); });
  await act(async () => written.resolve("Fix the login page."));
  await dom.until(() => text() === "Hello. Fix the login page. Thanks");
  // The caret stays at the end of what is being typed.
  expect(view().state.selection.main.head).toBe(text().length);
  await act(async () => void undo(view()));
  expect(text()).toBe("Hello. Thanks");
});

domTest("words said over a selection take its place", file, async (dom) => {
  await dictationDaemon(READY);
  const { view, text } = await chat(dom);
  await act(async () => { view().dispatch({ changes: { from: 0, insert: "Do this now" }, selection: { anchor: 3, head: 7 }, userEvent: "input.type" }); });
  await speak(dom);
  await dom.click('[data-testid="dictate-done"]');
  await dom.until(() => text() === "Do Fix the login page. now");
  // The caret comes after them: typed on, they stay.
  await act(async () => { view().dispatch(view().state.replaceSelection(" and test it"), { userEvent: "input.type" }); });
  expect(text()).toBe("Do Fix the login page. and test it now");
});

domTest("⌘Z takes back what was said alone, not what was typed right after", file, async (dom) => {
  await dictationDaemon(READY);
  const { view, text } = await chat(dom);
  const type = (words: string) => act(async () => { view().dispatch(view().state.replaceSelection(words), { userEvent: "input.type" }); });
  await type("Hello.");
  await speak(dom);
  await dom.click('[data-testid="dictate-done"]');
  await dom.until(() => text() === "Hello. Fix the login page.");
  await type(" Thanks");
  const back = () => act(async () => void undo(view()));
  await back();
  expect(text()).toBe("Hello. Fix the login page.");
  await back();
  expect(text()).toBe("Hello.");
});

domTest("given up, a dictation costs nothing more at each key", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  const written = Promise.withResolvers<string>();
  daemon.written = written.promise;
  const { view } = await chat(dom);
  const { EditorState } = await import("@codemirror/state");
  /** Types a letter: how many times the text was read again to find where the words go. */
  const type = async () => {
    const read = spyOn(EditorState.prototype, "sliceDoc");
    await act(async () => { view().dispatch(view().state.replaceSelection("a"), { userEvent: "input.type" }); });
    const times = read.mock.calls.length;
    read.mockRestore();
    return times;
  };
  expect(await type()).toBe(0);
  await speak(dom);
  await dom.click('[data-testid="dictate-done"]');
  expect(await type()).toBeGreaterThan(0);
  await key(byId("composer")!, "Escape");
  expect(await type()).toBe(0);
});

/** The message as one sees it, with what is understood so far of what one says and without its example. */
const seen = () => [...byId("composer")!.querySelector(".cm-line")!.childNodes].filter((one) => !(one as Element).matches?.(".cm-placeholder")).map((one) => one.textContent).join("");
const soFar = () => document.querySelector(".cm-composer-so-far")?.textContent ?? null;
/** What it will go over. */
const dimmed = () => document.querySelector(".cm-composer-replaced")?.textContent ?? null;

/** A chat on a computer that shows what it understands as one speaks, with a message begun. */
async function live(dom: DomTest, message = "", caret = message.length) {
  const daemon = await dictationDaemon(READY);
  daemon.understood = { settled: null, text: "" };
  const { view, ...rest } = await chat(dom);
  const type = (words: string) => act(async () => { view().dispatch(view().state.replaceSelection(words), { userEvent: "input.type" }); });
  const select = (anchor: number, head = anchor) => act(async () => { view().dispatch({ selection: { anchor, head } }); });
  if (message) await type(message);
  await select(caret);
  return { daemon, view, type, select, ...rest };
}

domTest("in a chat, what one says shows where the caret is as it is understood, and is no part of the message", file, async (dom) => {
  const { daemon, view, type, select, text } = await live(dom, "Hello. Thanks", 6);
  const { drafts } = await import("@/lib/drafts");
  await speak(dom);
  await daemon.understands("fix the log in");
  await dom.until(() => seen() === "Hello. fix the log in Thanks");
  // A second later it is understood better.
  await daemon.understands("fix the login page");
  await dom.until(() => seen() === "Hello. fix the login page Thanks");
  expect(text()).toBe("Hello. Thanks");
  expect(drafts.text("c1")).toBe("Hello. Thanks");
  const words = document.querySelector(".cm-composer-so-far")!;
  expect(words.closest("[aria-hidden=true]")).not.toBeNull();
  // A grey that reads well on every surface (palette.test.ts).
  document.documentElement.style.setProperty("--color-muted", "#a0a0a8");
  expect(window.getComputedStyle(words).color).toBe("#a0a0a8");
  expect(window.getComputedStyle(words).userSelect).toBe("none");

  // It goes where the caret goes, after what is typed there.
  await select(13);
  expect(seen()).toBe("Hello. Thanks fix the login page");
  await type(" again");
  expect(seen()).toBe("Hello. Thanks again fix the login page");
  await act(async () => void undo(view()));
  expect(seen()).toBe("Hello. Thanks fix the login page");
  await key(byId("composer")!, "Enter");
  await dom.until(() => text() === "Hello. Thanks Fix the login page.");
  expect(soFar()).toBeNull();
});

domTest("what is settled is kept, and only what was said since is asked about, until one is done", file, async (dom) => {
  const { daemon } = await live(dom);
  await speak(dom);
  await daemon.understands("then run", { samples: 24_000, text: "Fix the login page," });
  await dom.until(() => seen() === "Fix the login page, then run");
  await daemon.understands("then run the tests.");
  await dom.until(() => seen() === "Fix the login page, then run the tests.");
  expect(daemon.previews).toEqual(["", "from 0", "from 24000"]);
  await dom.click('[data-testid="dictate-done"]');
  await daemon.understands("and again");
  expect(daemon.previews).toHaveLength(3);
  // What is written comes from the whole sound.
  expect(daemon.asked).toEqual(["start_recording", "stop_recording", "dictation.transcribe c291bmQ="]);
});

domTest("what is understood takes the place of the message's example", file, async (dom) => {
  const { daemon } = await live(dom);
  const example = () => window.getComputedStyle(document.querySelector(".cm-placeholder")!).display;
  await speak(dom);
  expect(example()).not.toBe("none");
  await daemon.understands("fix the login page");
  await dom.until(() => soFar() !== null);
  expect(example()).toBe("none");
  await key(byId("composer")!, "Escape");
  expect(soFar()).toBeNull();
  expect(example()).not.toBe("none");
});

domTest("the caret is where what one types goes: before what is understood as one speaks, after it once one is done", file, async (dom) => {
  const { daemon } = await live(dom, "Hello.");
  daemon.written = Promise.withResolvers<string>().promise;
  await speak(dom);
  await daemon.understands("fix the login page");
  await dom.until(() => soFar() !== null);
  const beforeCaret = () => {
    const { focusNode, focusOffset } = document.getSelection()!;
    const range = document.createRange();
    range.setStart(byId("composer")!, 0);
    range.setEnd(focusNode!, focusOffset);
    return range.toString();
  };
  expect(beforeCaret()).toBe("Hello.");
  await dom.click('[data-testid="dictate-done"]');
  expect(beforeCaret()).toBe("Hello. fix the login page");
});

domTest("done, what was understood stays where it is until it is written, in one go", file, async (dom) => {
  const { daemon, view, type, select, text } = await live(dom, "Hello. Thanks", 6);
  const written = Promise.withResolvers<string>();
  daemon.written = written.promise;
  await speak(dom);
  await daemon.understands("fix the login page");
  await dom.until(() => soFar() !== null);
  /** The message after each of its changes. */
  const shown = [seen()];
  const { dispatch } = view();
  spyOn(view(), "dispatch").mockImplementation((...given: unknown[]) => {
    dispatch(...(given as never[]));
    if (shown.at(-1) !== seen()) shown.push(seen());
  });
  await dom.click('[data-testid="dictate-done"]');
  await type(" again");
  await select(0);
  await type("Oh. ");
  await act(async () => written.resolve("Fix the login page."));
  await dom.until(() => text() === "Oh. Hello. Fix the login page. again Thanks");
  expect(shown).toEqual([
    "Hello. fix the login page Thanks",
    "Hello. fix the login page again Thanks",
    "Oh. Hello. fix the login page again Thanks",
    "Oh. Hello. Fix the login page. again Thanks",
  ]);
});

domTest("said over a selection, what is understood comes after it, which is dimmed until it goes", file, async (dom) => {
  const { daemon, select, text } = await live(dom, "Do this now");
  await select(3, 7);
  const written = Promise.withResolvers<string>();
  daemon.written = written.promise;
  await speak(dom);
  expect(dimmed()).toBeNull();
  await daemon.understands("fix the login page");
  await dom.until(() => seen() === "Do this fix the login page now");
  expect(dimmed()).toBe("this");
  await dom.click('[data-testid="dictate-done"]');
  // Whatever is selected since.
  await select(0);
  expect([seen(), dimmed()]).toEqual(["Do this fix the login page now", "this"]);
  await act(async () => written.resolve("Fix the login page."));
  await dom.until(() => text() === "Do Fix the login page. now");
  expect([seen(), dimmed()]).toEqual(["Do Fix the login page. now", null]);
});

domTest("given up, what was understood goes at once, and nothing understood later comes back", file, async (dom) => {
  const { daemon, text } = await live(dom, "Hello.");
  await speak(dom);
  await daemon.understands("fix the login page");
  await dom.until(() => soFar() !== null);
  const late = Promise.withResolvers<DictationPreviewResult>();
  daemon.understood = late.promise;
  speakFor(1000);
  await daemon.hears({ level: 0.5 });
  await key(byId("composer")!, "Escape");
  expect(seen()).toBe("Hello.");
  await act(async () => late.resolve({ settled: null, text: "fix the login page again" }));
  expect(seen()).toBe("Hello.");

  // While it is being written too.
  daemon.understood = { settled: null, text: "" };
  daemon.written = Promise.withResolvers<string>().promise;
  await speak(dom);
  await daemon.understands("fix the login page");
  await dom.until(() => soFar() !== null);
  await dom.click('[data-testid="dictate-done"]');
  expect(seen()).toBe("Hello. fix the login page");
  await dom.click('[data-testid="dictate-cancel"]');
  expect(seen()).toBe("Hello.");
  expect(text()).toBe("Hello.");
});

domTest("what was understood gives way to what is written once the window is put away too", file, async (dom) => {
  const { daemon, text } = await live(dom, "Hello.");
  const written = Promise.withResolvers<string>();
  daemon.written = written.promise;
  await speak(dom);
  await daemon.understands("fix the login page");
  await dom.until(() => soFar() !== null);
  await putWindowAway();
  expect(seen()).toBe("Hello. fix the login page");
  await act(async () => written.resolve("Fix the login page."));
  await dom.until(() => text() === "Hello. Fix the login page.");
  expect(seen()).toBe(text());
});

domTest("what could not be written stays in sight until it is, or is forgotten", file, async (dom) => {
  const { daemon, text } = await live(dom);
  const choose = async (label: string) => {
    const button = () => [...document.querySelectorAll("button")].find((one) => one.textContent === label);
    await dom.until(() => !!button());
    await act(async () => button()!.click());
  };
  daemon.written = new Error("The daemon does not answer.");
  await speak(dom);
  await daemon.understands("fix the login page");
  await dom.until(() => soFar() !== null);
  await dom.click('[data-testid="dictate-done"]');
  daemon.written = "Fix the login page.";
  await dom.until(() => !!byId("dictate-bubble"));
  expect(soFar()).toBe("fix the login page");
  await choose("Try again");
  await dom.until(() => text() === "Fix the login page.");
  expect(soFar()).toBeNull();

  daemon.written = new Error("The daemon does not answer.");
  await speak(dom);
  await daemon.understands("then run the tests");
  await dom.until(() => soFar() !== null);
  await dom.click('[data-testid="dictate-done"]');
  await choose("Forget it");
  expect(seen()).toBe("Fix the login page.");
});

domTest("the end of what is understood stays in sight in a long message, but to who reads elsewhere in it", file, async (dom) => {
  const { daemon, view } = await live(dom);
  // Each word is a line, in a message that shows three of them and scrolls by whole pixels, as WebKit does.
  const { getBoundingClientRect } = window.HTMLElement.prototype;
  const scroller = view().scrollDOM;
  let scrolled = 0;
  Object.defineProperty(scroller, "scrollTop", { get: () => scrolled, set: (to: number) => { scrolled = Math.trunc(to); } });
  const end = () => soFar()!.split(" ").length * 18.85 - scrolled;
  window.HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    if (this === scroller) return { bottom: 60 } as DOMRect;
    return this.matches(".cm-composer-so-far") ? { bottom: end() } as DOMRect : getBoundingClientRect.call(this);
  };
  await speak(dom);
  const understands = async (words: string) => { await daemon.understands(words); await dom.until(() => soFar() === words); };
  for (const words of ["fix the", "fix the login", "fix the login page", "fix the login page then", "fix the login page then run", "fix the login page then run the tests"]) {
    await understands(words);
    expect(end()).toBeLessThanOrEqual(60);
  }
  scroller.scrollTop = 10;
  await understands("fix the login page then run the tests again");
  expect(scrolled).toBe(10);
});

domTest("in a chat, the microphone's bar has the microphone's room alone until what one says is written: wrapped, it would move the words", file, async (dom) => {
  const { daemon } = await live(dom);
  /** The room it takes in its row. */
  const room = (id: string) => byId(id)!.parentElement!.parentElement!.className.split(" ").find((one) => one.endsWith("w-6")) ?? null;
  await dom.until(() => !!byId("dictate"));
  expect(room("dictate")).toBeNull();
  await speak(dom);
  expect(room("dictating")).toBe("@min-[420px]:w-6");
  daemon.written = Promise.withResolvers<string>().promise;
  await dom.click('[data-testid="dictate-done"]');
  expect(room("dictate-writing")).toBe("@min-[420px]:w-6");
  await key(byId("composer")!, "Escape");
  expect(room("dictate")).toBeNull();
});

domTest("what one sees as one speaks ends without a word, here or in the console, and what one says is written all the same", file, async (dom) => {
  const { daemon, text } = await live(dom);
  const told = (["log", "info", "warn", "error", "debug"] as const).map((level) => spyOn(console, level));
  await speak(dom);
  await daemon.understands("fix the log in");
  await dom.until(() => soFar() !== null);
  daemon.understood = new Error("could not read: fix the login page");
  for (let second = 0; second < 3; second++) {
    speakFor(1000);
    await daemon.hears({ level: 0.5 });
  }
  expect(daemon.previews).toEqual(["", "from 0", "from 0"]);
  expect(seen()).toBe("fix the log in");
  expect(byId("dictate-bubble")).toBeNull();
  await dom.click('[data-testid="dictate-done"]');
  await dom.until(() => text() === "Fix the login page.");
  expect(soFar()).toBeNull();
  expect(told.flatMap((one) => one.mock.calls)).toEqual([]);
});

domTest("the user looks at another chat while speaking: the words wait in the message they were said for", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  const { show, view, text } = await chat(dom);
  const { drafts } = await import("@/lib/drafts");
  await act(async () => { view().dispatch(view().state.replaceSelection("Hello."), { userEvent: "input.type" }); });
  await speak(dom);
  await show("c2");
  await dom.until(() => drafts.text("c1") === "Hello. Fix the login page.");
  expect(daemon.asked.slice(0, 2)).toEqual(["start_recording", "stop_recording"]);
  expect(text()).toBe("");
  await show("c1");
  expect(text()).toBe("Hello. Fix the login page.");
});

domTest("another chat is looked at in the middle of a sentence: the words wait in the middle of it, or at the end of what it became", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  const { show, view } = await chat(dom);
  const { drafts } = await import("@/lib/drafts");
  const sentence = (at: number) => act(async () => { view().dispatch({ changes: { from: 0, to: view().state.doc.length, insert: "First, then the tests." }, selection: { anchor: at }, userEvent: "input.type" }); });
  await sentence(6);
  await speak(dom);
  await show("c2");
  await dom.until(() => drafts.text("c1") === "First, Fix the login page. then the tests.");

  // Done, then left: the same.
  await show("c1");
  await sentence(6);
  const written = Promise.withResolvers<string>();
  daemon.written = written.promise;
  await speak(dom);
  await dom.click('[data-testid="dictate-done"]');
  await show("c2");
  await act(async () => drafts.setText("c1", "Something else."));
  await act(async () => written.resolve("Fix it."));
  await dom.until(() => drafts.text("c1") === "Something else. Fix it.");
});

domTest("in the composer of a chat to come, ↵ ends what one says before it sends", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  daemon.understood = { settled: null, text: "" };
  const { DraftComposer } = await import("./DraftComposer");
  const sent: string[] = [];
  await dom.render(<DraftComposer onSubmit={async ({ text }) => { sent.push(text); }} />);
  await speak(dom);
  await daemon.understands("fix the login page");
  await dom.until(() => byId("dictate-so-far")?.textContent === "fix the login page");
  const area = document.querySelector("textarea")!;
  await key(area, "Enter");
  await dom.until(() => area.value === "Fix the login page.");
  expect(sent).toEqual([]);
  await dom.until(() => !(byId("draft-send") as HTMLButtonElement).disabled);
  // Still held, it is no second ↵.
  await key(area, "Enter", { repeat: true });
  expect(sent).toEqual([]);
  await key(area, "Enter");
  expect(sent).toEqual(["Fix the login page."]);
});

domTest("in New workspace, ⌘↵ ends what one says, and creates nothing without it", file, async (dom) => {
  const { repo } = await import("@/test/repos");
  const daemon = await dictationDaemon(READY, async () => {
    const { client } = await import("@/state/app");
    spyOn(client, "call").mockImplementation((async (method: string) => (method === "settings.get" ? { linear: {}, workspaces: {} } : { commands: [] })) as never);
  });
  const { openCreate, useApp } = await import("@/state/app");
  const { CreateWorkspaceDialog } = await import("../CreateWorkspaceDialog");
  useApp.setState({ workspaces: {}, chats: {}, repos: [repo("shop", true)], models: [], loadout: [] });
  openCreate();
  await dom.render(<CreateWorkspaceDialog />);
  daemon.understood = { settled: null, text: "" };
  await speak(dom);
  await daemon.understands("fix the login page");
  await dom.until(() => byId("dictate-so-far")?.textContent === "fix the login page");
  const create = () => byId("create-workspace") as HTMLButtonElement;
  expect(create().disabled).toBe(true);
  const area = byId("first-prompt") as HTMLTextAreaElement;
  await key(area, "Enter", { metaKey: true });
  await dom.until(() => area.value === "Fix the login page.");
  expect(daemon.call.mock.calls.map(([method]) => method)).not.toContain("workspace.create");
  // The dialog is still there, its message to be read first: ⌘↵ still held is no second one.
  await dom.until(() => !create().disabled);
  await key(area, "Enter", { metaKey: true, repeat: true });
  expect(daemon.call.mock.calls.map(([method]) => method)).not.toContain("workspace.create");

  // Closed while it is written down, it takes the words along: the next one starts afresh.
  const written = Promise.withResolvers<string>();
  daemon.written = written.promise;
  await speak(dom);
  await dom.click('[data-testid="dictate-done"]');
  expect(create().disabled).toBe(true);
  await act(async () => openCreate(false));
  await act(async () => openCreate());
  await dom.until(() => !!byId("dictate"));
  expect(create().disabled).toBe(false);
  await act(async () => written.resolve("Too late."));
  expect((byId("first-prompt") as HTMLTextAreaElement).value).toBe("");
});
