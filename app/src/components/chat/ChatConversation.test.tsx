import { expect, spyOn } from "bun:test";
import type { ChatEvent, ChatInfo, OpenRequest, SendParams, WorkspaceInfo } from "@chauffeur/protocol";
import { EditorView } from "@codemirror/view";
import { type ChatView, emptyChatView, reduceChat } from "@/lib/chat";
import { RESULT_TYPE, type ResultCard } from "@/lib/resultCard";
import { domTest, pressTab } from "@/test/dom";
import { stackLines } from "@/test/layout";

const file = import.meta.path;
const at = "2026-12-27T10:00:00Z";

const workspace = (id: string, fields: Partial<WorkspaceInfo> = {}): WorkspaceInfo => ({
  id, slug: id, title: null, path: `/tmp/${id}`, branch: id, parent_id: null, state: "ready", activity: "idle", explore: false, weekly_review: false,
  tickets: [], port_base: 0, port_count: 0, created_at: at, archived_at: null, last_error: null, unread: false, pinned: false,
  position: 0, running_tasks: 0, section_id: null, section: null, worktrees: [], ...fields,
});
const child = (id: string) => workspace(id, { parent_id: "ws", activity: "needs_input" });
const chat: ChatInfo = {
  id: "main", workspace_id: "ws", agent: "claude", model: null, effort: null, fast: false, ultracode: false, permission_mode: "auto",
  title: null, status: "idle", agent_session_id: "session", created_at: at, running_tasks: 0, closed: false, last_activity_at: at, mcp_servers: [], kind: "chat",
};
const question = (request_id: string, text: string): ChatEvent => ({
  type: "question", request_id, questions: [{ question: text, header: "", multi_select: false, options: [{ label: "Yes", description: "" }, { label: "No", description: "" }] }],
});
const result: ResultCard = {
  title: "Free shipping yesterday", source: "shop", environment: "Production", tone: "danger", query: "select country, count(*) from orders", columns: ["country", "orders"],
  rows: [["France", "86"], ["Belgium", "19"], ["Spain", null], ["Germany", "6"]], truncated: false, read_at: at, page: "databases", origin: { connection: "c" },
};
const permission = (request_id: string, command: string): ChatEvent => ({ type: "permission_request", request_id, tool_name: "Bash", input: { command }, title: null });

let later = 0;
const now = Date.now;
Date.now = () => now() + later;
/** Time for the user to see what just came. */
const wait = () => void (later += 1000);

/** The conversation of `main`, whose workspace has the children that `asked` says wait, each on its request. */
async function conversation(render: (children: React.ReactNode) => Promise<void>, draft = "") {
  stackLines();
  const { client, useApp } = await import("@/state/app");
  const { drafts } = await import("@/lib/drafts");
  const { act } = await import("react");
  const { ChatConversation } = await import("./ChatPanel");
  const { VirtuosoMockContext } = await import("react-virtuoso");
  const asked: Record<string, ChatEvent> = {};
  const answers: unknown[] = [];
  const sent: string[] = [];
  /** Each message asked for, and what the next ones fail with. */
  const sends: { asked: SendParams[]; fails: Error | null } = { asked: [], fails: null };
  spyOn(client, "subscribe").mockImplementation(() => ({ lastSeq: null, close: () => {} }));
  spyOn(client, "call").mockImplementation((async (method: string, params: { workspace: string } & SendParams) => {
    if (method === "chat.respond") answers.push(params);
    if (method === "chat.send") {
      sends.asked.push(params);
      if (sends.fails) throw sends.fails;
      sent.push(params.text);
    }
    if (method === "workspace.wait") return { workspace: child(params.workspace), chats: [], last_text: null, timed_out: false, open_requests: [{ chat_id: `${params.workspace}-chat`, request: asked[params.workspace] } as OpenRequest] };
    if (method === "chat.list") return { chats: [] };
    if (method === "commands.list") return { commands: [] };
    if (method === "files.list") return [];
    return {};
  }) as never);
  drafts.setText("main", draft);
  useApp.setState({ workspaces: { ws: workspace("ws") }, chats: { main: chat }, selectedId: "ws" });
  let own: ChatEvent[] = [];
  let tasksBeside = false;
  const show = () => {
    const status = own.length > 0 ? "needs_input" : "idle";
    const view = own.reduce<ChatView>((read, event, i) => reduceChat(read, { seq: i + 1, ts: at, event: { scope: "chat", workspace_id: "ws", chat_id: "main", event } }), { ...emptyChatView, status });
    // The thread draws the rows that fit in its height, which this DOM does not know.
    return render(
      <VirtuosoMockContext.Provider value={{ viewportHeight: 900, itemHeight: 100 }}>
        <ChatConversation chat={{ ...chat, status }} view={view} readOnly={false} archived={false} tasksBeside={tasksBeside} />
      </VirtuosoMockContext.Provider>,
    );
  };
  const composer = () => document.querySelector<HTMLElement>('[data-testid="composer"]');
  const prompt = () => document.querySelector<HTMLElement>('[data-testid="question-prompt"]');
  await show();
  return {
    answers, sent, sends, composer, prompt, drafts, useApp,
    beside: (shown: boolean) => { tasksBeside = shown; return show(); },
    /** The chat's own agent asks. */
    ask: (...events: ChatEvent[]) => { own = events; return show(); },
    /** The children that wait now, each on its request. */
    children: (waiting: Record<string, ChatEvent>) => act(async () => {
      Object.assign(asked, waiting);
      useApp.setState({ workspaces: { ws: workspace("ws"), ...Object.fromEntries(Object.keys(waiting).map((id) => [id, child(id)])) } });
      await new Promise((resolve) => setTimeout(resolve, 10));
    }),
    type: (text: string) => act(async () => {
      const box = composer();
      const editor = box && EditorView.findFromDOM(box);
      editor?.focus();
      editor?.dispatch(editor.state.replaceSelection(text), { userEvent: "input.type" });
    }),
    press: async (key: string) => {
      const event = new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      await act(async () => void document.activeElement?.dispatchEvent(event as never));
      return event.defaultPrevented;
    },
    /** A press of the pointer on `target`, there on the screen. */
    click: (target: Element | null | undefined, [clientX, clientY] = [0, 0]) => act(async () => {
      for (const type of ["mousedown", "mouseup", "click"]) target?.dispatchEvent(new window.MouseEvent(type, { bubbles: true, cancelable: true, detail: 1, clientX, clientY }) as never);
    }),
  };
}

const answer = (id: string, text: string, option: string) => ({ chat: `${id}-chat`, request_id: `q-${id}`, response: { type: "answer", answers: { [text]: option } } });

domTest("a question that comes while the user writes a message takes none of its keys: it waits for a click, Tab or an arrow", file, async ({ render }) => {
  const { answers, children, composer, drafts, press, prompt, type } = await conversation(render);
  await type("Fix the ");
  expect(document.activeElement === composer()).toBe(true);
  const fees = { "the-fees": question("q-the-fees", "By country?") };
  await children({ promo: question("q-promo", "Both at once?"), ...fees });
  expect(!!composer()).toBe(false);
  // The caret was on its way to another line of the message.
  await press("ArrowDown");
  wait();
  for (const key of ["2", " ", "Enter", "j"]) await press(key);
  expect(answers).toEqual([]);
  expect(prompt()?.textContent).toContain("Your message is kept");
  expect(drafts.text("main")).toBe("Fix the ");
  await press("ArrowDown");
  await press("Enter");
  expect(answers).toEqual([answer("promo", "Both at once?", "No")]);
  // Answering now, they are not writing, though their message still waits: the next question takes its keys.
  await children(fees);
  expect(!!composer()).toBe(false);
  wait();
  await press("1");
  expect(answers[1]).toEqual(answer("the-fees", "By country?", "Yes"));
  expect(drafts.text("main")).toBe("Fix the ");
});

domTest("while the user writes, Escape gives their message back from a child's question, and leaves the chat's own one unanswered", file, async ({ render }) => {
  const { answers, ask, children, click, composer, drafts, press, prompt, type } = await conversation(render);
  await type("Fix the ");
  await children({ promo: question("q-promo", "Both at once?") });
  await press("Escape");
  expect([!!prompt(), !!composer(), document.activeElement === composer(), drafts.text("main")]).toEqual([false, true, true, "Fix the "]);
  await ask(question("q-main", "Which page?"));
  wait();
  // Escape there would decline it; let through, it would stop the agent.
  expect(await press("Escape")).toBe(true);
  expect(answers).toEqual([]);
  // A click on it is enough to turn to it.
  await click([...(prompt()?.querySelectorAll("div") ?? [])].find((line) => line.textContent === "Which page?"));
  await press("1");
  expect(answers).toEqual([{ chat: "main", request_id: "q-main", response: { type: "answer", answers: { "Which page?": "Yes" } } }]);
});

domTest("a question that interrupts a message is left backwards at once, and a digit answers it only once they are back in it", file, async ({ render, until }) => {
  const { answers, ask, press, prompt, type } = await conversation(render);
  const inIt = () => document.activeElement === prompt();
  await type("Fix the ");
  await ask(question("q-main", "Which page?"));
  wait();
  // Virtuoso removes the Top button once it measures the short thread. Shift+Tab
  // would otherwise land on it and lose focus as it disappears.
  await until(() => !document.querySelector('button[title^="The first message"]'));
  expect(inIt()).toBe(true);
  await pressTab(true);
  await press("1");
  expect([inIt(), answers]).toEqual([false, []]);
  await pressTab();
  expect(inIt()).toBe(true);
  await press("2");
  expect(answers).toEqual([{ chat: "main", request_id: "q-main", response: { type: "answer", answers: { "Which page?": "No" } } }]);
});

domTest("with nothing written the question takes the keyboard, but not the key pressed as it came", file, async ({ render }) => {
  const { answers, children, composer, press, prompt } = await conversation(render);
  expect(document.activeElement === composer()).toBe(true);
  await children({ promo: question("q-promo", "Both at once?") });
  expect(document.activeElement === prompt()).toBe(true);
  // The first key of a message begun at that very moment, then the rest of it.
  for (const key of ["2", " ", "t"]) await press(key);
  wait();
  for (const key of ["o", " ", "2"]) await press(key);
  expect(answers).toEqual([]);
  await press("Tab");
  await press("1");
  expect(answers).toEqual([answer("promo", "Both at once?", "Yes")]);
  await children({ fees: question("q-fees", "By country?") });
  wait();
  await press("1");
  expect(answers[1]).toEqual(answer("fees", "By country?", "Yes"));
});

domTest("a question in the place of another whose answer was being typed waits as well", file, async ({ render, fill }) => {
  const { answers, children, click, press, prompt } = await conversation(render);
  await children({ promo: question("q-promo", "Both at once?"), "the-fees": question("q-the-fees", "By country?") });
  wait();
  await click([...(prompt()?.querySelectorAll("span") ?? [])].find((span) => span.textContent === "Type something…"));
  await fill('[data-testid="question-other"]', "Only on orders over ");
  // The first one is withdrawn.
  await children({ "the-fees": question("q-the-fees", "By country?") });
  expect(prompt()?.textContent).toContain("By country?");
  wait();
  for (const key of ["2", "Enter"]) await press(key);
  expect(answers).toEqual([]);
  await click(prompt()?.querySelector('[data-option="No"]'));
  expect(answers).toEqual([answer("the-fees", "By country?", "No")]);
});

domTest("a double press on a child's Allow, in its parent's chat, does not reach the next child's", file, async ({ render }) => {
  const { answers, children, click } = await conversation(render);
  const allow = () => [...document.querySelectorAll('[data-testid="child-requests"] button')].find((button) => button.textContent === "Allow");
  await children({ promo: permission("p1", "make seed"), "the-fees": permission("p2", "rm -rf build") });
  wait();
  await click(allow());
  await children({ "the-fees": permission("p2", "rm -rf build") });
  await click(allow());
  expect(answers).toEqual([{ chat: "promo-chat", request_id: "p1", response: { type: "allow", always: false } }]);
  wait();
  await click(allow());
  expect(answers).toHaveLength(2);
});

domTest("a double press at the foot of the chat does not reach the request of the thread that comes down in its place", file, async ({ render }) => {
  const { act } = await import("react");
  const { answers, ask, children, click, prompt, sent, type } = await conversation(render);
  const allow = (n: number) => [...document.querySelectorAll<HTMLElement>('[data-testid="virtuoso-item-list"] button')].filter((button) => button.textContent === "Allow")[n];
  const allowed = (request_id: string) => ({ chat: "main", request_id, response: { type: "allow", always: false } });
  await type("Fix it");
  await ask(permission("p1", "rm -rf build"), permission("p2", "make deploy"));
  await children({ promo: question("q-promo", "Both at once?") });
  wait();
  await click(prompt()?.querySelector('[data-option="Yes"]'), [300, 700]);
  await children({});
  expect([answers.length, !!prompt(), !!allow(1)]).toEqual([1, false, true]);
  await click(allow(0), [304, 697]);
  expect(answers).toHaveLength(1);
  // Elsewhere it was aimed at, and the keyboard is where its focus is.
  await click(allow(0), [300, 500]);
  await act(async () => allow(1).click());
  expect(answers.slice(1)).toEqual([allowed("p1"), allowed("p2")]);
  // From one request of the thread to the next it is held alike, the composer never; nor is what takes its place let through.
  await click(allow(1), [300, 502]);
  await click(document.querySelector('[title^="Steer"]'), [300, 502]);
  await click(allow(0), [300, 502]);
  expect([answers.length, sent]).toEqual([3, ["Fix it"]]);
  wait();
  // Seen there it is answered, and a second press on it is its own.
  for (const _ of ["first", "second"]) await click(allow(1), [300, 502]);
  expect(answers).toHaveLength(5);
});

domTest("what comes above the composer waits to be seen before it takes a press, not the composer that it moves", file, async ({ render }) => {
  const { answers, children, click, sent, type } = await conversation(render);
  await type("Fix it");
  wait();
  await children({ promo: permission("p1", "make seed") });
  await click([...document.querySelectorAll('[data-testid="child-requests"] button')].find((button) => button.textContent === "Allow"));
  await click(document.querySelector('[title="Send (↵)"]'));
  expect([answers, sent]).toEqual([[], ["Fix it"]]);
});

domTest("a press meant for the composer does not answer the question that takes its place", file, async ({ render }) => {
  const { answers, ask, click, prompt } = await conversation(render);
  wait();
  await ask(question("q-main", "Which page?"));
  await click(prompt()?.querySelector('[data-option="No"]'));
  expect(answers).toEqual([]);
  wait();
  await click(prompt()?.querySelector('[data-option="No"]'));
  expect(answers).toHaveLength(1);
});

domTest("beside the Tasks view, which shows them, the children's requests leave the chat its composer; that view gone, they are back", file, async ({ render }) => {
  const { answers, beside, children, composer, press, prompt, type } = await conversation(render);
  await beside(true);
  await type("Fix the ");
  const box = composer();
  await children({ promo: question("q-promo", "Both at once?"), "the-fees": permission("p2", "rm -rf build") });
  wait();
  await press("2");
  expect([!!prompt(), !!document.querySelector('[data-testid="child-requests"]'), answers]).toEqual([false, false, []]);
  expect([composer() === box, document.activeElement === box]).toEqual([true, true]);
  await beside(false);
  expect(prompt()?.textContent).toContain("Both at once?");
  expect(document.querySelector('[data-testid="child-requests"]')?.textContent).toContain("rm -rf build");
});

domTest("a message whose answer was lost goes again as the same one, unless the user changed it; one refused, as another", file, async ({ render }) => {
  const { drafts, press, sends, type } = await conversation(render);
  const { useToasts } = await import("@/state/toasts");
  const { DISCONNECTED, RpcCallError } = await import("@/lib/rpc");
  const { ErrorCode } = await import("@chauffeur/protocol");
  const fails = (code: number, message: string) => (sends.fails = new RpcCallError("chat.send", { code, message }));
  const enter = async () => {
    await press("Enter");
    return sends.asked.at(-1)?.client_id;
  };
  await type("yes");
  fails(DISCONNECTED, "the connection to the daemon was lost");
  const first = await enter();
  expect(drafts.text("main")).toBe("yes");
  expect(useToasts.getState().toasts.at(-1)?.message).toContain("Your message is not confirmed");
  sends.fails = null;
  expect(await enter()).toBe(first);
  expect(drafts.text("main")).toBe("");
  // The same word, said later, is another message.
  await type("yes");
  const second = await enter();
  expect(second).not.toBe(first);

  // From a workspace on another machine, gone as it was sent; the user goes on writing.
  await type("fix it");
  fails(ErrorCode.UNAVAILABLE, "studio does not answer");
  const third = await enter();
  await type(", please");
  sends.fails = null;
  expect(await enter()).not.toBe(third);
  expect(sends.asked.at(-1)?.text).toBe("fix it, please");
  await type("and this");
  fails(ErrorCode.BAD_REQUEST, "too many files");
  const refused = await enter();
  expect(await enter()).not.toBe(refused);
});

domTest("a message that was not sent waits in its chat for the user who looks elsewhere", file, async ({ render }) => {
  const { drafts, press, type } = await conversation(render);
  const { act } = await import("react");
  const { client } = await import("@/state/app");
  const answer = Promise.withResolvers<never>();
  spyOn(client, "call").mockImplementation((async (method: string) => (method === "chat.send" ? answer.promise : {})) as never);
  await type("fix it");
  await press("Enter");
  expect(drafts.text("main")).toBe("");
  await render(null);
  await act(async () => answer.reject(new Error("refused")));
  expect(drafts.text("main")).toBe("fix it");
});

domTest("the Tasks view that a child's question opens by itself leaves the composer as it was, the user writing in it", file, async ({ render }) => {
  const { children, composer, drafts, type, useApp } = await conversation(render);
  const { boardDaemon } = await import("@/test/boardDaemon");
  const { TasksOpener, TasksProvider } = await import("../tasks/TasksProvider");
  const { ChatConversation } = await import("./ChatPanel");
  const { session } = await boardDaemon(async () => ({ steps: [], note: { text: "", version: 0 } }), undefined, (method, params) =>
    method === "workspace.wait" ? { workspace: child(params.workspace as string), chats: [], open_requests: [{ chat_id: "promo-chat", request: question("q-promo", "Both at once?") }] } : method === "chat.list" ? { chats: [] } : undefined);
  function Views() {
    const tasksBeside = useApp((s) => s.split.ws?.side === "tasks");
    return <><TasksOpener workspaceId="ws" room /><ChatConversation chat={chat} view={emptyChatView} readOnly={false} archived={false} tasksBeside={tasksBeside} /></>;
  }
  await render(<TasksProvider workspace={workspace("ws")} session={session}><Views /></TasksProvider>);
  await type("Fix the ");
  const box = composer();
  await children({ promo: question("q-promo", "Both at once?") });
  expect(useApp.getState().split.ws?.side).toBe("tasks");
  expect([composer() === box, document.activeElement === box, drafts.text("main")]).toEqual([true, true, "Fix the "]);
});

domTest("the tasks above the composer fold by the height of the chat, not of its foot", file, async ({ render }) => {
  await conversation(render);
  const { ChatConversation } = await import("./ChatPanel");
  const lines = window.Element.prototype.getBoundingClientRect;
  let height = 900;
  window.Element.prototype.getBoundingClientRect = function (this: never) {
    const box = lines.call(this) as DOMRect;
    return ((this as Element).hasAttribute("data-chat-column") ? { ...box, height } : box) as never;
  };
  const task = { taskId: "t1", kind: "subagent" as const, toolUseId: null, description: "Error messages", subagentType: null, background: true, parentTaskId: null, startedAt: at, lastTool: null, activity: null, summary: null, toolUses: null };
  const show = (key: string) => render(<ChatConversation key={key} chat={chat} view={{ ...emptyChatView, tasks: [task] }} readOnly={false} archived={false} />);
  const compact = () => document.querySelector('[data-testid="tasks"]')?.hasAttribute("data-compact");
  await show("tall");
  expect(compact()).toBe(false);
  height = 200;
  await show("short");
  expect(compact()).toBe(true);
});

/** The extension that has the Databases page, as the catalogue tells it. */
const database = [{ id: "database", name: "Database", version: "0.33.0", enabled: true, package: { desired_installed: true } }] as never;

domTest("“+” offers the last results of a database: one picked waits with the message as itself, and goes with it", file, async ({ render, click }) => {
  const { useApp } = await conversation(render);
  const { client } = await import("@/state/app");
  const { keepResult } = await import("@/state/results");
  const items = () => [...document.querySelectorAll<HTMLElement>("[data-popover] button")];
  const pick = async (label: string) => {
    const { act } = await import("react");
    await act(async () => items().find((one) => one.textContent!.includes(label))!.click());
  };
  const open = () => click('button[title="Add to chat"]');
  const labels = () => items().map((one) => one.textContent!.trim());
  await open();
  expect(labels()).toEqual(["Attach files…", "Add connector…"]);
  await open();
  const { act } = await import("react");
  await act(async () => useApp.setState({ extensions: database }));
  await open();
  await pick("Database result");
  expect(document.querySelector("[data-popover]")!.textContent).toContain("None yet");
  await pick("Ask a database");
  expect(useApp.getState().page).toBe("databases");

  await act(async () => { useApp.setState({ page: null }); keepResult({ ...result, title: "Orders without an address", tone: "attention", environment: "Staging", query: "select 2" }); keepResult(result); });
  await open();
  await pick("Database result");
  expect(labels()).toEqual([expect.stringContaining("Free shipping yesterdayProduction"), expect.stringContaining("Orders without an addressStaging"), "Ask a database…"]);
  await pick("Free shipping yesterday");
  const strip = () => document.querySelector('[data-testid="composer-images"]');
  expect(document.querySelector("[data-popover]")).toBeNull();
  expect(strip()!.textContent).toBe("Free shipping yesterdayProduction · 4 rows");
  await act(async () => [...document.querySelectorAll("button")].find((one) => one.textContent!.trim() === "Send")!.click());
  const [, sent] = (client.call as unknown as { mock: { calls: [string, { images: { name: string; media_type: string; data: string }[] }][] } }).mock.calls.find(([method]) => method === "chat.send")!;
  expect(sent.images.map(({ name, media_type }) => [name, media_type])).toEqual([["Free shipping yesterday.result", RESULT_TYPE]]);
  expect(JSON.parse(atob(sent.images[0].data)).rows).toEqual(result.rows);
  expect(strip()).toBeNull();
});

domTest("a message sent with a result shows its card: the first rows, the query on demand, and the page it came from", file, async ({ render, click, until }) => {
  const { ask, useApp } = await conversation(render);
  const { client } = await import("@/state/app");
  const { act } = await import("react");
  const reads: string[] = [];
  let content: unknown = { kind: "text", text: JSON.stringify(result) };
  spyOn(client, "call").mockImplementation((async (method: string, params: { path: string }) => {
    if (method !== "files.read") return method === "chat.list" ? { chats: [] } : method === "commands.list" ? { commands: [] } : [];
    reads.push(params.path);
    return content;
  }) as never);
  await act(async () => useApp.setState({ extensions: database }));
  const attached = (name: string, media_type: string) => ({ file: `0199-${name}`, name, media_type, size: 300, path: `/tmp/ws/.chauffeur/attachments/0199-${name}` });
  const message = (text: string, ...attachments: ReturnType<typeof attached>[]): ChatEvent => ({ type: "user_message", text, queued: false, attachments });
  const cards = () => [...document.querySelectorAll('[data-testid="result-card"]')];
  await ask(message("Start with France.", attached("free.result", RESULT_TYPE), attached("notes.txt", "text/plain")));
  await until(() => cards().length === 1);
  const [shown] = cards();
  expect(reads).toEqual([".chauffeur/attachments/0199-free.result"]);
  expect([...shown.querySelectorAll("tr")].map((row) => [...row.children].map((cell) => cell.textContent))).toEqual([["country", "orders"], ["France", "86"], ["Belgium", "19"], ["Spain", "NULL"]]);
  for (const said of ["Free shipping yesterday", "Production", "shop", "1 more row. The agent reads all 4."]) expect(shown.textContent).toContain(said);
  expect(shown.textContent).not.toContain("select country");
  await click('[data-testid="result-card"] button[aria-expanded="false"]');
  expect(shown.textContent).toContain("select country, count(*) from orders");
  // The other files and the text stay in the message's bubble.
  expect(document.body.textContent).toContain("notes.txt");
  expect(document.body.textContent).toContain("Start with France.");
  await click('[data-testid="open-result"]');
  expect(useApp.getState()).toMatchObject({ page: "databases", opened: { title: "Free shipping yesterday", origin: { connection: "c" } } });

  // What is no result is a file like another, and so is one that cannot be read.
  content = { kind: "text", text: "hello" };
  await ask(message("", attached("broken.result", RESULT_TYPE)));
  await until(() => document.body.textContent!.includes("broken.result"));
  expect(cards()).toHaveLength(0);
});

domTest("a result added to an open conversation appears and goes with the next message", file, async ({ render }) => {
  const { sends } = await conversation(render);
  const { act } = await import("react");
  const { addToChat, resultTo } = await import("@/state/results");
  await act(async () => {
    addToChat(result);
    await resultTo({ workspace: workspace("ws"), chat, at });
  });
  expect(document.querySelector('[data-testid="composer-images"]')?.textContent).toContain(result.title);
  const send = () => act(async () => [...document.querySelectorAll("button")].find((one) => one.textContent!.trim() === "Send")!.click());
  sends.fails = new Error("Send failed");
  await send();
  expect(sends.asked[0].images).toMatchObject([{ media_type: RESULT_TYPE }]);
  sends.fails = null;
  await send();
  expect(sends.asked[1].images).toEqual(sends.asked[0].images);
});

async function resultRow(render: (children: React.ReactNode) => Promise<void>, workspace: string, retry?: () => Promise<void>) {
  const { ChatHostContext, NO_HOST } = await import("./chatHost");
  const { ChatRowView, WorkspaceIdContext } = await import("./ChatItems");
  const { UndeliveredContext } = await import("./Undelivered");
  const attachment = { file: "same.result", name: "same.result", path: "same.result", media_type: RESULT_TYPE, size: 12 };
  await render(
    <ChatHostContext.Provider value={{ ...NO_HOST, readResult: async (id) => ({ ...result, title: id }) }}>
      <WorkspaceIdContext.Provider value={workspace}>
        <UndeliveredContext.Provider value={{ messages: new Map([["m", true]]), retry: retry ?? null }}>
          <ChatRowView last working={false} readOnly={false} respond={async () => {}}
            row={{ kind: "user", key: "m", ts: at, depth: 0, text: "", queued: false, attachments: [attachment], messageId: "m" }} />
        </UndeliveredContext.Provider>
      </WorkspaceIdContext.Provider>
    </ChatHostContext.Provider>,
  );
}

domTest("result files of the same name stay in their own workspaces", file, async ({ render }) => {
  await resultRow(render, "first workspace");
  expect(document.body.textContent).toContain("first workspace");
  await resultRow(render, "second workspace");
  expect(document.body.textContent).toContain("second workspace");
});

domTest("a result alone can be sent again when delivery is uncertain", file, async ({ render, click }) => {
  let retried = false;
  await resultRow(render, "ws", async () => { retried = true; });
  expect(document.body.textContent).toContain("maybe not received");
  await click('[data-testid="retry"]');
  expect(retried).toBe(true);
});
