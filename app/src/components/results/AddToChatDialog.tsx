import { MessageSquarePlus } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { chatLabel } from "@/lib/chatTabs";
import { relativeTime, workspaceName } from "@/lib/format";
import { chatTargets, type ResultCard } from "@/lib/resultCard";
import { chatsOf, loadChats, shownChatOf, useApp } from "@/state/app";
import { addToChat, resultTo, useResults } from "@/state/results";
import { cx, inputClass, Modal, searchFieldProps, StatusDot } from "../ui";

/** Which conversation the result an extension hands over goes to ("Add to chat", docs/adr/extension-pages.md). */
export function AddToChatDialog() {
  const card = useResults((s) => s.adding);
  return card && <ChatChoice card={card} />;
}

function ChatChoice({ card }: { card: ResultCard }) {
  const workspaces = useApp((s) => s.workspaces);
  const chats = useApp((s) => s.chats);
  const behind = useApp((s) => (s.selectedId ? (shownChatOf(s, s.selectedId)?.id ?? null) : null));
  /** The workspaces whose conversations were read: before that, one would look as if it had none. */
  const [read, setRead] = useState<ReadonlySet<string>>(new Set());
  const requested = useRef(new Set<string>());
  useEffect(() => {
    for (const { id, state } of Object.values(workspaces)) {
      if (state !== "ready" || requested.current.has(id)) continue;
      requested.current.add(id);
      void loadChats(id).then(() => setRead((all) => new Set(all).add(id)));
    }
  }, [workspaces]);

  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const all = useMemo(
    () =>
      chatTargets(Object.values(workspaces).filter(({ id }) => read.has(id)), Object.values(chats), behind).map((target) => ({
        ...target,
        name: workspaceName(target.workspace),
        label: target.chat ? chatLabel(target.chat, chatsOf(chats, target.workspace.id)) : "New chat",
      })),
    [workspaces, chats, behind, read],
  );
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = all.filter(({ name, label }) => words.every((word) => `${name} ${label}`.toLowerCase().includes(word)));
  const active = Math.min(index, shown.length - 1);
  const reading = Object.values(workspaces).some(({ id, state }) => state === "ready" && !read.has(id));
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const onKeyDown = (event: React.KeyboardEvent) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (step) setIndex(Math.max(0, Math.min(active + step, shown.length - 1)));
    else if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      if (shown[active]) void resultTo(shown[active]);
    } else return;
    event.preventDefault();
  };

  return (
    <Modal open onClose={() => addToChat(null)} title="Add to a chat" width={460} footer={<span className="mr-auto text-[12px] text-muted">It waits in the chat's composer: its agent reads it once you send.</span>}>
      <p className="mb-2 truncate text-[12.5px] text-muted">
        {card.title} <span className="text-faint">· {card.environment}</span>
      </p>
      <input
        autoFocus
        {...searchFieldProps}
        role="combobox"
        aria-expanded
        aria-controls="add-to-chat-options"
        aria-activedescendant={shown[active] && `add-to-chat-${active}`}
        aria-label="Search the conversations"
        placeholder="Which conversation?"
        className={inputClass}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setIndex(0);
        }}
        onKeyDown={onKeyDown}
      />
      <div ref={list} id="add-to-chat-options" role="listbox" aria-label="Conversations" className="mt-2 max-h-[300px] min-h-[120px] overflow-y-auto">
        {shown.length === 0 && (
          <p className="px-2 py-1.5 text-[12px] text-faint">
            {reading ? "Reading your conversations…" : all.length > 0 ? "No conversation matches." : "No workspace to add it to: create one first."}
          </p>
        )}
        {shown.map((target, at) => (
          <div
            key={target.chat?.id ?? target.workspace.id}
            id={`add-to-chat-${at}`}
            role="option"
            aria-selected={at === active}
            // The search keeps the keyboard.
            onMouseDown={(event) => event.preventDefault()}
            onMouseMove={() => active !== at && setIndex(at)}
            onClick={() => void resultTo(target)}
            className={cx("flex h-8 cursor-default items-center gap-2 rounded-md px-2 text-[12.5px]", at === active && "bg-hover")}
          >
            <StatusDot workspace={target.workspace} />
            <span className="max-w-[55%] shrink-0 truncate text-fg">{target.name}</span>
            <span className="flex min-w-0 flex-1 items-center gap-1 truncate text-muted">
              {!target.chat && <MessageSquarePlus size={12} className="shrink-0" />}
              {target.label}
            </span>
            {target.chat && <span className="shrink-0 text-[11px] text-faint">{relativeTime(target.at)}</span>}
          </div>
        ))}
      </div>
    </Modal>
  );
}
