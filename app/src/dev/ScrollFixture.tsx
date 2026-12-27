// Development-only stress fixture. No daemon, workspace data or agent is used.
import type { ChatEvent, ChatInfo, EventEnvelope, OpenRequest, Question, WorkspaceInfo } from "@chauffeur/protocol";
import { useEffect, useMemo, useState } from "react";
import { client, useApp } from "@/state/app";
import { ChatConversation } from "@/components/chat/ChatPanel";
import { buildChatView, emptyChatView, reduceChat, type TaskView } from "@/lib/chat";

const params = new URLSearchParams(location.search);
const count = Math.max(1, Number(params.get("count") ?? 100));
const paragraphs = Math.max(1, Number(params.get("paragraphs") ?? 1));
const tall = params.get("tall") ?? "none";
const chat: ChatInfo = {
  id: "scroll", workspace_id: "fixture", agent: "claude", model: "opus", effort: null,
  fast: false, ultracode: false, permission_mode: "default", title: "Scroll audit", status: "idle",
  agent_session_id: null, created_at: "2026-11-14T00:00:00Z", running_tasks: 0,
  closed: false, last_activity_at: null, mcp_servers: [], kind: "chat",
};
let seq = 0;
const envelope = (event: ChatEvent): EventEnvelope => ({
  seq: ++seq, ts: "2026-11-14T00:00:00Z",
  event: { scope: "chat", workspace_id: chat.workspace_id, chat_id: chat.id, event },
});
const paragraph = "A paragraph with enough text to wrap across several lines when the window is narrow. The reader must be able to reach every part of this message, including its last line.";

// `foot`: a chat the user can write in, on short messages and a permission to give; what shows under its messages
// comes and goes: a child workspace's requests, the chat's own question, its tasks.
const foot = params.has("foot") || params.has("subagent");
const question = (text: string, header: string, ...labels: string[]): Question => ({ question: text, header, multi_select: false, options: labels.map((label) => ({ label, description: "" })) });
const markets = ["France", "Spain", "Italy", "Germany", "Belgium", "Portugal", "Austria", "Ireland", "Poland"];
const asked: Record<string, OpenRequest["request"]> = {
  market: { type: "question", request_id: "market", questions: [question("Which market first?", "", ...markets)] },
  currency: { type: "question", request_id: "currency", questions: [question("Which market last?", "", ...markets)] },
  seed: { type: "permission_request", request_id: "seed", tool_name: "Bash", input: { command: "make seed-orders" }, title: null },
};
const child = (id: string) => ({
  id, slug: id, title: id, path: `/tmp/${id}`, branch: id, parent_id: chat.workspace_id, state: "ready", activity: "needs_input", tickets: [], worktrees: [], created_at: `2026-11-14T00:00:0${Object.keys(asked).indexOf(id)}Z`,
}) as unknown as WorkspaceInfo;
const task = (taskId: string, description: string): TaskView => ({ taskId, kind: "subagent", toolUseId: null, description, subagentType: null, background: true, parentTaskId: null, startedAt: "2026-11-14T00:00:00Z", lastTool: null, activity: null, summary: null, toolUses: null });
if (foot) {
  client.subscribe = () => ({ lastSeq: null, close: () => {} });
  client.call = (async (method: string, { workspace }: { workspace: string }) => {
    if (method === "workspace.wait") return { workspace: child(workspace), chats: [], last_text: null, timed_out: false, open_requests: [{ chat_id: `${workspace}-chat`, request: asked[workspace] }] };
    if (method === "chat.list") return { chats: [] };
    if (method === "commands.list") return { commands: [] };
    // Read from its transcript, a moment after the panel opens.
    if (method === "chat.subagent_messages") return new Promise((resolve) => setTimeout(() => resolve({ found: true, agent_id: "t1", events: work(null) } as never), Number(params.get("delay") ?? 60)));
    return method === "files.list" ? [] : new Promise(() => {});
  }) as typeof client.call;
}
/** What a subagent did: a text, then a few tool calls, `count` times. */
const work = (parent_tool_use_id: string | null): ChatEvent[] => Array.from({ length: count }, (_, i): ChatEvent[] => [
  { type: "assistant_text", message_id: `sub-${i}`, text: `Part ${i} read.\n\n${paragraph}`, parent_tool_use_id },
  ...[0, 1, 2].flatMap((n): ChatEvent[] => [
    { type: "tool_call", tool_use_id: `sub-${i}-${n}`, name: "Bash", input: { command: `grep -n total src/${i}/${n}.ts` }, parent_tool_use_id },
    { type: "tool_result", tool_use_id: `sub-${i}-${n}`, output: "12: total", is_error: false },
  ]),
]).flat();
// `subagent`: one that runs since before the app opened: the chat only saw the end of its work, its transcript holds all.
const subagentEvents: ChatEvent[] = [
  { type: "user_message", text: "Build the sidebar.", queued: false },
  { type: "tool_call", tool_use_id: "agent", name: "Agent", input: { description: "Build the folded sidebar", prompt: paragraph.repeat(4), subagent_type: "general-purpose" }, parent_tool_use_id: null },
  { type: "task_started", task_id: "t1", kind: "subagent", description: "Build the folded sidebar", subagent_type: "general-purpose", tool_use_id: "agent", background: true, parent_task_id: null } as ChatEvent,
  ...work("agent").slice(-7 * Math.ceil(count / 3)),
];
const footEvents = [
  envelope({ type: "user_message", text: "Deploy to staging.", queued: false }),
  ...Array.from({ length: count }, (_, i) => envelope({ type: "assistant_text", message_id: `answer-${i}`, text: `Check ${i} passed.`, parent_tool_use_id: null })),
  envelope({ type: "permission_request", request_id: "deploy", tool_name: "Bash", input: { command: "make deploy ENV=staging" }, title: "Deploy to staging?" }),
];

const events = foot ? footEvents : Array.from({ length: count }, (_, i) => {
  const n = tall === "all" || (tall === "first" && i === 0) || (tall === "last" && i === count - 1) ? paragraphs : 1 + i % 3;
  const delayed = i === count - 1 && params.has("late")
    ? "\n\n![Delayed audit image](https://scroll-fixture.invalid/image.svg)\n\n```mermaid\nflowchart TD\n A[Start] --> B[Measure the content] --> C[Keep the last line visible]\n```\n\n| Column | Value |\n|---|---|\n| Content | Text that wraps as the viewport changes |"
    : "";
  return [
    envelope({ type: "user_message", text: `Prompt ${i}. ${params.has("user-tall") && i === 0 ? Array.from({ length: paragraphs }, () => paragraph).join("\n\n") : "Explain this part."}`, queued: false }),
    envelope({ type: "assistant_text", message_id: `answer-${i}`, text: `Answer ${i}.\n\n${Array.from({ length: n }, (_, j) => `Section ${j}. ${paragraph}`).join("\n\n")}${delayed}\n\nEND-OF-ANSWER-${i}.`, parent_tool_use_id: null }),
  ];
}).flat();

// Build each independent exchange separately so this fixture measures scrolling, rather than
// the event replay reducer's repeated array copies for very large synthetic histories.
function fixtureView(source: EventEnvelope[]) {
  return { ...emptyChatView, items: source.flatMap(event => buildChatView([event]).items), lastSeq: source.at(-1)?.seq ?? 0 };
}

export function ScrollFixture() {
  const [partial, setPartial] = useState(params.has("partial"));
  const initial = useMemo(() => params.has("subagent") ? buildChatView(subagentEvents.map(envelope)) : fixtureView(partial ? events.slice(-30) : events), []);
  const [view, setView] = useState(initial);
  const [streaming, setStreaming] = useState(false);
  const [narrow, setNarrow] = useState(false);
  const [tasks, setTasks] = useState<TaskView[]>([]);
  const [mounted, setMounted] = useState(0);
  const toggleChild = (id: string) => useApp.setState(({ workspaces: { [id]: shown, ...others } }) => ({ workspaces: shown ? others : { ...others, [id]: child(id) } }));
  useEffect(() => {
    if (!streaming) return;
    const timer = setInterval(() => setView(current => reduceChat(current, envelope({
      type: "text_delta", message_id: `answer-${count - 1}`, text: `\n\n${paragraph}`,
    }))), 100);
    return () => clearInterval(timer);
  }, [streaming]);
  return <div className="flex h-full flex-col">
    <div className="flex shrink-0 gap-3 p-2 text-[12px]">
      <button data-testid="audit-stream" onClick={() => setStreaming(!streaming)}>Stream {streaming ? "on" : "off"}</button>
      <button data-testid="audit-history" onClick={() => { setView(fixtureView(events)); setPartial(false); }}>Load history</button>
      <button data-testid="audit-resize" onClick={() => setNarrow(!narrow)}>Resize</button>
      <button data-testid="audit-global-find" onClick={() => {
        const index = Math.floor(count / 2);
        const target = events.find(e => e.event.scope === "chat" && e.event.event.type === "assistant_text" && e.event.event.message_id === `answer-${index}`);
        if (target?.seq != null) useApp.setState({ searchTarget: { chat: chat.id, seq: target.seq, word: `END-OF-ANSWER-${index}.` } });
      }}>Global result</button>
      <button data-testid="audit-shrink" onClick={() => setView(current => reduceChat(current, envelope({ type: "assistant_text", message_id: `answer-${count - 1}`, text: `Short answer.\n\nEND-OF-ANSWER-${count - 1}.`, parent_tool_use_id: null })))}>Shrink</button>
      <button data-testid="audit-append" onClick={() => setView(current => reduceChat(current, envelope({ type: "assistant_text", message_id: `append-${seq}`, text: "Appended answer.\n\nEND-OF-APPEND", parent_tool_use_id: null })))}>Append</button>
      {foot && <>
        {Object.keys(asked).map((id) => <button key={id} data-testid={`audit-child-${id}`} onClick={() => toggleChild(id)}>{id}</button>)}
        <button data-testid="audit-own" onClick={() => setView(current => reduceChat(current, envelope(current.items.some((item) => item.kind === "question" && item.state === "open")
          ? { type: "request_resolved", request_id: `own-${current.items.length}`, outcome: "answered" }
          : { type: "question", request_id: `own-${current.items.length + 1}`, questions: [question("Which cards?", "Cards", "Visa", "Amex"), question("Refunds too?", "Refunds", "Yes", "No")] })))}>Own question</button>
        <button data-testid="audit-tasks" onClick={() => setTasks(tasks.length ? [] : [task("t1", "Error messages to translate"), task("t2", "Security review")])}>Tasks</button>
        <button data-testid="audit-subagent-more" onClick={() => setView(current => reduceChat(current, envelope({ type: "assistant_text", message_id: `more-${seq}`, text: paragraph, parent_tool_use_id: "agent" })))}>More</button>
        <button data-testid="audit-remount" onClick={() => setMounted(mounted + 1)}>Come back</button>
      </>}
    </div>
    <div className="flex min-h-0 flex-1 flex-col" style={{ width: narrow ? 420 : "100%" }}>
      <ChatConversation key={mounted} chat={foot ? { ...chat, status: "needs_input" } : chat} view={foot ? { ...view, status: "needs_input", working: true, ...(params.has("subagent") ? {} : { tasks }) } : view} readOnly={!foot} archived={false} partial={partial} />
    </div>
  </div>;
}
