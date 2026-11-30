import { expect } from "bun:test";
import type { Board } from "@chauffeur/protocol";
import { boardDaemon } from "@/test/boardDaemon";
import { deferred, domTest } from "@/test/dom";

const file = import.meta.path;
const board = (text: string): Board => ({ steps: [], note: { text, version: 1 } });
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

domTest("the board is read once the history is out, and again after each reconnection", file, async () => {
  const daemon = await boardDaemon(async () => board("read"));
  try {
    expect(daemon.reads()).toBe(0);
    daemon.send({ type: "replayed" });
    await settle();
    expect(daemon.session.state.board).toEqual({ status: "ready", board: board("read") });
    // A reconnection replays the history again: an update missed meanwhile is read.
    daemon.send({ type: "replayed" });
    expect(daemon.reads()).toBe(2);
  } finally {
    daemon.restore();
  }
});

domTest("a read answered after a board_updated does not take the board back", file, async () => {
  const answer = deferred<Board>();
  const daemon = await boardDaemon(() => answer.promise);
  try {
    daemon.send({ type: "replayed" });
    daemon.send({ type: "board_updated", board: board("updated") });
    answer.resolve(board("stale"));
    await settle();
    expect(daemon.session.state.board).toEqual({ status: "ready", board: board("updated") });
  } finally {
    daemon.restore();
  }
});

domTest("a workspace whose machine does not answer reads the board, which says why, instead of waiting", file, async () => {
  const { RpcCallError } = await import("@/lib/rpc");
  const message = "ws moved to another machine (cloud-1): its board is there, read it once that machine answers";
  const daemon = await boardDaemon(async () => {
    throw new RpcCallError("board.get", { code: 409, message });
  });
  try {
    daemon.send({ type: "relay", machine: "cloud-1", connected: false, error: "cloud-1 does not answer" });
    await settle();
    expect(daemon.session.state.board).toEqual({ status: "error", message });
  } finally {
    daemon.restore();
  }
});

domTest("an update's answer is shown over a read sent before it, not over a board_updated that came meanwhile", file, async () => {
  const read = deferred<Board>();
  const answers = [deferred<Board>(), deferred<Board>()];
  const daemon = await boardDaemon(() => read.promise, () => answers[daemon.updates().length - 1].promise);
  try {
    daemon.send({ type: "replayed" });
    const saved = daemon.session.updateBoard([{ op: "set_note", text: "saved", version: 1 }]);
    answers[0].resolve(board("saved"));
    await saved;
    read.resolve(board("read before"));
    await settle();
    expect(daemon.session.state.board).toEqual({ status: "ready", board: board("saved") });

    const late = daemon.session.updateBoard([{ op: "set_note", text: "late", version: 2 }]);
    daemon.send({ type: "board_updated", board: board("newer") });
    answers[1].resolve(board("late"));
    await late;
    expect(daemon.session.state.board).toEqual({ status: "ready", board: board("newer") });
  } finally {
    daemon.restore();
  }
});
