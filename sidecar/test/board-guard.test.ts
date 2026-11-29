import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boardPatchRefusal, boardWriteRefusal, patchedFiles } from "../src/guard/board-guard.ts";

// A workspace reached through a symlinked folder, as /tmp is /private/tmp.
const root = mkdtempSync(join(tmpdir(), "board-guard-"));
mkdirSync(join(root, "real", "ws", ".chauffeur", "plans"), { recursive: true });
symlinkSync(join(root, "real"), join(root, "link"));
const ws = join(root, "link", "ws");
const board = join(ws, ".chauffeur", "board.json");
writeFileSync(board, "{}");
symlinkSync(board, join(ws, "alias.json"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const refused = (toolName: string, toolInput: unknown, cwd = ws) => boardWriteRefusal(board, toolName, toolInput, cwd);

describe("the board guard", () => {
  test("refuses Write, Edit and MultiEdit of the board, however it is named, pointing at update_board", () => {
    const realBoard = join(realpathSync(join(root, "real")), "ws", ".chauffeur", "board.json");
    for (const [tool, input, cwd] of [
      ["Write", { file_path: board, content: "{}" }, ws],
      ["Edit", { file_path: ".chauffeur/board.json", old_string: "a", new_string: "b" }, ws],
      ["MultiEdit", { file_path: "board.json", edits: [] }, join(ws, ".chauffeur")],
      ["Write", { file_path: realBoard, content: "{}" }, ws],
      ["Write", { file_path: join(ws, "web", "..", ".chauffeur", "board.json"), content: "{}" }, ws],
      ["Write", { file_path: join(ws, "alias.json"), content: "{}" }, ws],
    ] as const) {
      expect(refused(tool, input, cwd)).toBe(
        `${board} is this workspace's board, which Chauffeur keeps: change it with the update_board tool (read_board reads it), never by writing the file.`,
      );
    }
  });

  test("ignores case where the file system does, as macOS's, the board written yet or not", () => {
    const unwritten = join(root, "real", "fresh", ".chauffeur", "board.json");
    mkdirSync(join(root, "real", "fresh", ".chauffeur"), { recursive: true });
    for (const [given, shouting] of [
      [board, join(ws, ".Chauffeur", "BOARD.json")],
      [unwritten, join(root, "real", "fresh", ".Chauffeur", "Board.JSON")],
    ] as const) {
      const refusal = boardWriteRefusal(given, "Write", { file_path: shouting, content: "{}" }, ws);
      if (process.platform === "darwin") expect(refusal).toContain("update_board");
      else expect(refusal).toBeUndefined();
    }
  });

  test("lets the rest of the notes folder, reads and other tools through", () => {
    for (const [tool, input] of [
      ["Write", { file_path: join(ws, ".chauffeur", "plans", "a.md"), content: "x" }],
      ["Write", { file_path: join(ws, ".chauffeur", "comments.json"), content: "x" }],
      ["Write", { file_path: join(ws, ".chauffeur", "board.json.bak"), content: "x" }],
      ["Edit", { file_path: join(ws, "board.json"), old_string: "a", new_string: "b" }],
      ["Read", { file_path: board }],
      ["Bash", { command: `cat ${board}` }],
      ["Write", { content: "no path" }],
      ["Write", null],
    ] as const) {
      expect(refused(tool, input)).toBeUndefined();
    }
  });
});

/** A patch as Codex's `apply_patch` gets it (codex-rs/apply-patch's grammar). */
const patch = (...hunks: string[]) => ["*** Begin Patch", ...hunks, "*** End Patch", ""].join("\n");

describe("the board guard on a Codex patch", () => {
  test("refuses a patch that adds, updates, deletes or moves to the board, however it is named", () => {
    const realBoard = join(realpathSync(join(root, "real")), "ws", ".chauffeur", "board.json");
    for (const [hunk, cwd] of [
      ["*** Update File: .chauffeur/board.json\n@@\n-{}\n+{\"steps\": []}", ws],
      ["*** Add File: board.json\n+{}", join(ws, ".chauffeur")],
      [`*** Delete File: ${board}`, "/elsewhere"],
      [`*** Update File: ${realBoard}\n@@\n-{}\n+{ }`, ws],
      ["*** Update File: notes.md\n*** Move to: .chauffeur/board.json\n@@\n-a\n+b", ws],
      ["*** Update File: alias.json\n@@\n-{}\n+{ }", ws],
      // Headers are read trimmed, as Codex's lenient parser reads them.
      ["  *** Update File: web/../.chauffeur/board.json  \n@@\n-{}\n+{ }", ws],
    ] as const) {
      expect(boardPatchRefusal(board, patch(hunk), cwd)).toBe(
        `${board} is this workspace's board, which Chauffeur keeps: change it with the update_board tool (read_board reads it), never by writing the file.`,
      );
    }
    if (process.platform === "darwin") expect(boardPatchRefusal(board, patch("*** Add File: .Chauffeur/Board.JSON\n+{}"), ws)).toContain("update_board");
  });

  test("lets a patch of other files through, even one that quotes the board in its content", () => {
    for (const hunk of [
      "*** Update File: .chauffeur/plans/plan.md\n@@\n-a\n+b",
      "*** Add File: board.json\n+{}",
      "*** Update File: .chauffeur/board.json.bak\n@@\n-a\n+b",
      "*** Add File: notes.md\n+*** Update File: .chauffeur/board.json",
    ]) {
      expect(boardPatchRefusal(board, patch(hunk), ws)).toBeUndefined();
    }
    expect(boardPatchRefusal(board, "not a patch", ws)).toBeUndefined();
  });

  test("reads every file a patch names, a move's both ends", () => {
    expect(patchedFiles(patch("*** Add File: a.txt\n+x", "*** Delete File: /abs/b.txt", "*** Update File: c.txt\n*** Move to: d/e.txt\n@@\n-x\n+y"))).toEqual([
      "a.txt",
      "/abs/b.txt",
      "c.txt",
      "d/e.txt",
    ]);
  });
});
