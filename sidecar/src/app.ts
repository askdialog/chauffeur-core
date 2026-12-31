// Wires the JSON-RPC peer, the dispatcher and the session manager. main.ts plugs it into stdio;
// tests plug it into in-memory streams.

import type { Agent } from "./agents/agent.ts";
import { createDispatcher } from "./dispatch.ts";
import type { Logger } from "./log.ts";
import { ErrorCode, type ChatEvent, type DaemonHookMethods, type SidecarNotifications } from "./protocol.ts";
import { JsonRpcPeer, RpcError } from "./rpc/peer.ts";
import { SessionManager } from "./sessions.ts";
import type { BrowserHost } from "./browser/client.ts";

export interface Sidecar {
  peer: JsonRpcPeer;
  sessions: SessionManager;
  /** Serves until the input ends, then stops every session. */
  serve(input: AsyncIterable<Uint8Array | string>): Promise<void>;
  /**
   * Stops every session. The daemon sees the sidecar go, and resumes the turns: told that they were
   * interrupted and their questions cancelled, it would not. It hears what became of the messages.
   */
  stop(reason: string): Promise<void>;
}

/** What became of a message its agent was given. */
const DELIVERY: ReadonlySet<ChatEvent["type"]> = new Set(["user_message_delivered", "user_message_undelivered", "user_message_withdrawn"]);

export function createSidecar(options: { agents: Agent[]; write: (line: string) => void; log: Logger; browser?: BrowserHost }): Sidecar {
  const { log } = options;
  // The manager reaches the daemon through the peer, built right after it.
  let peer: JsonRpcPeer | undefined;
  let stopping = false;
  const connection = (): JsonRpcPeer => {
    if (!peer) throw new RpcError(ErrorCode.UNAVAILABLE, "not connected");
    return peer;
  };
  const notify = <M extends keyof SidecarNotifications>(method: M, params: SidecarNotifications[M]) =>
    connection().notify(method, params);
  const request = <M extends keyof DaemonHookMethods>(method: M, params: DaemonHookMethods[M][0]) =>
    connection().request<DaemonHookMethods[M][1]>(method, params);

  const sessions = new SessionManager(
    options.agents,
    {
      emit: (chatId, event) => {
        const params = { chat_id: chatId, event };
        if (!stopping) notify("session.event", params);
        // Past the closed link: the daemon reads the output to its end.
        else if (DELIVERY.has(event.type)) options.write(`${JSON.stringify({ jsonrpc: "2.0", method: "session.event", params })}\n`);
      },
      createWorktree: async (chatId, name) => {
        const result = await request("hook.worktree_create", { chat_id: chatId, name });
        if (typeof result?.path !== "string" || result.path === "") {
          throw new RpcError(ErrorCode.INTERNAL, "hook.worktree_create returned no path");
        }
        return result.path;
      },
      removeWorktree: async (chatId, path) => {
        await request("hook.worktree_remove", { chat_id: chatId, path });
      },
      observeWorktree: async (chatId, path) => {
        await request("hook.worktree_observed", { chat_id: chatId, path });
      },
      listRepos: (chatId) => request("tool.list_repos", { chat_id: chatId }),
      addRepo: (chatId, repo) => request("tool.add_repo", { chat_id: chatId, repo }),
      saveRunCommand: (params) => request("tool.save_run_command", params),
      sessionEnsure: (chatId, name) => request("tool.session_ensure", { chat_id: chatId, name }),
      propose: async (chatId, what) => {
        await request("tool.propose", { chat_id: chatId, what });
      },
      recordAnswer: async (chatId, accepted, note) => {
        await request("tool.proposal_answer", { chat_id: chatId, accepted, note });
      },
      finishRun: async (chatId, outcome, summary) => {
        await request("tool.finish_run", { chat_id: chatId, outcome, summary });
      },
      owesResult: async (chatId) => (await request("hook.owes_result", { chat_id: chatId })).owes,
      readBoard: (chatId) => request("tool.read_board", { chat_id: chatId }),
      updateBoard: (chatId, ops) => request("tool.update_board", { chat_id: chatId, ops }),
      delegate: (params) => request("tool.delegate", params),
      delegateWait: (chatId, child) => request("tool.delegate_wait", { chat_id: chatId, child }),
      delegateStop: async (chatId, child) => {
        await request("tool.delegate_stop", { chat_id: chatId, child });
      },
      delegateDetach: async (chatId, child) => {
        await request("tool.delegate_detach", { chat_id: chatId, child });
      },
      loginEnded: (params) => notify("agent.login_ended", params),
    },
    log,
    options.browser,
  );
  const dispatch = createDispatcher(sessions);
  peer = new JsonRpcPeer({
    write: options.write,
    log: log.child("rpc"),
    handlers: {
      onRequest: (method, params) => {
        // Left unanswered, as by a sidecar that is gone: the daemon tells the message as in doubt and
        // resumes the turn. A session started now would be cut without its turn having been told.
        return stopping ? new Promise(() => {}) : dispatch(method, params);
      },
      onNotification: (method) => log.warn(`ignoring notification ${method}`),
    },
  });

  const stop = async (reason: string): Promise<void> => {
    if (sessions.size > 0) log.info(`${reason}: stopping ${sessions.size} session(s)`);
    stopping = true;
    connection().close(reason);
    await sessions.stopAll();
  };
  return {
    peer,
    sessions,
    async serve(input) {
      await connection().run(input);
      await stop("input closed");
    },
    stop,
  };
}
