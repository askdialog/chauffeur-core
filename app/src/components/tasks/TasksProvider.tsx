// The tasks of the workspace on screen, gathered once for its Tasks view, the view's tab and the side pane's
// header, from what the app follows already: the workspaces and their chats, their pull requests as last
// read, the workspace's live session. It draws nothing itself, so that only what shows the tasks is drawn
// again when they change, and nothing is at each token of an answer.

import type { ChatInfo, WorkspaceInfo } from "@chauffeur/protocol";
import { createContext, type ReactNode, useContext, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { useShallow } from "zustand/react/shallow";
import { type ChatStep, type ChatWork, chatWork, fromOthers, keepSame, type TasksInput, type WorkspaceTasks, workspaceTasks } from "@/lib/workspaceTasks";
import { chatOnScreen, loadChats, useApp } from "@/state/app";
import { useRequestsByChild } from "@/state/childRequests";
import { useWorkspaceSelector, type WorkspaceSession } from "@/state/session";
import { openTasksByItself } from "@/state/split";
import { useWorkspacePrs } from "@/state/workspacePrs";

const TasksContext = createContext<WorkspaceTasks>({ waiting: [], review: [], working: [], next: [], done: [] });

/** The tasks of the workspace on screen: what did not change since the last time is the same object. */
export const useTasks = () => useContext(TasksContext);

export function TasksProvider({ workspace, session, children }: { workspace: WorkspaceInfo; session: WorkspaceSession; children: ReactNode }) {
  const input = useTasksInput(workspace, session);
  const last = useRef<WorkspaceTasks | null>(null);
  const tasks = useMemo(() => {
    const read = workspaceTasks(input);
    last.current = last.current ? keepSame(last.current, read) : read;
    return last.current;
  }, [input]);
  return <TasksContext.Provider value={tasks}>{children}</TasksContext.Provider>;
}

function useTasksInput(workspace: WorkspaceInfo, session: WorkspaceSession): TasksInput {
  const { id } = workspace;
  const workspaces = useApp(useShallow((s) => Object.values(s.workspaces).filter((w) => w.parent_id === id)));
  const chats = useApp(useShallow((s) => Object.values(s.chats).filter((c) => c.workspace_id === id || s.workspaces[c.workspace_id]?.parent_id === id)));
  // The registry tells of a chat only as it changes: each child's chats are read once, for those at rest.
  const listed = useRef(new Set<string>());
  useEffect(() => {
    for (const child of workspaces) {
      if (child.state !== "ready" || listed.current.has(child.id)) continue;
      listed.current.add(child.id);
      void loadChats(child.id);
    }
  }, [workspaces]);
  const shownChat = useApp((s) => chatOnScreen(s, id));
  const asked = useRequestsByChild(id);
  const work = useChatWork(session, chats, workspace.path);
  const started = useApp(useShallow((s) => chats.map((chat) => s.turnsStarted[chat.id])));
  const prs = useWorkspacePrs(
    useShallow((read) => Object.fromEntries([id, ...workspaces.map((child) => child.id)].flatMap((owner) => (read[owner] ? [[owner, read[owner]]] : [])))),
  );
  const board = useWorkspaceSelector(session, (s) => s.board);
  // The same while the user types in one.
  const editedSteps = useShallow((drafts: WorkspaceSession["stepDrafts"]) => Object.values(drafts).map((draft) => draft.from));
  const edited = useSyncExternalStore(session.subscribe, () => editedSteps(session.stepDrafts));
  return useMemo(() => {
    const own = Object.entries(work.asked).flatMap(([chatId, items]) => items.map((item) => ({ workspace, chatId, item })));
    const steps = Object.fromEntries(
      chats.map((chat, i) => {
        const { text, since, failed }: ChatStep = work.steps[chat.id] ?? { text: null, since: null };
        return [chat.id, { text, since: since ?? started[i] ?? null, failed }];
      }),
    );
    return {
      workspace, workspaces, chats, shownChat, steps, prs, edited,
      requests: { ...asked, [id]: own },
      running: work.running,
      board: board.status === "ready" ? board.board : null,
    };
  }, [workspace, workspaces, chats, shownChat, asked, work, started, prs, board, edited, id]);
}

/** What the workspace's live chats tell of its tasks. */
function useChatWork(session: WorkspaceSession, chats: ChatInfo[], base: string): ChatWork {
  const delegated = useMemo(() => {
    const open = chats.filter((chat) => chat.workspace_id === session.workspaceId && chat.parent_chat && !chat.closed);
    return new Set(open.map((chat) => chat.id));
  }, [chats, session]);
  const last = useRef<{ views: unknown; delegated: unknown; work: ChatWork } | null>(null);
  return useSyncExternalStore(session.subscribe, () => {
    const views = session.state.chats;
    if (last.current?.views !== views || last.current.delegated !== delegated) {
      last.current = { views, delegated, work: chatWork(views, delegated, base, last.current?.work) };
    }
    return last.current.work;
  });
}

/**
 * Opens the Tasks view by itself, beside the view shown, as the workspace gets its first task of a child
 * workspace or of a delegated chat. `room`: whether it fits there; null until it is known. Without room
 * then, it stays closed: it would come up as the user widens the window or closes a pane.
 */
export function TasksOpener({ workspaceId, room }: { workspaceId: string; room: boolean | null }) {
  const some = fromOthers(useTasks());
  const answered = useRef(false);
  useEffect(() => {
    if (!some) answered.current = false;
    else if (room !== null && !answered.current) {
      answered.current = true;
      if (room) openTasksByItself(workspaceId);
    }
  }, [some, room, workspaceId]);
  return null;
}
