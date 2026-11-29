import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { readBoard, updateBoard } from "../src/agents/board-tools.ts";
import { claudeRepoTools } from "../src/agents/claude/repo-tools.ts";
import { PendingRequests } from "../src/agents/pending.ts";
import { ErrorCode, type Board, type BoardOp, type ChatEvent } from "../src/protocol.ts";
import { RpcError } from "../src/rpc/peer.ts";
import { FakeHost } from "./support/fakes.ts";

const BOARD: Board = {
  steps: [
    { id: "s1", text: "Ticket 1", status: "done", created_at: "2026-11-29T09:00:00Z", done_at: "2026-11-29T10:00:00Z" },
    { id: "s2", text: "Test on staging", status: "pending", created_at: "2026-11-29T09:00:00Z", planned_on: "2026-12-02" },
  ],
  note: { text: "Staging first.", version: 2 },
};

describe("read_board", () => {
  test("gives the board with each step's id", async () => {
    const host = new FakeHost();
    host.board = BOARD;
    const answer = await readBoard(host);
    expect(answer.error).toBe(false);
    expect(JSON.parse(answer.text)).toEqual(BOARD);
  });

  test("the daemon's refusal is the agent's error", async () => {
    const host = new FakeHost();
    host.boardError = new RpcError(ErrorCode.NOT_FOUND, "workspace w not found");
    expect(await readBoard(host)).toEqual({ text: "Chauffeur could not read the board: workspace w not found", error: true });
  });
});

describe("update_board", () => {
  test("passes the operations to the daemon in order and gives the board as it now is", async () => {
    const host = new FakeHost();
    host.board = BOARD;
    const ops: BoardOp[] = [
      { op: "add", text: "Ticket 2", position: 1, planned_on: "2026-12-01" },
      { op: "set_status", id: "s2", status: "in_progress" },
      { op: "edit", id: "s1", planned_on: "" },
      { op: "move", id: "s2", position: 0 },
      { op: "remove", id: "s1" },
      { op: "set_note", text: "Staging first, then prod.", version: 2 },
    ];
    const answer = await updateBoard(host, { ops });
    expect(answer.error).toBe(false);
    expect(JSON.parse(answer.text)).toEqual(BOARD);
    expect(host.boardChanges).toEqual([ops]);
  });

  test("operations the daemon would not read are refused without asking it", async () => {
    const host = new FakeHost();
    for (const input of [{}, { ops: [] }, { ops: [{ op: "rename", id: "s1" }] }, { ops: [{ op: "move", id: "s1", position: -1 }] }, null]) {
      const answer = await updateBoard(host, input);
      expect(answer.error).toBe(true);
      expect(answer.text).toStartWith("Give the changes in `ops`:");
    }
    expect(host.boardChanges).toEqual([]);
  });

  test("the daemon's refusals (a limit, an unknown id, an archived workspace) are the agent's error", async () => {
    const host = new FakeHost();
    for (const reason of [
      "operation 1 (add): a board holds at most 200 steps; nothing was changed",
      "operation 2 (remove): the board has no step s9; nothing was changed",
      "w is archived, its board kept as it was: `chauffeur restore w` to change it",
    ]) {
      host.boardError = new RpcError(ErrorCode.BAD_REQUEST, reason);
      expect(await updateBoard(host, { ops: [{ op: "remove", id: "s9" }] })).toEqual({
        text: `Chauffeur did not change the board: ${reason}`,
        error: true,
      });
    }
  });

  test("a note changed since it was read is refused with the note as it now is", async () => {
    const host = new FakeHost();
    host.boardError = new RpcError(
      ErrorCode.CONFLICT,
      "operation 1 (set_note): the note is no longer at version 1: read the board again; nothing was changed",
      { note: { text: "The user's note.", version: 3 } },
    );
    expect(await updateBoard(host, { ops: [{ op: "set_note", text: "Mine.", version: 1 }] })).toEqual({
      text:
        "Chauffeur did not change the board: operation 1 (set_note): the note is no longer at version 1: read the board again; " +
        "nothing was changed\n\nThe note as it now is (version 3):\nThe user's note.",
      error: true,
    });
  });
});

describe("Claude's board tools", () => {
  async function connected(host: FakeHost, events: ChatEvent[] = []) {
    const server = claudeRepoTools(host, new PendingRequests((event) => events.push(event), () => "req"));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.instance.connect(serverSide);
    const client = new Client({ name: "test", version: "1" });
    await client.connect(clientSide);
    return client;
  }
  type CallResult = { content: Array<{ text: string }>; isError?: boolean };

  test("are served by the chauffeur server and reach the daemon without asking the user", async () => {
    const host = new FakeHost();
    host.board = BOARD;
    const events: ChatEvent[] = [];
    const client = await connected(host, events);
    const tools = (await client.listTools()).tools;
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(["read_board", "update_board"]));
    // The operations' schema reaches the agent whole.
    const schema = JSON.stringify(tools.find((t) => t.name === "update_board")?.inputSchema);
    for (const op of ["add", "edit", "set_status", "move", "remove", "set_note"]) expect(schema).toContain(`"${op}"`);

    const read = (await client.callTool({ name: "read_board", arguments: {} })) as CallResult;
    expect(JSON.parse(read.content[0]?.text ?? "")).toEqual(BOARD);
    const ops: BoardOp[] = [{ op: "add", text: "Ticket 2" }, { op: "set_status", id: "s2", status: "done" }];
    const updated = (await client.callTool({ name: "update_board", arguments: { ops } })) as CallResult;
    expect(updated.isError).toBeUndefined();
    expect(host.boardChanges).toEqual([ops]);
    expect(events).toEqual([]);
  });

  test("a refusal comes back as a tool error with the daemon's reason", async () => {
    const host = new FakeHost();
    host.boardError = new RpcError(ErrorCode.BAD_REQUEST, "operation 1 (remove): the board has no step s9; nothing was changed");
    const client = await connected(host);
    const result = (await client.callTool({ name: "update_board", arguments: { ops: [{ op: "remove", id: "s9" }] } })) as CallResult;
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe("Chauffeur did not change the board: operation 1 (remove): the board has no step s9; nothing was changed");
  });
});
