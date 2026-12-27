// A child workspace's questions, permission requests and MCP confirmations, shown in its parent's
// chats too (docs/adr/child-questions-reach-the-parent.md). They are answered from here or from the
// child: the first answer wins, and the card then leaves both.

import type { RequestResponse } from "@chauffeur/protocol";
import { ArrowUpRight, MessageCircleQuestion } from "lucide-react";
import { useRef } from "react";
import type { ChildRequest } from "@/lib/childRequests";
import { workspaceName } from "@/lib/format";
import { selectChat, selectWorkspace } from "@/state/app";
import { answerRequest } from "@/state/childRequests";
import { useSteadyPresses } from "../useSteadyPresses";
import { RequestCard, WorkspaceIdContext, WorkspacePathContext } from "./ChatItems";

/** Answers a child's request on its own chat, for its card. */
export function respondTo(request: ChildRequest) {
  return async (_: string, response: RequestResponse) => {
    await answerRequest(request, response);
  };
}

function openChild(request: ChildRequest) {
  selectWorkspace(request.workspace.id);
  selectChat(request.workspace.id, request.chatId);
}

/**
 * Above the parent's composer: one line per child request, the child named with a link to its
 * chat. A permission request or MCP confirmation shows its card here; a question is answered in
 * place of the composer, as in the child, `onAnswer` bringing it back once set aside.
 */
export function ChildRequestsPanel({
  requests,
  shownQuestion,
  onAnswer,
}: {
  requests: ChildRequest[];
  /** The child question shown in place of the composer, if any. */
  shownQuestion: string | null;
  onAnswer: (requestId: string) => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const steady = useSteadyPresses(root);
  return (
    <div ref={root} {...steady} className="mx-auto max-h-[45vh] w-full max-w-[860px] overflow-y-auto px-5 pb-1" data-testid="child-requests">
      {requests.map((request) => (
        <ChildRequestRow
          key={`${request.chatId}:${request.item.requestId}`}
          request={request}
          shown={shownQuestion === request.item.requestId}
          onAnswer={onAnswer}
        />
      ))}
    </div>
  );
}

function ChildRequestRow({ request, shown, onAnswer }: { request: ChildRequest; shown: boolean; onAnswer: (requestId: string) => void }) {
  const item = request.item;
  const name = workspaceName(request.workspace);
  const respond = respondTo(request);
  const what = item.kind === "question" ? "asks you" : item.kind === "permission" ? "asks your permission" : "asks you to confirm";
  return (
    <div className="my-1" data-testid="child-request" data-child={request.workspace.id}>
      <div className="flex min-w-0 items-center gap-2 text-[12px]">
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-attention" />
        <span className="min-w-0 truncate text-muted">
          <span className="font-medium text-fg">{name}</span> {what}
          {item.kind === "question" && item.questions[0] ? `: ${item.questions[0].question}` : ""}
        </span>
        {item.kind === "question" && !shown && (
          <button className="flex shrink-0 items-center gap-1 text-accent hover:underline" onClick={() => onAnswer(item.requestId)}>
            <MessageCircleQuestion size={12} /> Answer
          </button>
        )}
        <button
          className="ml-auto flex shrink-0 items-center gap-0.5 text-accent hover:underline"
          onClick={() => openChild(request)}
          title={`Open ${name}`}
        >
          Open in {name.length > 24 ? `${name.slice(0, 23)}…` : name} <ArrowUpRight size={12} />
        </button>
      </div>
      {item.kind !== "question" && (
        <WorkspaceIdContext.Provider value={request.workspace.id}>
          <WorkspacePathContext.Provider value={request.workspace.path}>
            <RequestCard item={item} readOnly={false} respond={respond} />
          </WorkspacePathContext.Provider>
        </WorkspaceIdContext.Provider>
      )}
    </div>
  );
}
