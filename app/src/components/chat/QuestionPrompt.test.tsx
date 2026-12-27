import { expect } from "bun:test";
import type { Question, RequestResponse } from "@chauffeur/protocol";
import type { QuestionItem } from "@/lib/chat";
import { domTest, pressTab } from "@/test/dom";

const file = import.meta.path;

const both: Question = {
  question: "Can a promo code and a gift card be used together?", header: "Codes", multi_select: false,
  options: [{ label: "Yes, as before", description: "The old page allows it" }, { label: "No, only one", description: "" }],
};
const asked = (...questions: Question[]): QuestionItem => ({
  kind: "question", key: "q", ts: "2026-12-27T10:00:00Z", depth: 0, requestId: "q1", questions, state: "open", outcome: null, answers: null,
});
const prompt = () => document.querySelector<HTMLElement>('[data-testid="question-prompt"]');
let later = 0;
const now = Date.now;
Date.now = () => now() + later;
/** Time for the user to read what just came. */
const wait = () => void (later += 1000);

const which: Question = { ...both, question: "Which codes?", header: "Which" };
const press = async (target: Element | null | undefined, key: string) => {
  const { act } = await import("react");
  const event = new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  await act(async () => void target?.dispatchEvent(event));
  return event.defaultPrevented;
};

domTest("in the composer's place the question takes the keyboard; among other tasks it leaves it where it is", file, async ({ render }) => {
  const { QuestionPrompt } = await import("./QuestionPrompt");
  const respond = async () => {};
  await render(<><input data-composer /><QuestionPrompt item={asked(both)} respond={respond} /></>);
  expect(document.activeElement).toBe(prompt());
  await render(<input data-composer />);
  document.querySelector<HTMLInputElement>("[data-composer]")?.focus();
  await render(<><input data-composer /><QuestionPrompt item={asked(both)} respond={respond} embedded /></>);
  expect(document.activeElement).toBe(document.querySelector("[data-composer]"));
});

domTest("a question that comes up while the user is in another view, or types in a field, leaves them the keyboard: their next key would answer it unread", file, async ({ render }) => {
  const { QuestionPrompt } = await import("./QuestionPrompt");
  const { act } = await import("react");
  const page = (question: boolean, side: "side" | "hidden" = "side") => render(
    <>
      <input id="search" />
      <div data-view="tasks" data-pane={side}><button id="allow">Allow</button></div>
      <div data-view="chat" data-pane="main"><button id="chat-tab">Chat</button>{question && <QuestionPrompt item={asked(both)} respond={async () => {}} />}</div>
    </>,
  );
  const focusAfter = async (id: string, side?: "side" | "hidden") => {
    await page(false);
    await act(async () => document.getElementById(id)?.focus());
    await page(true, side);
    return document.activeElement === prompt() ? "the question" : document.activeElement?.id;
  };
  expect(await focusAfter("allow")).toBe("allow");
  expect(await focusAfter("search")).toBe("search");
  // From the chat itself, or from a view that just gave its place to it, the question is what they came to.
  expect(await focusAfter("chat-tab")).toBe("the question");
  expect(await focusAfter("allow", "hidden")).toBe("the question");
});

domTest("among other tasks an option, or an answer of one's own typed in its field, is sent as it is", file, async ({ render, click, fill }) => {
  const { QuestionPrompt } = await import("./QuestionPrompt");
  const { act } = await import("react");
  const sent: RequestResponse[] = [];
  const show = (key: number) => render(<QuestionPrompt key={key} item={asked(both)} respond={async (_, response) => void sent.push(response)} embedded />);
  await show(1);
  await click('[data-option="No, only one"]');
  await show(2);
  // The field is there from the start: nothing to click first.
  const field = document.querySelector<HTMLInputElement>('[data-testid="question-other"]');
  await act(async () => field?.focus());
  await fill('[data-testid="question-other"]', "Only on orders over 50");
  await press(field, "Enter");
  await show(3);
  await act(async () => document.querySelector<HTMLInputElement>('[data-testid="question-other"]')?.focus());
  await fill('[data-testid="question-other"]', "Ask me later");
  await click('[title="Send this answer"]');
  expect(sent).toEqual(["No, only one", "Only on orders over 50", "Ask me later"].map((answer) => ({ type: "answer", answers: { [both.question]: answer } })));
});

domTest("among other tasks the keyboard answers once in the question, Tab goes past it and Escape leaves it", file, async ({ render }) => {
  const { QuestionPrompt } = await import("./QuestionPrompt");
  const { act } = await import("react");
  const sent: RequestResponse[] = [];
  let left = 0;
  const show = (...questions: Question[]) =>
    render(<QuestionPrompt key={questions.length} item={asked(...questions)} respond={async (_, response) => void sent.push(response)} onEscape={() => left++} embedded />);
  await show(both, which);
  await act(async () => prompt()?.focus());
  expect(await press(prompt(), "Tab")).toBe(false);
  await press(prompt(), "Escape");
  expect([left, sent]).toEqual([1, []]);
  await show(both);
  await act(async () => prompt()?.focus());
  await press(prompt(), "ArrowDown");
  // On its way as the question came: an arrow before it does not make it an answer.
  await press(prompt(), "Enter");
  expect(sent).toEqual([]);
  wait();
  await press(prompt(), "Enter");
  expect(sent).toEqual([{ type: "answer", answers: { [both.question]: "No, only one" } }]);
});

domTest("among other tasks its field gives the keyboard away for good: to where the user goes, or on Escape", file, async ({ render, click, fill }) => {
  const { QuestionPrompt } = await import("./QuestionPrompt");
  const { act } = await import("react");
  const composer = () => document.querySelector<HTMLInputElement>("[data-composer]");
  const field = () => document.querySelector<HTMLInputElement>('[data-testid="question-other"]');
  await render(
    <>
      <input data-composer />
      <QuestionPrompt item={asked(both, which)} respond={async () => {}} onEscape={() => composer()?.focus()} embedded />
    </>,
  );
  // The first question answered, the second shows.
  await click('[data-option="Yes, as before"]');
  await act(async () => field()?.focus());
  await fill('[data-testid="question-other"]', "The spring ones");
  await act(async () => composer()?.focus());
  expect(document.activeElement).toBe(composer());
  expect(field()?.value).toBe("The spring ones");
  await act(async () => field()?.focus());
  await press(field(), "Escape");
  expect(document.activeElement).toBe(composer());
  // The arrows go from the field to the options.
  await act(async () => field()?.focus());
  await press(field(), "ArrowUp");
  expect(document.activeElement).toBe(prompt());
});

domTest("a key pressed twice answers the first question alone, in the composer's place as among other tasks", file, async ({ render }) => {
  const { QuestionPrompt } = await import("./QuestionPrompt");
  const { act } = await import("react");
  for (const embedded of [false, true]) {
    await render(<QuestionPrompt key={String(embedded)} item={asked(both, which)} respond={async () => {}} embedded={embedded} />);
    await act(async () => prompt()?.focus());
    wait();
    await press(prompt(), "1");
    await press(prompt(), "1");
    expect(prompt()?.textContent).toContain("Which codes?");
    expect(prompt()?.textContent).not.toContain("Review your answers");
    // Among other tasks the user is in it on purpose: a moment later its keys count.
    wait();
    // In the composer's place Tab comes back into the question it is on, before it goes to the next.
    if (!embedded) expect([await press(prompt(), "Tab"), prompt()?.textContent?.includes("Review your answers")]).toEqual([true, false]);
    await press(prompt(), "2");
    expect(prompt()?.textContent).toContain("Review your answers");
  }
});

const nameOf = (element: Element | null) => element?.getAttribute("aria-label") ?? element?.getAttribute("title") ?? element?.textContent;
/** What Tab stops at in the question, itself left out. */
const stops = () => [...(prompt()?.querySelectorAll<HTMLElement>("button, input, [tabindex]") ?? [])].filter((element) => element.tabIndex >= 0 && !element.hasAttribute("disabled"));

domTest("in the composer's place Tab goes from question to question, then out after the last step, and Shift+Tab before the first; digits answer only in it", file, async ({ render }) => {
  const { QuestionPrompt } = await import("./QuestionPrompt");
  const { act } = await import("react");
  const sent: RequestResponse[] = [];
  const show = (key: string, ...questions: Question[]) => render(
    <>
      <button>Before</button>
      <QuestionPrompt key={key} item={asked(...questions)} respond={async (_, response) => void sent.push(response)} />
      <button>After</button>
    </>,
  );
  /** The step of the question the keyboard is in, else the control it is on. */
  const where = () => (document.activeElement === prompt() ? (prompt()?.querySelector('[role="tab"][aria-selected="true"]')?.textContent?.trim() ?? "Alone") : document.activeElement?.textContent);
  const tab = async (shift = false) => {
    await pressTab(shift);
    return where();
  };
  const type = (key: string) => press(document.activeElement, key);
  await show("several", both, which);
  wait();
  expect([where(), await tab(true)]).toEqual(["Codes", "Before"]);
  await type("2");
  expect([await tab(), await tab(), await tab(), await tab()]).toEqual(["Codes", "Which", "Submit", "After"]);
  await type("1");
  expect([await tab(true), await tab(true), await tab(true), await tab(true), await tab()]).toEqual(["Submit", "Which", "Codes", "Before", "Codes"]);
  // Nothing was answered from outside: back in it, each question still waits.
  expect(sent).toEqual([]);
  await type("1");
  expect(where()).toBe("Which");
  // Clicked, a question's tab has the focus: the keys are still the question's.
  await act(async () => { const second = prompt()?.querySelectorAll<HTMLElement>('[role="tab"]')[1]; second?.click(); second?.focus(); });
  wait();
  await type("Enter");
  expect(prompt()?.textContent).toContain("Review your answers");
  await act(async () => prompt()?.focus());
  wait();
  await type("1");
  expect(sent).toEqual([{ type: "answer", answers: { [both.question]: "Yes, as before", [which.question]: "Yes, as before" } }]);
  await show("one", both);
  expect([where(), await tab(), await tab(true), await tab(true)]).toEqual(["Alone", "After", "Alone", "Before"]);
});

domTest("among other tasks the keyboard reaches the free answer, by Tab or past the last option, and its button", file, async ({ render, fill }) => {
  const { QuestionPrompt } = await import("./QuestionPrompt");
  const { act } = await import("react");
  const sent: RequestResponse[] = [];
  await render(<QuestionPrompt item={asked(both)} respond={async (_, response) => void sent.push(response)} embedded />);
  await act(async () => prompt()?.focus());
  expect(stops().map(nameOf)).toEqual(["Another answer"]);
  for (const key of ["ArrowDown", "ArrowDown"]) await press(document.activeElement, key);
  expect(nameOf(document.activeElement)).toBe("Another answer");
  // Nothing is further down, and what is typed there is no choice.
  await press(document.activeElement, "ArrowDown");
  expect([nameOf(document.activeElement), await press(document.activeElement, "1")]).toEqual(["Another answer", false]);
  await fill('[data-testid="question-other"]', "Only on orders over 50");
  expect(stops().map(nameOf)).toEqual(["Another answer", "Send this answer"]);
  await act(async () => stops()[1].focus());
  // Left to the browser, which then clicks it.
  for (const key of ["Enter", " "]) expect(await press(document.activeElement, key)).toBe(false);
  await act(async () => (document.activeElement as HTMLElement).click());
  expect(sent).toEqual([{ type: "answer", answers: { [both.question]: "Only on orders over 50" } }]);
});
