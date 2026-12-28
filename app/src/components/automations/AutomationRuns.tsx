// An automation's runs: those that wait for the user first, answered on the spot with the chat's
// own cards, then the others, a line each, which opens its conversation.

import type { ChatInfo, RoutineInfo, RoutineRun, RoutineRunState, WorkspaceInfo } from "@chauffeur/protocol";
import { ArrowUpRight, ChevronRight, MessageCircleQuestion } from "lucide-react";
import { type ReactNode, useState } from "react";
import { nextTry, runText, waitingToGoOn } from "@/lib/automations";
import { opening } from "@/lib/bannerText";
import { emptyChatView, openRequests, type QuestionItem, withOpenRequests } from "@/lib/chat";
import { formatDuration } from "@/lib/format";
import { dayText } from "@/lib/routines";
import { openConversation } from "@/state/automations";
import { answerIn } from "@/state/childRequests";
import { useWorkspaceSelector, type WorkspaceSession } from "@/state/session";
import { AutoFocusContext } from "../chat/autoFocus";
import { ChatHostContext } from "../chat/chatHost";
import { RequestCard, type Respond, WorkspaceIdContext, WorkspacePathContext } from "../chat/ChatItems";
import { QuestionPrompt } from "../chat/QuestionPrompt";
import { useAppChatHost } from "../chat/useAppChatHost";
import { Button, cx, Spinner } from "../ui";
import { RunIcon } from "./common";
import { RunAgainButton } from "./RunAgain";
import { type HistoryLoad, ReadError } from "./routineHistory";

export type ShownRun = { run: RoutineRun; chat: ChatInfo | undefined; state: RoutineRunState };

/** Runs shown at first, and how many more each time the older ones are asked for. */
const RECENT = 8;
const OLDER = 30;

export function AutomationRuns({
  routine,
  workspace,
  session,
  runs,
  load: { history, error, retry },
}: {
  routine: RoutineInfo;
  workspace: WorkspaceInfo;
  session: WorkspaceSession;
  runs: ShownRun[];
  load: HistoryLoad;
}) {
  const [count, setCount] = useState(RECENT);
  const failure = error || history?.runs_error;
  const now = new Date();
  if (failure) return <ReadError label="the runs" error={failure} retry={retry} />;
  if (!history) {
    return (
      <p role="status" className="flex items-center gap-2 text-[12px] text-muted">
        <Spinner /> Loading the runs…
      </p>
    );
  }
  if (runs.length === 0) return <p className="text-[12.5px] text-muted">No run yet: run it by hand, then say below what was wrong.</p>;
  const others = runs.filter(({ state }) => state !== "waits");
  return (
    <>
      {runs.map((shown) => shown.state === "waits" && <WaitingRun key={shown.run.chat_id} routine={routine} workspace={workspace} session={session} now={now} {...shown} />)}
      {others.length > 0 && (
        <ul className="overflow-hidden rounded-lg border border-line bg-panel">
          {others.slice(0, count).map(({ run, chat, state }) => {
            const stopped = waitingToGoOn(run, chat);
            const more = nextTry(run, now) ?? run.fallback;
            return (
            <li key={run.chat_id} className="border-b border-line first:rounded-t-[7px] last:rounded-b-[7px] last:border-b-0">
              <button
                type="button"
                disabled={state === "deleted"}
                onClick={() => void openConversation(routine, run.chat_id, run.closed)}
                className="flex min-h-10 w-full items-center gap-2.5 rounded-[inherit] px-3.5 text-left hover:bg-hover focus-visible:-outline-offset-1 disabled:opacity-60"
                data-testid="run"
              >
                <span className="w-[122px] shrink-0 text-[12px] text-muted">{dayText(run.started_at, now)}</span>
                <RunIcon state={state} size={14} />
                <span className="min-w-0 flex-1 py-1.5">
                  {/* What stops the automation is read in full. */}
                  <span className={cx("block text-fg", state === "blocked" && run.chat_id === routine.last_run?.chat_id ? "wrap-anywhere" : "truncate")}>{runText(run, state, run.last_text, chat?.last_turn_error)}</span>
                  {more && <span className="block truncate text-[12px] text-muted" title={more}>{more}</span>}
                </span>
                <span className="shrink-0 text-[11.5px] text-faint">
                  {run.trigger === "manual" && "by hand · "}v{run.version}
                </span>
                <ChevronRight size={14} className="shrink-0 text-faint" />
              </button>
              {stopped && (
                <div className="flex items-center gap-3 pr-3.5 pb-2.5 pl-[170px] text-[12px] text-muted" data-testid="stopped-run">
                  <span className="min-w-0 flex-1">{stopped.why}</span>
                  <RunAgainButton routine={routine} chat={run.chat_id} next={stopped.next} />
                </div>
              )}
            </li>
            );
          })}
        </ul>
      )}
      {others.length > count && (
        <button type="button" onClick={() => setCount(count + OLDER)} className="mt-1.5 h-6 text-[12.5px] font-medium text-muted hover:text-fg hover:underline" data-testid="older-runs">
          Show older runs
        </button>
      )}
    </>
  );
}

function WaitingRun({
  routine,
  workspace,
  session,
  now,
  run,
  chat,
}: { routine: RoutineInfo; workspace: WorkspaceInfo; session: WorkspaceSession; now: Date } & ShownRun) {
  const view = useWorkspaceSelector(session, (s) => s.chats[run.chat_id]) ?? emptyChatView;
  const replayed = useWorkspaceSelector(session, (s) => s.live);
  const relay = useWorkspaceSelector(session, (s) => s.relay);
  const unreachable = !!workspace.moved_to && relay?.connected === false;
  // Read in part, the conversation would still ask what was answered since.
  const requests = unreachable || !replayed ? [] : openRequests(withOpenRequests(view, chat?.open_requests));
  const respond: Respond = async (requestId, response) => void (await answerIn(run.chat_id, requestId, response));
  const open = () => void openConversation(routine, run.chat_id, run.closed);
  const said = opening(run.last_text ?? "");
  const lasted = chat?.last_activity_at ? Date.parse(chat.last_activity_at) - Date.parse(run.started_at) : 0;
  return (
    <section aria-label="Waits for your answer" className="mb-3 rounded-lg border border-attention/40 bg-attention/[0.06] p-3.5" data-testid="waiting-run">
      <div className="flex items-center gap-2">
        <h3 className="font-semibold text-fg">{dayText(run.started_at, now)}</h3>
        <span className="flex items-center gap-1.5 text-[12px] font-semibold text-attention">
          <MessageCircleQuestion size={14} /> Waits for your answer
        </span>
        <span className="ml-auto text-[12px] text-faint" title="How long it ran before it asked">
          {lasted > 0 && formatDuration(lasted)}
        </span>
        <Button size="sm" variant="ghost" onClick={open} title="Read what led there">
          <ArrowUpRight size={12} /> Open
        </Button>
      </div>
      {run.fallback && <p className="mt-1.5 text-[12px] text-muted">{run.fallback}</p>}
      {said && <p className="mt-1.5 text-muted selectable">{said}</p>}
      <Cards workspace={workspace}>
        {requests.map((item) =>
          item.kind === "question" ? (
            <Question key={item.requestId} item={item} respond={respond} onReplyInChat={open} />
          ) : (
            <RequestCard key={item.requestId} item={item} readOnly={false} respond={respond} />
          ),
        )}
      </Cards>
      {requests.length === 0 && (
        <p className="mt-2 flex items-center gap-2 text-[12px] text-muted">{replayed || unreachable ? "Open its conversation to answer." : <><Spinner /> Loading what it asks…</>}</p>
      )}
    </section>
  );
}

/** What the chat's cards need around them, away from the chat; none takes the keyboard as it appears. */
function Cards({ workspace, children }: { workspace: WorkspaceInfo; children: ReactNode }) {
  return (
    <ChatHostContext.Provider value={useAppChatHost()}>
      <WorkspaceIdContext.Provider value={workspace.id}>
        <WorkspacePathContext.Provider value={workspace.path}>
          <AutoFocusContext.Provider value={false}>{children}</AutoFocusContext.Provider>
        </WorkspacePathContext.Provider>
      </WorkspaceIdContext.Provider>
    </ChatHostContext.Provider>
  );
}

function Question({ item, respond, onReplyInChat }: { item: QuestionItem; respond: Respond; onReplyInChat: () => void }) {
  return (
    // The prompt keeps the margins it has under a conversation: taken back here.
    <div className="-mx-5 -mb-4 pt-1.5">
      <QuestionPrompt
        item={item}
        respond={async (requestId, response) => {
          await respond(requestId, response);
          // Set aside to answer in the chat: there it is.
          if (response.type === "deny") onReplyInChat();
        }}
      />
    </div>
  );
}
