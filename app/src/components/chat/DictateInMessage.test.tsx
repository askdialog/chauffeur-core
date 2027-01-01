import { expect, spyOn } from "bun:test";
import { undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { act } from "react";
import { dictationDaemon, READY, speakFor } from "@/test/dictationDaemon";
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
  await dictationDaemon(READY);
  const { DraftComposer } = await import("./DraftComposer");
  const sent: string[] = [];
  await dom.render(<DraftComposer onSubmit={async ({ text }) => { sent.push(text); }} />);
  await speak(dom);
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
  await speak(dom);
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
