// The item of the Inbox shown beside the list: its conversation, to read what led there and
// answer, or what there is to know before opening it.

import { ArrowUpRight, ClipboardCheck } from "lucide-react";
import { type ReactNode, useLayoutEffect } from "react";
import { emptyChatView, openRequests, withOpenRequests } from "@/lib/chat";
import { relativeTime, workspaceRepos } from "@/lib/format";
import type { WorkspaceInfo } from "@chauffeur/protocol";
import { type ChatInboxItem, type InboxItem, minutesText, type ProposalItem } from "@/lib/inbox";
import { AGENT_NAMES } from "@/lib/models";
import { isOpen } from "@/lib/reviewSubjects";
import { useApp } from "@/state/app";
import { CatalogContext, useWorkspaceCatalog } from "@/state/catalog";
import { itemName, openItem } from "@/state/inbox";
import { useWorkspaceSelector, useWorkspaceSession } from "@/state/session";
import { AgentIcon } from "../AgentIcon";
import { AutoFocusContext } from "../chat/autoFocus";
import { ChatConversation } from "../chat/ChatPanel";
import { Proposal } from "../Proposal";
import { Button, cx, EmptyState } from "../ui";

type Shown = {
  /** False while the selection only passes by: nothing of the conversation is loaded. */
  ready: boolean;
  /** Whether where it is answered takes the keyboard as it appears. */
  autoFocus: boolean;
  /** The permission the conversation shows and waits for alone, null when there is none such. */
  onAsked: (request: string | null) => void;
  /** Asks when the item comes back, under the button pressed. */
  onLater: (button: HTMLElement) => void;
};

export function InboxDetail({ item, ready, autoFocus, onAsked, onLater }: { item: InboxItem } & Shown) {
  return (
    <>
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-line pr-2 pl-4">
        <h2 className="min-w-0 flex-1 truncate text-[13px] font-medium text-fg">{itemName(item)}</h2>
        <Button size="sm" variant="ghost" onClick={() => openItem(item)}>
          <ArrowUpRight size={12} /> {OPENS[item.kind]}
        </Button>
      </div>
      {!("workspace" in item || item.kind === "proposal") ? (
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          <Brief item={item} />
        </div>
      ) : (
        <AutoFocusContext.Provider value={autoFocus}>
          {item.kind === "proposal" ? (
            <Proposed key={item.key} item={item} ready={ready} onAsked={onAsked} onLater={onLater} />
          ) : (
            ready && <Conversation known={item.workspace} chatId={item.chat} onAsked={onAsked} />
          )}
        </AutoFocusContext.Provider>
      )}
    </>
  );
}

const OPENS: Record<InboxItem["kind"], string> = {
  request: "Open workspace",
  failed: "Open workspace",
  finished: "Open workspace",
  reminder: "Open workspace",
  routine: "Open automation",
  proposal: "Open automation",
  review: "Open the review",
  mention: "Open the thread",
};

/** What a run proposes, and its conversation under it, to ask it why. */
function Proposed({ item, ready, onAsked, onLater }: { item: ProposalItem } & Omit<Shown, "autoFocus">) {
  const workspace = useApp((s) => s.workspaces[item.routine.workspace_id]);
  // The user may have closed its tab: the proposal is still theirs to answer.
  const talks = useApp((s) => s.chats[item.proposal.chat_id]?.closed === false);
  return (
    <>
      <div className={cx("overflow-y-auto p-4", ready && workspace && talks ? "max-h-[62%] shrink-0 border-b border-line" : "min-h-0 flex-1")}>
        <Proposal routine={item.routine} proposal={item.proposal} onLater={onLater} />
      </div>
      {ready && workspace && talks && <Conversation known={workspace} chatId={item.proposal.chat_id} onAsked={onAsked} />}
    </>
  );
}

/** `known` is the workspace as the item was made with; `chatId` null until its chats are read. */
function Conversation({ known, chatId, onAsked }: { known: WorkspaceInfo; chatId: string | null; onAsked: Shown["onAsked"] }) {
  const workspace = useApp((s) => s.workspaces[known.id]) ?? known;
  const session = useWorkspaceSession(workspace.id);
  const catalog = useWorkspaceCatalog(workspace);
  const chat = useApp((s) => (chatId ? s.chats[chatId] : undefined));
  const view = useWorkspaceSelector(session, (s) => (chatId ? s.chats[chatId] : undefined)) ?? emptyChatView;
  const replayed = useWorkspaceSelector(session, (s) => s.live);
  const partial = useWorkspaceSelector(session, (s) => s.partial);
  const relay = useWorkspaceSelector(session, (s) => s.relay);
  const unreachable = !!workspace.moved_to && relay?.connected === false;
  // Not while the conversation loads, nor where no answer would arrive: nothing is read there yet.
  const requests = replayed && chat && !unreachable ? openRequests(withOpenRequests(view, chat.open_requests)) : [];
  const asked = requests.length === 1 && requests[0].kind === "permission" ? requests[0].requestId : null;
  useLayoutEffect(() => {
    onAsked(asked);
    return () => onAsked(null);
  }, [asked, onAsked]);
  if (!chat) return <EmptyState title="Loading…" />;
  return (
    <CatalogContext.Provider value={catalog}>
      <div className="flex shrink-0 items-center gap-1.5 px-4 py-2.5 text-[12px] text-muted">
        <AgentIcon agent={chat.agent} size={13} />
        <span className="min-w-0 truncate">
          {[AGENT_NAMES[chat.agent], workspaceRepos(workspace).join(", "), chat.last_activity_at && relativeTime(chat.last_activity_at)].filter(Boolean).join(" · ")}
        </span>
      </div>
      <div className="flex min-h-0 flex-1 flex-col">
        <ChatConversation chat={chat} view={view} readOnly={unreachable} archived={false} explore={workspace.explore} loading={!replayed} partial={partial} />
      </div>
    </CatalogContext.Provider>
  );
}

/** An item that is no conversation: enough to know whether to open it now. */
function Brief({ item }: { item: Exclude<InboxItem, ChatInboxItem | ProposalItem> }): ReactNode {
  const subjects = useApp((s) => s.reviews?.subjects);
  if (item.kind === "mention") {
    return (
      <>
        <p className="text-[12px] text-muted">
          In {item.mention.share_title}, {relativeTime(item.at)}
        </p>
        <p className="mt-2 text-[13px] whitespace-pre-wrap text-fg selectable">{item.mention.text}</p>
      </>
    );
  }
  if (item.kind === "routine") {
    return (
      <>
        <p className="text-[13px] text-fg">This automation could not start.</p>
        <p className="mt-2 text-[12.5px] text-muted selectable">{item.routine.error}</p>
      </>
    );
  }
  const open = (subjects ?? []).filter(isOpen);
  return (
    <>
      <p className="text-[13px] text-fg">
        {item.open === 1 ? "1 proposal waits" : `${item.open} proposals wait`} for your decision: about {minutesText(item.minutes)} a week to gain.
      </p>
      <ul className="mt-3 overflow-hidden rounded-lg border border-line bg-panel">
        {open.map((subject) => (
          <li key={subject.id} className="border-b border-line px-3 py-2 last:border-b-0">
            <span className="block text-[13px] text-fg">{subject.title}</span>
            <span className="block text-[12px] text-muted">About {minutesText(subject.weight.value)} a week</span>
          </li>
        ))}
      </ul>
      <Button variant="primary" className="mt-3" onClick={() => openItem(item)}>
        <ClipboardCheck size={13} /> Decide
      </Button>
    </>
  );
}
