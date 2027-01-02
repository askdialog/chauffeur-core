import { expect, spyOn } from "bun:test";
import { act, type ReactNode, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { kbd } from "@/lib/keys";
import { dictationDaemon, MISSING, putWindowAway, READY, speakFor } from "@/test/dictationDaemon";
import { type DomTest, domTest, press } from "@/test/dom";

const file = import.meta.path;
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const MIC = '[data-testid="dictate"]';
const mic = () => byId("dictate") as HTMLButtonElement;
const bubble = () => byId("dictate-bubble")?.textContent ?? "";
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((one) => one.textContent === label)!;
const choose = (label: string) => act(async () => button(label).click());
/** What the field's owner knows of its text. */
const text = () => document.querySelector("output")!.textContent;
const done = () => byId("dictate-done") as HTMLButtonElement | null;
/** Presses the microphone, which opens. */
const speak = async ({ click, until }: DomTest, selector = MIC) => {
  await click(selector);
  await until(() => done()?.disabled === false);
};

/** A message field with its microphone. */
async function field({ render }: Pick<DomTest, "render">, id = "f", beside?: ReactNode) {
  const { DictateButton } = await import("./DictateButton");
  const { SpokenField } = await import("./SpokenField");
  const { placeIn } = await import("@/lib/caret");
  function Message() {
    const ref = useRef<HTMLTextAreaElement>(null);
    const [value, setValue] = useState("");
    return (
      <div id={id}>
        <SpokenField field={id} ref={ref} value={value} onChange={(event) => setValue(event.target.value)} />
        <output>{value}</output>
        <DictateButton field={{ id, focus: () => ref.current?.focus(), place: () => placeIn(ref.current!) }} />
      </div>
    );
  }
  const Page = ({ shown = true }: { shown?: boolean }) => <>{shown && <Message />}{beside}</>;
  await render(<Page />);
  return { leave: () => render(<Page shown={false} />) };
}

domTest("without its model, the microphone says what it brings and what it costs, and downloads on a click only", file, async (dom) => {
  const daemon = await dictationDaemon(MISSING);
  await field(dom);
  await dom.until(() => !!mic());
  await dom.click(MIC);
  expect(bubble()).toContain("Say it instead of typing");
  expect(bubble()).toContain("never leaves it. 25 European languages, 671 MB to download.");
  await dom.until(() => document.activeElement === byId("dictate-download"));
  await choose("Not now");
  expect(byId("dictate-bubble")).toBeNull();
  // The keyboard goes back to the message.
  expect(document.activeElement?.tagName).toBe("TEXTAREA");
  await dom.click(MIC);
  await dom.until(() => document.activeElement === byId("dictate-download"));
  expect(mic().getAttribute("aria-expanded")).toBe("true");
  expect(document.getElementById(byId("dictate-download")!.getAttribute("aria-describedby")!)!.textContent).toContain("671 MB");
  await press("Escape");
  expect(byId("dictate-bubble")).toBeNull();
  expect(document.activeElement?.tagName).toBe("TEXTAREA");
  expect(daemon.asked).toEqual([]);

  await dom.click(MIC);
  await choose("Download");
  expect(daemon.asked).toEqual(["dictation.download"]);
  expect(bubble()).toContain("Downloading, 0%");
});

domTest("the download shows on the microphone and in its bubble, goes on once closed, and says it is over", file, async (dom) => {
  const every = globalThis.setInterval;
  spyOn(globalThis, "setInterval").mockImplementation(((run: () => void) => every(run, 1)) as typeof setInterval);
  const daemon = await dictationDaemon({ ...MISSING, state: "downloading", completed: 302_000_000 });
  await field(dom);
  await dom.until(() => mic()?.title === "Dictate: Downloading, 45%");
  await dom.click(MIC);
  expect(bubble()).toContain("302 MB of 671 MB. It goes on by itself.");
  expect(document.querySelector('[role="progressbar"]')!.getAttribute("aria-valuenow")).toBe("45");
  await choose("Hide");
  expect(byId("dictate-bubble")).toBeNull();
  expect(daemon.asked).toEqual([]);

  daemon.status = { ...MISSING, error: "No internet connection: try again once you are back online." };
  await dom.until(() => mic().title === "Dictate: The download stopped");
  await dom.click(MIC);
  expect(bubble()).toContain("No internet connection");
  await choose("Try again");
  expect(daemon.asked).toEqual(["dictation.download"]);
  daemon.status = { ...MISSING, state: "preparing" };
  await dom.until(() => bubble().includes("Getting it ready…"));
  daemon.status = READY;
  await dom.until(() => mic().title === `Dictate (${kbd("⌘D")})`);
  expect(byId("dictate-bubble")).toBeNull();
  const { useToasts } = await import("@/state/toasts");
  expect(useToasts.getState().toasts.map(({ message }) => message)).toEqual(["Dictation is ready: press the microphone and speak."]);
  // Removed since, from the settings: the bubble it was ready in does not open again by itself.
  const { removeDictation } = await import("@/state/dictation");
  await act(removeDictation);
  expect(mic().getAttribute("aria-expanded")).toBe("false");
  expect(byId("dictate-bubble")).toBeNull();
});

domTest("a download that went on by itself is told as it is once the microphone is pressed", file, async (dom) => {
  const daemon = await dictationDaemon({ ...MISSING, error: "No internet connection." });
  await field(dom);
  await dom.until(() => mic()?.title === "Dictate: The download stopped");
  daemon.status = { ...MISSING, state: "downloading", completed: 302_000_000 };
  await dom.click(MIC);
  await dom.until(() => bubble().includes("Downloading, 45%"));
  expect(daemon.asked).toEqual([]);
});

domTest("ready, a press records, Done writes what was said at the caret, and nothing is sent", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  await field(dom);
  await dom.until(() => !!mic());
  await dom.fill("textarea", "First, then the tests.");
  const area = document.querySelector("textarea")!;
  area.setSelectionRange(6, 6);
  await speak(dom);
  expect(daemon.asked).toEqual(["start_recording"]);
  expect(done()!.title).toBe(`Write what I said (${kbd("⌘D")})`);
  expect(document.activeElement).toBe(area);
  expect(byId("dictating")!.textContent).toContain("0:00");
  speakFor(7000);
  await daemon.hears({ level: 0.5 });
  expect(byId("dictating")!.textContent).toContain("0:07");
  await dom.click('[data-testid="dictate-done"]');
  await dom.until(() => !!mic());
  expect(daemon.asked).toEqual(["start_recording", "stop_recording", "dictation.transcribe c291bmQ="]);
  expect(text()).toBe("First, Fix the login page. then the tests.");
  expect(area.selectionStart).toBe("First, Fix the login page.".length);
});

domTest("Esc gives up before anything else reads it: the microphone closes, and nothing is written", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  const others: string[] = [];
  await field(dom);
  // As a dialog's, or the one that interrupts an agent.
  window.addEventListener("keydown", (event) => others.push(event.key), true);
  await dom.until(() => !!mic());
  await speak(dom);
  speakFor();
  await press("Escape");
  expect(daemon.asked).toEqual(["start_recording", "cancel_recording"]);
  expect(byId("dictating")).toBeNull();
  expect(text()).toBe("");
  expect(others).toEqual([]);
  await press("Escape");
  expect(others).toEqual(["Escape"]);
});

/** A dialog to open over the message, with a field of its own. */
async function dialog() {
  const { Modal } = await import("../ui");
  const over = { open: (_open: boolean) => {}, closed: 0 };
  const Over = () => {
    const [open, setOpen] = useState(false);
    over.open = setOpen;
    return <Modal open={open} title="Over it" onClose={() => { over.closed++; setOpen(false); }}><input id="search" autoFocus /></Modal>;
  };
  return Object.assign(over, { element: <Over /> });
}
const search = () => document.querySelector<HTMLInputElement>("#search")!;

domTest("a dialog opened over it closes the microphone: what was said goes in its message, and nowhere else", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  const over = await dialog();
  await field(dom, "f", over.element);
  await dom.until(() => !!mic());
  await dom.fill("textarea", "Hello.");
  await speak(dom);
  speakFor();
  await act(async () => over.open(true));
  await dom.until(() => text() === "Hello. Fix the login page.");
  expect(daemon.asked).toEqual(["start_recording", "stop_recording", "dictation.transcribe c291bmQ="]);
  // The dialog keeps the keyboard, and its own field.
  expect(search().value).toBe("");
  expect(document.activeElement).toBe(search());
  await press("Escape");
  expect(over.closed).toBe(1);
});

domTest("one goes on speaking while a pane is resized, and no longer once something else covers the page", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  const { DragCover } = await import("../ui");
  let cover = (_by: ReactNode) => {};
  const Over = () => {
    const [by, setBy] = useState<ReactNode>(null);
    cover = setBy;
    return by;
  };
  await field(dom, "f", <Over />);
  await dom.until(() => !!mic());
  await speak(dom);
  speakFor();
  await act(async () => cover(<DragCover cursor="cursor-col-resize" />));
  // Looked at now, rather than within a tenth of a second.
  await putWindowAway(false);
  expect(byId("dictating")).not.toBeNull();
  expect(daemon.asked).toEqual(["start_recording"]);
  // An image full screen, the search.
  await act(async () => cover(<div className="fixed inset-0" />));
  await dom.until(() => text() === "Fix the login page.");
  expect(daemon.asked.slice(0, 2)).toEqual(["start_recording", "stop_recording"]);
});

domTest("a view put away closes the microphone, which hears nothing that is not shown", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  await field(dom);
  await dom.until(() => !!mic());
  await speak(dom);
  speakFor();
  // As a tab of a workspace left for another, which stays there.
  await act(async () => document.getElementById("f")!.classList.add("invisible"));
  await dom.until(() => text() === "Fix the login page.");
  expect(daemon.asked.slice(0, 2)).toEqual(["start_recording", "stop_recording"]);
});

domTest("files chosen in the system's own picker close it too: nothing can be pressed under it", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  await field(dom, "f", <input type="file" id="files" />);
  await dom.until(() => !!mic());
  await speak(dom);
  speakFor();
  await dom.click("textarea");
  expect(daemon.asked).toEqual(["start_recording"]);
  await dom.click("#files");
  expect(daemon.asked.slice(0, 2)).toEqual(["start_recording", "stop_recording"]);
  await dom.until(() => text() === "Fix the login page.");
});

domTest("the window put away closes the microphone, and the user is told once back", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  const { noticeText } = await import("@/lib/dictation");
  const why = noticeText({ why: "hidden" }).title;
  await field(dom);
  await dom.until(() => !!mic());
  await speak(dom);
  speakFor();
  // Another app in front, the window still in sight: it goes on.
  await act(async () => void window.dispatchEvent(new window.Event("blur")));
  await putWindowAway(false);
  expect(daemon.asked).toEqual(["start_recording"]);
  await putWindowAway();
  expect(daemon.asked.slice(0, 2)).toEqual(["start_recording", "stop_recording"]);
  await dom.until(() => text() === "Fix the login page.");
  await putWindowAway(false);
  expect(bubble()).toContain(why);
  // The shell closes it too, for a page put to sleep.
  await speak(dom);
  await daemon.hears({ over: "hidden" });
  await dom.until(() => text() === "Fix the login page. Fix the login page.");
  expect(bubble()).toContain(why);
});

domTest("put away before it hears, the microphone does not open", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  const opening = Promise.withResolvers<null>();
  daemon.opening = opening.promise;
  await field(dom);
  await dom.until(() => !!mic());
  await dom.click(MIC);
  await dom.until(() => daemon.asked.length > 0);
  await putWindowAway();
  expect(daemon.asked).toEqual(["start_recording", "cancel_recording"]);
  await act(async () => opening.resolve(null));
  expect(text()).toBe("");
  expect(byId("dictating")).toBeNull();
});

domTest("what is to be told waits behind a dialog, without a bubble over it", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  daemon.written = new Error("This computer is out of memory.");
  const over = await dialog();
  await field(dom, "f", over.element);
  await dom.until(() => !!mic());
  await speak(dom);
  speakFor();
  await act(async () => over.open(true));
  await dom.until(() => mic()?.title === "What you said is not written yet");
  expect(byId("dictate-bubble")).toBeNull();
  await press("Escape");
  expect(over.closed).toBe(1);
  await dom.click(MIC);
  expect(bubble()).toContain("This computer is out of memory.");
});

domTest("what one says stays in sight though the daemon no longer knows of it, and the microphone goes after", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  await field(dom);
  await dom.until(() => !!mic());
  await speak(dom);
  speakFor();
  // Another daemon answers, older than dictation.
  daemon.status = new Error("unknown method");
  daemon.written = new Error("unknown method");
  const { useApp } = await import("@/state/app");
  await act(async () => useApp.setState({ connection: { status: "closed" } as never }));
  await act(async () => useApp.setState({ connection: { status: "open", daemonVersion: "0.1" } }));
  const { useDictation } = await import("@/state/dictation");
  await dom.until(() => useDictation.getState().status === null);
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(byId("dictating")).not.toBeNull();
  await dom.click('[data-testid="dictate-done"]');
  await dom.until(() => bubble().includes("What you said is not written yet"));
  await choose("Forget it");
  expect(mic()).toBeNull();
});

domTest("↵ ends what is said in its own message, not in another", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  const written = Promise.withResolvers<string>();
  daemon.written = written.promise;
  const { DictateButton } = await import("./DictateButton");
  const other: string[] = [];
  await field(dom, "f", <div id="g"><textarea /><DictateButton field={{ id: "g", focus: () => {}, place: () => ({ keeps: false, hold: () => {}, write: (words) => void other.push(words), drop: () => {} }) }} /></div>);
  await dom.until(() => document.querySelectorAll(MIC).length === 2);
  await speak(dom, `#f ${MIC}`);
  speakFor();
  await dom.click(`#g ${MIC}`);
  await dom.until(() => done()?.disabled === false);
  speakFor();
  const { finishDictating } = await import("@/state/dictation");
  // ↵ in the first message, still being written.
  await act(async () => finishDictating("f"));
  expect(document.querySelector("#g")!.textContent).toContain("Done");
  await act(async () => finishDictating("g"));
  await act(async () => written.resolve("Fix it."));
  await dom.until(() => text() === "Fix it." && other.length === 1);
});

domTest("the sound of what was said does not outlive its words", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  daemon.written = new Error("This computer is out of memory.");
  // A text one can tell is gone, as no plain string can.
  let sound: object | null = Object("c291bmQ=");
  const held = new WeakRef(sound!);
  daemon.sound = sound as never;
  await field(dom);
  await dom.until(() => !!mic());
  await speak(dom);
  speakFor();
  await dom.click('[data-testid="dictate-done"]');
  await dom.until(() => bubble().includes("This computer is out of memory."));
  await choose("Forget it");
  sound = null;
  daemon.sound = "";
  daemon.call.mockClear();
  for (let tries = 0; tries < 40 && held.deref(); tries++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    Bun.gc(true);
  }
  expect(held.deref()).toBeUndefined();
});

domTest("a menu opened while one speaks takes Esc first, and what was said is not lost", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  const { Popover } = await import("../ui");
  let open = (_menu: "over" | "in the message" | null) => {};
  const Menus = () => {
    const anchor = useRef<HTMLButtonElement>(null);
    const [menu, setMenu] = useState<"over" | "in the message" | null>(null);
    open = setMenu;
    return <>
      <button ref={anchor} type="button">Model</button>
      {menu === "over" && <Popover anchor={anchor} width={200} height={100} onClose={() => setMenu(null)}><button type="button" data-autofocus>One</button></Popover>}
      {menu === "in the message" && createPortal(<div data-popover>/skills</div>, document.getElementById("f")!)}
    </>;
  };
  await field(dom, "f", <Menus />);
  const others: string[] = [];
  window.addEventListener("keydown", (event) => others.push(event.key), true);
  await dom.until(() => !!mic());
  await speak(dom);
  speakFor();
  await act(async () => open("over"));
  await dom.until(() => document.activeElement?.textContent === "One");
  await press("Escape");
  expect(document.querySelector("[data-popover]")).toBeNull();
  expect(daemon.asked).toEqual(["start_recording"]);

  // The `/` menu leaves the keyboard in the message.
  await act(async () => { open("in the message"); document.querySelector("textarea")!.focus(); });
  await press("Escape");
  expect(others).toEqual(["Escape", "Escape"]);
  expect(daemon.asked).toEqual(["start_recording"]);
  await act(async () => open(null));
  await press("Escape");
  expect(daemon.asked).toEqual(["start_recording", "cancel_recording"]);
});

domTest("a view one moves is let go of with Esc, and what was said is not lost", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  const { DragCover } = await import("../ui");
  let move = (_on: boolean) => {};
  const View = () => {
    const [moved, setMoved] = useState(false);
    move = setMoved;
    return moved && <DragCover cursor="cursor-grabbing" />;
  };
  await field(dom, "f", <View />);
  await dom.until(() => !!mic());
  await speak(dom);
  speakFor();
  await act(async () => move(true));
  await press("Escape");
  expect(daemon.asked).toEqual(["start_recording"]);
  expect(byId("dictating")).not.toBeNull();
  await act(async () => move(false));
  await press("Escape");
  expect(daemon.asked).toEqual(["start_recording", "cancel_recording"]);
});

domTest("in another field (a terminal, another chat), Esc is that field's", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  const others: string[] = [];
  await field(dom, "f", <textarea id="other" onKeyDown={(event) => others.push(event.key)} />);
  await dom.until(() => !!mic());
  await speak(dom);
  speakFor();
  await act(async () => document.getElementById("other")!.focus());
  await press("Escape");
  expect(others).toEqual(["Escape"]);
  expect(daemon.asked).toEqual(["start_recording"]);
});

domTest("the second press of a double click does not end what was not said yet", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  await field(dom);
  await dom.until(() => !!mic());
  await speak(dom);
  await dom.click('[data-testid="dictate-done"]');
  expect(byId("dictating")).not.toBeNull();
  expect(daemon.asked).toEqual(["start_recording"]);
});

domTest("the second press of a double click on Done does not open the microphone again, where words that came at once put it back", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  await field(dom);
  await dom.until(() => !!mic());
  await speak(dom);
  speakFor();
  await dom.click('[data-testid="dictate-done"]');
  await dom.until(() => text() === "Fix the login page." && !!mic());
  const click = (detail: number) => act(async () => void mic().dispatchEvent(new window.MouseEvent("click", { detail, bubbles: true })));
  const opened = () => daemon.asked.filter((one) => one === "start_recording").length;
  await click(2);
  expect(opened()).toBe(1);
  await click(1);
  expect(opened()).toBe(2);
});

const soFar = () => byId("dictate-so-far")?.textContent ?? null;

domTest("in a plain field with text, what one says shows by the microphone as it is understood, until it is written", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  daemon.understood = { settled: null, text: "" };
  const written = Promise.withResolvers<string>();
  daemon.written = written.promise;
  await field(dom);
  await dom.until(() => !!mic());
  await dom.fill("textarea", "Hello.");
  await speak(dom);
  expect(soFar()).toBeNull();
  await daemon.understands("fix the log in");
  await dom.until(() => soFar() === "fix the log in");
  await daemon.understands("fix the login page");
  await dom.until(() => soFar() === "fix the login page");
  expect(text()).toBe("Hello.");
  expect(byId("dictate-so-far")!.closest("[aria-hidden=true]")).not.toBeNull();
  expect(byId("dictate-so-far")!.classList.contains("text-muted")).toBe(true);
  // An example would read as the start of them.
  expect(document.querySelector("textarea")!.classList.contains("placeholder:text-transparent")).toBe(true);
  await dom.click('[data-testid="dictate-done"]');
  expect(byId("dictate-writing")).not.toBeNull();
  expect(soFar()).toBe("fix the login page");
  await act(async () => written.resolve("Fix the login page."));
  expect([text(), soFar()]).toEqual(["Hello. Fix the login page.", null]);
  expect(document.querySelector("textarea")!.classList.contains("placeholder:text-transparent")).toBe(false);

  // Given up as one speaks, then while it is written.
  daemon.written = Promise.withResolvers<string>().promise;
  for (const ending of [[], ["dictate-done"]]) {
    await speak(dom);
    await daemon.understands("then run the tests");
    await dom.until(() => soFar() === "then run the tests");
    for (const one of ending) await dom.click(`[data-testid="${one}"]`);
    expect(soFar()).toBe("then run the tests");
    await press("Escape");
    expect([text(), soFar()]).toEqual(["Hello. Fix the login page.", null]);
  }
});

domTest("in an empty field, what one says shows where it will be written; typed in meanwhile, by the microphone, and back once erased, whole each time", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  daemon.understood = { settled: null, text: "" };
  const written = Promise.withResolvers<string>();
  daemon.written = written.promise;
  await field(dom);
  await dom.until(() => !!mic());
  await speak(dom);
  await daemon.understands("fix the login page");
  await dom.until(() => soFar() !== null);
  const words = byId("dictate-so-far")!;
  /** Over the whole field, laid out as its text. */
  const inPlace = () => byId("dictate-so-far") === words && soFar() === "fix the login page" && words.classList.contains("absolute");
  const byTheMicrophone = () => byId("dictate-so-far") === words && soFar() === "fix the login page" && words.classList.contains("max-h-[2lh]");
  expect([inPlace(), byTheMicrophone()]).toEqual([true, false]);
  for (let times = 0; times < 2; times++) {
    await dom.fill("textarea", "Hello.");
    expect([inPlace(), byTheMicrophone()]).toEqual([false, true]);
    await dom.fill("textarea", "");
    expect([inPlace(), byTheMicrophone()]).toEqual([true, false]);
  }
  await dom.click('[data-testid="dictate-done"]');
  expect(inPlace()).toBe(true);
  await act(async () => written.resolve("Fix the login page."));
  expect([text(), soFar()]).toEqual(["Fix the login page.", null]);
});

domTest("in an empty field, the caret goes out of sight with the start of words longer than it", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  daemon.understood = { settled: null, text: "" };
  // Ten pixels a word, in a field of 80.
  Object.defineProperty(window.HTMLDivElement.prototype, "scrollHeight", { configurable: true, get(this: HTMLElement) { return this.textContent!.split(" ").length * 10; } });
  const scroll = { at: 0 };
  Object.defineProperty(window.HTMLDivElement.prototype, "scrollTop", { configurable: true, get: () => scroll.at, set: (to: number) => { scroll.at = Math.max(0, to - 80); } });
  await field(dom);
  await dom.until(() => !!mic());
  await speak(dom);
  const caret = () => document.querySelector("textarea")!.style.caretColor;
  const understands = async (words: string) => { await daemon.understands(words); await dom.until(() => soFar() === words); return caret(); };
  expect(await understands("one two three")).toBe("");
  const long = "one two three four five six seven eight nine ten";
  expect(await understands(long)).toBe("transparent");
  // It is where one types, by then.
  await dom.fill("textarea", "Hello.");
  expect(caret()).toBe("");
  await dom.fill("textarea", "");
  expect(caret()).toBe("transparent");
  await press("Escape");
  expect(caret()).toBe("");
});

domTest("a long text pasted in an empty field as one speaks has its end in sight, over the words", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  daemon.understood = { settled: null, text: "" };
  // A text of 200 px in a field of 80, which lends 40 of them to the words.
  const sizes = {
    scrollHeight(this: HTMLTextAreaElement) { return this.value ? 200 : 80; },
    clientHeight: () => (byId("dictate-so-far")?.classList.contains("max-h-[2lh]") ? 40 : 80),
  };
  for (const [name, get] of Object.entries(sizes)) Object.defineProperty(window.HTMLTextAreaElement.prototype, name, { configurable: true, get });
  await field(dom);
  await dom.until(() => !!mic());
  await speak(dom);
  await daemon.understands("then run the tests");
  await dom.until(() => soFar() !== null);
  const area = document.querySelector("textarea")!;
  // Where the browser leaves it, its caret in sight at the end of what was pasted.
  area.scrollTop = 120;
  await dom.fill("textarea", "A long text.");
  expect(area.scrollTop).toBeGreaterThanOrEqual(160);
});

domTest("what shows by the microphone takes its room from the field, whose end stays in sight", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  daemon.understood = { settled: null, text: "" };
  // A message of 200 px in a field of 80, and lines of 20.
  const sizes = { scrollHeight: () => 200, clientHeight: () => 80 - 20 * Math.min(2, soFar()?.split(",").length ?? 0) };
  for (const [name, get] of Object.entries(sizes)) Object.defineProperty(window.HTMLTextAreaElement.prototype, name, { configurable: true, get });
  await field(dom);
  await dom.until(() => !!mic());
  const area = document.querySelector("textarea")!;
  const understands = async (words: string) => { await daemon.understands(words); await dom.until(() => soFar() === words); return area.scrollTop; };
  await dom.fill("textarea", "A long text.");
  area.scrollTop = 120;
  await speak(dom);
  expect(await understands("open it,")).toBeGreaterThanOrEqual(140);
  // One reads higher in it: it is left there.
  area.scrollTop = 30;
  expect(await understands("open it, then run, then merge")).toBe(30);
});

domTest("the words give the field its room back as they are written, before it scrolls to their end", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  daemon.understood = { settled: null, text: "" };
  await field(dom);
  await dom.until(() => !!mic());
  await speak(dom);
  await daemon.understands("fix the login page");
  await dom.until(() => soFar() !== null);
  /** What showed of them each time the field was scrolled. */
  const scrolled: (string | null)[] = [];
  Object.defineProperty(document.querySelector("textarea")!, "scrollTop", { get: () => 0, set: () => { scrolled.push(soFar()); } });
  await dom.click('[data-testid="dictate-done"]');
  await dom.until(() => text() === "Fix the login page.");
  expect(new Set(scrolled)).toEqual(new Set([null]));
});

domTest("what is typed while it is written stays, after it", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  const written = Promise.withResolvers<string>();
  daemon.written = written.promise;
  await field(dom);
  await dom.until(() => !!mic());
  await dom.fill("textarea", "Hello.");
  await speak(dom);
  speakFor();
  await dom.click('[data-testid="dictate-done"]');
  expect(byId("dictate-writing")!.textContent).toContain("Writing…");
  await dom.fill("textarea", "Hello. Thanks");
  await act(async () => written.resolve("Fix the login page."));
  await dom.until(() => text() === "Hello. Fix the login page. Thanks");
});

domTest("Esc gives up what is being written down too", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  const written = Promise.withResolvers<string>();
  daemon.written = written.promise;
  await field(dom);
  await dom.until(() => !!mic());
  await speak(dom);
  speakFor();
  await dom.click('[data-testid="dictate-done"]');
  await press("Escape");
  expect(mic()).not.toBeNull();
  await act(async () => written.resolve("Fix the login page."));
  expect(text()).toBe("");
});

domTest("a microphone that does not open says what to do about it", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  await field(dom);
  await dom.until(() => !!mic());
  for (const [opening, said] of [
    [{ why: "denied" }, "Chauffeur cannot hear you"],
    [{ why: "no_microphone" }, "No microphone found"],
    [{ why: "failed", detail: "device busy" }, "device busy"],
  ] as const) {
    daemon.opening = opening;
    await dom.click(MIC);
    await dom.until(() => bubble().includes(said));
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    expect(byId("dictating")).toBeNull();
    // It takes no keyboard from who writes.
    expect(document.activeElement?.tagName).toBe("TEXTAREA");
  }
  // Pressed again, it opens this time.
  daemon.opening = null;
  await speak(dom);
  expect(byId("dictate-bubble")).toBeNull();
});

domTest("given up while it opens, it says nothing", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  const opening = Promise.withResolvers<{ why: "given_up" } | null>();
  daemon.opening = opening.promise;
  await field(dom);
  await dom.until(() => !!mic());
  await dom.click(MIC);
  await dom.until(() => daemon.asked.length > 0);
  expect(done()!.disabled).toBe(true);
  await press("Escape");
  await act(async () => opening.resolve({ why: "given_up" }));
  expect(daemon.asked).toEqual(["start_recording", "cancel_recording"]);
  expect(byId("dictate-bubble")).toBeNull();
  expect(byId("dictating")).toBeNull();
});

domTest("nothing heard is said, and writes nothing", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  daemon.written = " ";
  await field(dom);
  await dom.until(() => !!mic());
  await speak(dom);
  speakFor();
  await dom.click('[data-testid="dictate-done"]');
  await dom.until(() => bubble().includes("Nothing was heard"));
  expect(text()).toBe("");
});

domTest("what could not be written is kept, whatever is clicked, until it is or the user gives it up", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  daemon.understood = { settled: null, text: "" };
  daemon.written = new Error("This computer is out of memory.");
  await field(dom);
  await dom.until(() => !!mic());
  await speak(dom);
  await daemon.understands("fix it");
  await dom.until(() => soFar() === "fix it");
  await dom.click('[data-testid="dictate-done"]');
  await dom.until(() => bubble().includes("This computer is out of memory."));
  expect(soFar()).toBe("fix it");
  await act(async () => void document.body.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true })));
  expect(byId("dictate-bubble")).toBeNull();
  await dom.click(MIC);
  expect(bubble()).toContain("What you said is not written yet");
  daemon.written = "Fix it.";
  await choose("Try again");
  expect(document.activeElement?.tagName).toBe("TEXTAREA");
  await dom.until(() => text() === "Fix it.");
  expect(soFar()).toBeNull();
  expect(daemon.asked.filter((one) => one.startsWith("dictation."))).toEqual(["dictation.transcribe c291bmQ=", "dictation.transcribe c291bmQ="]);
  expect(daemon.asked.filter((one) => one === "start_recording")).toHaveLength(1);
});

domTest("a microphone that closes by itself leaves what was said, and says why", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  await field(dom);
  await dom.until(() => !!mic());
  await speak(dom);
  await daemon.hears({ over: "too_long" });
  await dom.until(() => text() === "Fix the login page.");
  expect(bubble()).toContain("Stopped after 5 minutes");
  await speak(dom);
  await daemon.hears({ over: "microphone_gone" });
  await dom.until(() => bubble().includes("The microphone was disconnected"));
  expect(text()).toBe("Fix the login page. Fix the login page.");
});

domTest("another field's microphone ends the one that hears, whose words go where they were said", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  const { DictateButton } = await import("./DictateButton");
  const other: string[] = [];
  await field(dom, "f", <div id="g"><DictateButton field={{ id: "g", focus: () => {}, place: () => ({ keeps: false, hold: () => {}, write: (words) => void other.push(words), drop: () => {} }) }} /></div>);
  await dom.until(() => document.querySelectorAll(MIC).length === 2);
  await speak(dom, `#f ${MIC}`);
  speakFor();
  await dom.click(`#g ${MIC}`);
  await dom.until(() => text() === "Fix the login page." && done()?.disabled === false);
  expect(daemon.asked).toEqual(["start_recording", "stop_recording", "dictation.transcribe c291bmQ=", "start_recording"]);
  expect(document.querySelector("#g")!.textContent).toContain("Done");
  expect(other).toEqual([]);
});

domTest("a microphone pressed while another opens waits for that one to be closed", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  const { DictateButton } = await import("./DictateButton");
  await field(dom, "f", <div id="g"><DictateButton field={{ id: "g", focus: () => {}, place: () => ({ keeps: false, hold: () => {}, write: () => {}, drop: () => {} }) }} /></div>);
  await dom.until(() => document.querySelectorAll(MIC).length === 2);
  const closed = Promise.withResolvers<void>();
  daemon.opening = Promise.withResolvers<null>().promise;
  daemon.closing = closed.promise;
  await dom.click(`#f ${MIC}`);
  await dom.until(() => daemon.asked.length === 1);
  daemon.opening = null;
  await dom.click(`#g ${MIC}`);
  await dom.until(() => daemon.asked.length > 1);
  // Asked at once, the shell could open it first, then close it for the one before.
  await act(() => Bun.sleep(10));
  expect(daemon.asked).toEqual(["start_recording", "cancel_recording"]);
  // Given up while it waits, then pressed again: what closes it is over before the first one is.
  daemon.closing = undefined;
  await dom.click('[data-testid="dictate-cancel"]');
  await dom.click(`#g ${MIC}`);
  await act(() => Bun.sleep(10));
  expect(daemon.asked).toEqual(["start_recording", "cancel_recording", "cancel_recording"]);
  await act(async () => closed.resolve());
  await dom.until(() => done()?.disabled === false);
  expect(daemon.asked).toEqual(["start_recording", "cancel_recording", "cancel_recording", "start_recording"]);
  expect(document.querySelector("#g")!.textContent).toContain("Done");
});

domTest("a field that goes with its message takes what was said in it along", file, async (dom) => {
  const daemon = await dictationDaemon(READY);
  daemon.written = new Error("This computer is out of memory.");
  const { leave } = await field(dom);
  const { useDictation } = await import("@/state/dictation");
  await dom.until(() => !!mic());
  await speak(dom);
  speakFor();
  await leave();
  expect(daemon.asked).toEqual(["start_recording", "cancel_recording"]);
  expect(useDictation.getState().recording).toBeNull();

  // Nor is a sound kept that no message waits for.
  const again = await field(dom);
  await dom.until(() => !!mic());
  await speak(dom);
  speakFor();
  await dom.click('[data-testid="dictate-done"]');
  await dom.until(() => bubble().includes("This computer is out of memory."));
  await again.leave();
  expect(useDictation.getState().said).toEqual({});
});

domTest("no microphone where this computer cannot write what is said", file, async (dom) => {
  const daemon = await dictationDaemon({ ...MISSING, state: "unsupported" });
  await field(dom);
  await dom.until(() => daemon.call.mock.calls.length > 0);
  expect(mic()).toBeNull();
});
