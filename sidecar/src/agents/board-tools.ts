// The agent's tools for its workspace's board (docs/adr/workspace-board.md), the same for every
// agent: `read_board` reads it, `update_board` changes it, both through the daemon, scoped to the
// chat's workspace. Never put to the user: the board is the agent's to keep, the user sees it and
// can change it in the app. The descriptions say when to keep it, for an agent that has the tools
// without Chauffeur's instructions.

import { z } from "zod";
import type { Board, BoardOp, JsonValue } from "../protocol.ts";
import { errorMessage } from "../log.ts";
import { RpcError } from "../rpc/peer.ts";
import { CHAUFFEUR_TOOLS, type ToolText } from "./repo-tools.ts";

export const READ_BOARD = "read_board";
export const UPDATE_BOARD = "update_board";
export const READ_BOARD_TOOL = `mcp__${CHAUFFEUR_TOOLS}__${READ_BOARD}`;
export const UPDATE_BOARD_TOOL = `mcp__${CHAUFFEUR_TOOLS}__${UPDATE_BOARD}`;

const WHEN =
  "Keep it when the work spans several turns (several tickets, a deployment to test, a step waiting on someone), not " +
  "for a task of one turn, whose checklist stays the turn's plan.";

export const READ_BOARD_DESCRIPTION =
  "Read this Chauffeur workspace's board, which all its chats share and the user sees beside them: its steps in " +
  "order, each with its id, status (pending, in_progress, done, blocked), dates and planned day, then its markdown " +
  `note with its version. Read it when you start or take up work here: other chats and the user change it too. ${WHEN}`;

export const UPDATE_BOARD_DESCRIPTION =
  "Change this Chauffeur workspace's board, which all its chats share and the user sees beside them, and get it back " +
  `as it now is. ${WHEN} Put the work's steps on it, mark each one in_progress as it starts and done as it ends ` +
  "(blocked while it waits on someone), add the steps that appear on the way with their planned day when you know " +
  "it, and keep what is not a step (context, decisions, links) in the note. `ops` apply in order, all or none; a " +
  "step is named by the id read_board gives. The board is no file of the repos: keep it in an exploration and in " +
  "plan mode too.";

const ID = z.string().describe("The step's id, as read_board gives it (e.g. s3).");
const TEXT = z.string().describe("One line, at most 500 characters.");
/** A `u32` on the daemon's side. */
const POSITION = z.number().int().min(0).max(2 ** 32 - 1);
const DAY = z.string().describe("The day it is planned for, YYYY-MM-DD.");

/** One operation of `update_board`, as the daemon's `BoardOp`. */
export const BOARD_OP = z.discriminatedUnion("op", [
  z
    .object({
      op: z.literal("add"),
      text: TEXT,
      position: POSITION.optional().describe("Where it goes, 0 being first; last when left out."),
      planned_on: DAY.optional(),
    })
    .describe("Adds a pending step."),
  z
    .object({
      op: z.literal("edit"),
      id: ID,
      text: TEXT.optional(),
      planned_on: DAY.optional().describe("The day it is planned for, YYYY-MM-DD; empty clears it."),
    })
    .describe("Changes what is given of a step."),
  z.object({ op: z.literal("set_status"), id: ID, status: z.enum(["pending", "in_progress", "done", "blocked"]) }),
  z.object({ op: z.literal("move"), id: ID, position: POSITION.describe("Its place once moved, 0 being first.") }),
  z.object({ op: z.literal("remove"), id: ID }),
  z
    .object({
      op: z.literal("set_note"),
      text: z.string().describe("The whole note, markdown, at most 100 KB."),
      version: POSITION.describe("The note's version as read_board gave it."),
    })
    .describe("Replaces the note whole; refused if it changed since that version."),
]);

export const UPDATE_BOARD_OPS = z.array(BOARD_OP).min(1).describe("The changes, applied in order, all or none.");

const UPDATE_BOARD_INPUT = z.object({ ops: UPDATE_BOARD_OPS });

/** `read_board`'s input as a JSON schema (Codex's dynamic tools, Vibe's served tools): none. */
export const READ_BOARD_SCHEMA: JsonValue = { type: "object", properties: {}, additionalProperties: false };

/** `update_board`'s input as a JSON schema, from the same definition as Claude's, without `$schema`. */
function updateBoardSchema(params?: Parameters<typeof z.toJSONSchema>[1]): JsonValue {
  const { $schema: _, ...schema } = z.toJSONSchema(UPDATE_BOARD_INPUT, params);
  // zod types its JSON Schema with optional fields, which JsonValue's index signature refuses: the
  // value is plain JSON all the same.
  return schema as JsonValue;
}

/** `update_board`'s input for Codex's dynamic tools. */
export const UPDATE_BOARD_SCHEMA = updateBoardSchema();

/**
 * `update_board`'s input for Vibe, which hands MCP schemas to Mistral's API unchanged: `anyOf` where
 * zod writes `oneOf` (the same here, each operation having its own `op`), as Vibe's own tools' do.
 */
export const UPDATE_BOARD_ANY_OF_SCHEMA = updateBoardSchema({
  io: "input",
  override: ({ jsonSchema }) => {
    if (!jsonSchema.oneOf) return;
    jsonSchema.anyOf = jsonSchema.oneOf;
    delete jsonSchema.oneOf;
  },
});

/** What a refused `set_note` carries: the note as it now is. */
const STALE_NOTE = z.object({ note: z.object({ text: z.string(), version: z.number() }) });

/** What the tools need from the daemon, scoped to the chat. */
export interface BoardToolsHost {
  readBoard(): Promise<Board>;
  updateBoard(ops: BoardOp[]): Promise<Board>;
}

export async function readBoard(host: BoardToolsHost): Promise<ToolText> {
  try {
    return answer(await host.readBoard());
  } catch (error) {
    return { text: `Chauffeur could not read the board: ${errorMessage(error)}`, error: true };
  }
}

export async function updateBoard(host: BoardToolsHost, input: unknown): Promise<ToolText> {
  const parsed = UPDATE_BOARD_INPUT.safeParse(input);
  if (!parsed.success) return { text: `Give the changes in \`ops\`: ${z.prettifyError(parsed.error)}`, error: true };
  try {
    return answer(await host.updateBoard(parsed.data.ops));
  } catch (error) {
    return { text: `Chauffeur did not change the board: ${errorMessage(error)}${currentNote(error)}`, error: true };
  }
}

function answer(board: Board): ToolText {
  return { text: JSON.stringify(board, null, 2), error: false };
}

/** A `set_note` over a stale version is refused with the note as it now is. */
function currentNote(error: unknown): string {
  const stale = error instanceof RpcError ? STALE_NOTE.safeParse(error.data) : undefined;
  if (!stale?.success) return "";
  const { note } = stale.data;
  return `\n\nThe note as it now is (version ${note.version}):\n${note.text}`;
}
