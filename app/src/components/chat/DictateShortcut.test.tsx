import { expect } from "bun:test";
import { act, type ReactNode, useRef, useState } from "react";
import { isMac } from "@/lib/keys";
import type { Refusal } from "@/lib/native";
import { dictationDaemon, MISSING, READY, speakFor } from "@/test/dictationDaemon";
import { type DomTest, domTest, press } from "@/test/dom";

const file = import.meta.path;
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const message = (id = "f") => document.querySelector<HTMLTextAreaElement>(`#${id} textarea`)!;
const hearing = (id = "f") => document.querySelector(`#${id} [data-testid="dictating"]`) !== null;

/** What the keyboard tells of ⌘ (Ctrl elsewhere) and D: whether the app kept it for itself. */
async function key(type: "keydown" | "keyup", name: "D" | "⌘", more: KeyboardEventInit = {}) {
  const event = new window.KeyboardEvent(type, {
    ...(name === "D" ? { key: "d", code: "KeyD" } : isMac ? { key: "Meta", code: "MetaLeft" } : { key: "Control", code: "ControlLeft" }),
    // A modifier let go is no longer held.
    ...(name === "D" || type === "keydown" ? { metaKey: isMac, ctrlKey: !isMac } : {}),
    bubbles: true, cancelable: true, ...more,
  });
  await act(async () => void (document.activeElement ?? document.body).dispatchEvent(event));
  return event.defaultPrevented;
}
const down = (more?: KeyboardEventInit) => key("keydown", "D", more);
const up = () => key("keyup", "D");
/** Another window takes the keyboard. */
const leave = () => act(async () => void window.dispatchEvent(new window.Event("blur")));

/** Messages with their microphones, and what is beside or over them. */
async function messages(dom: DomTest, { ids = ["f"], beside }: { ids?: string[]; beside?: ReactNode } = {}) {
  const { DictateButton } = await import("./DictateButton");
  const { SpokenField } = await import("./SpokenField");
  const { placeIn } = await import("@/lib/caret");
  function Message({ id }: { id: string }) {
    const ref = useRef<HTMLTextAreaElement>(null);
    const [value, setValue] = useState("");
    return (
      <div id={id}>
        <SpokenField field={id} ref={ref} value={value} onChange={(event) => setValue(event.target.value)} />
        <DictateButton field={{ id, focus: () => ref.current?.focus(), place: () => placeIn(ref.current!) }} />
      </div>
    );
  }
  await dom.render(<>{ids.map((id) => <Message key={id} id={id} />)}{beside}</>);
  await dom.until(() => !!byId("dictate"));
  return Message;
}
/** The microphone hears. */
const open = (dom: DomTest) => dom.until(() => (byId("dictate-done") as HTMLButtonElement | null)?.disabled === false);

domTest("pressed, it opens the microphone, and pressed again it writes what was said", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  await messages(dom);
  expect(await down()).toBe(true);
  await open(dom);
  speakFor(80);
  await up();
  // Let go at once, it was only pressed: the microphone stays open.
  speakFor(3000);
  expect(hearing()).toBe(true);
  expect(await down()).toBe(true);
  expect(hearing()).toBe(false);
  await dom.until(() => message().value === "Fix the login page.");
  speakFor(3000);
  await up();
  expect(daemon.asked).toEqual(["start_recording", "stop_recording", "dictation.transcribe c291bmQ="]);
});

domTest("held, it hears as long as it is, and writes once it is let go", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  await messages(dom);
  await down();
  await open(dom);
  for (let repeats = 0; repeats < 4; repeats++) {
    speakFor(700);
    // Kept from the system all the same, which would ring at each.
    expect(await down({ repeat: true })).toBe(true);
  }
  expect(daemon.asked).toEqual(["start_recording"]);
  await up();
  await dom.until(() => message().value === "Fix the login page.");
  expect(daemon.asked).toEqual(["start_recording", "stop_recording", "dictation.transcribe c291bmQ="]);
  // Held again, one goes on.
  daemon.written = "Then test it.";
  await dom.until(() => !!byId("dictate"));
  await down();
  await open(dom);
  speakFor(3000);
  await up();
  await dom.until(() => message().value === "Fix the login page. Then test it.");
});

domTest("⌘ let go before D ends it too: macOS says nothing of D meanwhile", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  await messages(dom);
  await key("keydown", "⌘");
  await down();
  await open(dom);
  speakFor(3000);
  await key("keyup", "⌘");
  expect(hearing()).toBe(false);
  await up();
  await dom.until(() => message().value === "Fix the login page.");
  expect(daemon.asked).toEqual(["start_recording", "stop_recording", "dictation.transcribe c291bmQ="]);
});

domTest("D let go a moment after ⌘ is not typed meanwhile, and is a letter again once pressed anew", file, async (dom) => {
  await dictationDaemon(READY);
  await messages(dom);
  const alone = { metaKey: false, ctrlKey: false };
  await key("keydown", "⌘");
  await down();
  await open(dom);
  speakFor(3000);
  await down({ repeat: true });
  await key("keyup", "⌘");
  expect(await down({ ...alone, repeat: true })).toBe(true);
  await key("keyup", "D", alone);
  await dom.until(() => message().value === "Fix the login page.");
  expect(await down(alone)).toBe(false);
  expect(await down({ ...alone, repeat: true })).toBe(false);
});

domTest("let go before the microphone is open, nothing is written and nothing is said of it", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  await messages(dom);
  const opening = Promise.withResolvers<Refusal | null>();
  daemon.opening = opening.promise;
  await down();
  speakFor(800);
  await up();
  expect(hearing()).toBe(false);
  await act(async () => opening.resolve({ why: "denied" }));
  expect(!!byId("dictate-bubble")).toBe(false);
  await dom.until(() => daemon.asked.length === 2);
  expect(daemon.asked).toEqual(["start_recording", "cancel_recording"]);
  expect(message().value).toBe("");
});

domTest("a short word said with the keys held is written, and nothing is said of a sound as short without one", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  await messages(dom);
  /** Held for 600 ms, of which the microphone takes most to open. */
  const sayShortly = async () => {
    daemon.opening = new Promise((resolve) => setTimeout(() => { speakFor(500); resolve(null); }, 10));
    await down();
    await open(dom);
    speakFor(100);
    await up();
    expect(hearing()).toBe(false);
  };
  daemon.written = "Oui.";
  await sayShortly();
  await dom.until(() => message().value === "Oui." && !!byId("dictate"));
  daemon.written = "";
  await sayShortly();
  await dom.until(() => !!byId("dictate"));
  expect(daemon.asked.filter((one) => one.startsWith("dictation.transcribe"))).toHaveLength(2);
  expect(!!byId("dictate-bubble")).toBe(false);
  expect(message().value).toBe("Oui.");
});

domTest("pressed twice in a row, the microphone stays open: there is no word to write yet", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  await messages(dom);
  await down();
  await open(dom);
  await up();
  speakFor(200);
  await down();
  expect(hearing()).toBe(true);
  // The second one held, it is done once let go.
  speakFor(3000);
  await up();
  await dom.until(() => message().value === "Fix the login page.");
  expect(daemon.asked[0]).toBe("start_recording");
  expect(daemon.asked.filter((one) => one === "start_recording")).toHaveLength(1);
});

domTest("Esc gives up what is said with the keys held, and letting them go writes nothing", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  await messages(dom);
  await down();
  await open(dom);
  speakFor(3000);
  await press("Escape", { metaKey: isMac, ctrlKey: !isMac });
  expect(hearing()).toBe(false);
  await down({ repeat: true });
  await up();
  await dom.until(() => daemon.asked.length === 2);
  expect(daemon.asked).toEqual(["start_recording", "cancel_recording"]);
  expect(message().value).toBe("");
});

domTest("what the keys opened is over: let go of, or out of sight, they do nothing to what one says elsewhere since", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  await messages(dom, { ids: ["first", "second"] });
  for (const end of [up, leave]) {
    await act(async () => message("first").focus());
    await down();
    await open(dom);
    speakFor(3000);
    await press("Escape", { metaKey: isMac, ctrlKey: !isMac });
    // With the mouse, the keys still down.
    await dom.click('#second [data-testid="dictate"]');
    await open(dom);
    speakFor(200);
    await end();
    expect([hearing("first"), hearing("second")]).toEqual([false, true]);
    await act(async () => message("second").focus());
    await press("Escape");
  }
  expect(daemon.asked.filter((one) => one.startsWith("dictation."))).toEqual([]);
});

domTest("without its model, it opens the microphone's bubble, as a press on it does", file, async (dom) => {
  const daemon = await dictationDaemon(MISSING);
  await messages(dom);
  expect(await down()).toBe(true);
  speakFor(3000);
  await up();
  expect(byId("dictate-bubble")?.textContent).toContain("Say it instead of typing");
  expect(daemon.asked).toEqual([]);
});

domTest("it is for the message the keyboard is in, and for the one in sight from a field without a microphone", file, async (dom) => {
  await dictationDaemon(READY);
  await messages(dom, { ids: ["first", "second"], beside: <input id="search" /> });
  await act(async () => message("second").focus());
  await down();
  await open(dom);
  expect([hearing("first"), hearing("second")]).toEqual([false, true]);
  await press("Escape");
  await act(async () => document.querySelector<HTMLInputElement>("#search")!.focus());
  await down();
  await open(dom);
  expect([hearing("first"), hearing("second")]).toEqual([true, false]);
  expect(document.activeElement === message("first")).toBe(true);
});

domTest("while the message the keyboard is in writes what was said, it presses no other's microphone", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  const writing = Promise.withResolvers<string>();
  daemon.written = writing.promise;
  await messages(dom, { ids: ["first", "second"] });
  await act(async () => message("second").focus());
  await down();
  await open(dom);
  speakFor(3000);
  await up();
  await dom.until(() => !!byId("dictate-writing"));
  // Kept from the system, which would ring.
  expect(await down()).toBe(true);
  await up();
  expect([hearing("first"), hearing("second")]).toEqual([false, false]);
  await act(async () => writing.resolve("Fix the login page."));
  await dom.until(() => message("second").value === "Fix the login page.");
  await down();
  await open(dom);
  expect([hearing("first"), hearing("second")]).toEqual([false, true]);
});

domTest("it presses nothing behind a dialog, but what the dialog has", file, async (dom) => {
  await dictationDaemon(READY);
  const { Modal } = await import("../ui");
  const over = { show: (_what: ReactNode) => {} };
  function Over() {
    const [what, show] = useState<ReactNode>(null);
    over.show = show;
    return <Modal open={!!what} title="Over it" onClose={() => show(null)}>{what}</Modal>;
  }
  const Message = await messages(dom, { beside: <Over /> });
  await act(async () => over.show(<input id="name" autoFocus />));
  // Left to who may want it.
  expect(await down()).toBe(false);
  expect(hearing()).toBe(false);
  await up();
  await act(async () => over.show(<><input id="name" autoFocus /><Message id="inside" /></>));
  await dom.until(() => !!document.querySelector('#inside [data-testid="dictate"]'));
  expect(await down()).toBe(true);
  await open(dom);
  expect([hearing("f"), hearing("inside")]).toEqual([false, true]);
});

domTest("an editor with a use for the same keys keeps them", file, async (dom) => {
  await dictationDaemon(READY);
  await messages(dom, { beside: <input id="editor" onKeyDown={(event) => { if (event.key === "d") event.preventDefault(); }} /> });
  await act(async () => document.querySelector<HTMLInputElement>("#editor")!.focus());
  await down();
  expect(hearing()).toBe(false);
  await up();
  // Only these keys, there.
  await act(async () => message().focus());
  await down();
  expect(hearing()).toBe(true);
});

domTest("another window in front always ends what one says with the keys held, which nobody sees let go, and not what one pressed for", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  await messages(dom);
  await down();
  await open(dom);
  await up();
  speakFor(3000);
  await leave();
  expect(hearing()).toBe(true);
  await press("Escape");
  await down();
  await open(dom);
  speakFor(3000);
  await leave();
  expect(hearing()).toBe(false);
  await dom.until(() => message().value === "Fix the login page." && !!byId("dictate"));

  // As soon as it is: what was said is written, and nothing is said of it when nothing was.
  for (const [written, whole] of [["Then run the tests.", "Fix the login page. Then run the tests."], ["", "Fix the login page. Then run the tests."]] as const) {
    daemon.written = written;
    await down();
    await open(dom);
    speakFor(200);
    await leave();
    expect(hearing()).toBe(false);
    await dom.until(() => message().value === whole && !!byId("dictate"));
    expect(!!byId("dictate-bubble")).toBe(false);
  }

  // The system may be asking the user to allow it.
  const opening = Promise.withResolvers<Refusal | null>();
  daemon.opening = opening.promise;
  await down();
  await leave();
  expect(hearing()).toBe(false);
  await act(async () => opening.resolve(null));
  await dom.until(() => daemon.asked.at(-1) === "cancel_recording");
  expect([hearing(), !!byId("dictate-bubble")]).toEqual([false, false]);
});
