import { expect, test } from "bun:test";
import type { ChatInfo, WorkspaceInfo } from "@chauffeur/protocol";
import { chatTargets, parseResult, RESULT_TYPE, type ResultCard, resultFile, rowsLeft } from "./resultCard";

const card = (rows: ResultCard["rows"], more: Partial<ResultCard> = {}): ResultCard => ({
  title: "Free shipping yesterday, by country",
  source: "shop",
  environment: "Production",
  tone: "danger",
  query: "select country, count(*) from orders group by country",
  columns: ["country", "orders"],
  rows,
  truncated: false,
  read_at: "2026-12-23T08:38:00Z",
  page: "databases",
  origin: { connection: "c1" },
  ...more,
});
const textOf = (data: string) => new TextDecoder().decode(Uint8Array.from(atob(data), (c) => c.charCodeAt(0)));

test("a result goes to a chat as a file of its own type, whose agent reads what the card shows", async () => {
  const given = card([["Côte d’Ivoire", "86"], ["Belgium", null]]);
  const file = await resultFile(given);
  expect(file).toMatchObject({ name: "Free shipping yesterday, by country.result", mediaType: RESULT_TYPE, previewUrl: null, result: given });
  expect(parseResult(textOf(file.data))).toEqual(given);
  // The agent reads it as it is: the query, the columns and every row.
  expect(JSON.parse(textOf(file.data))).toMatchObject({ query: given.query, columns: given.columns, rows: given.rows, environment: "Production" });
});

test("a result too large for a chat keeps its first rows, and says that there were more", async () => {
  const file = await resultFile(card(Array.from({ length: 1000 }, (_, i) => [String(i), "x".repeat(4000)])));
  const kept = parseResult(textOf(file.data))!;
  expect(file.size).toBeLessThanOrEqual(1 << 20);
  expect(kept.rows.length).toBeGreaterThan(100);
  expect(kept.rows[0]![0]).toBe("0");
  expect(kept.truncated).toBe(true);
  expect(file.result).toEqual(kept);
});

test("a file that is no result shows no card", () => {
  for (const text of ["", "hello", "{}", "[]", "null", JSON.stringify({ ...card([]), rows: "none" }), JSON.stringify({ ...card([]), rows: [[{}]] }), JSON.stringify({ ...card([]), columns: [1] }), JSON.stringify({ ...card([]), title: undefined })]) {
    expect(parseResult(text)).toBeNull();
  }
});

test("a card says how many rows it leaves out, and that its agent reads them all", () => {
  expect(rowsLeft(card([["a", "1"], ["b", "2"]]), 3)).toBe("The agent reads these 2 rows.");
  expect(rowsLeft(card([["a", "1"]]), 3)).toBe("The agent reads this row.");
  expect(rowsLeft(card([["a", "1"], ["b", "2"], ["c", "3"], ["d", "4"], ["e", "5"]]), 3)).toBe("2 more rows. The agent reads all 5.");
  expect(rowsLeft(card([["a", "1"], ["b", "2"], ["c", "3"], ["d", "4"]], { truncated: true }), 3)).toBe("1 more row. The agent reads all 4, the first of a longer result.");
  expect(rowsLeft(card([]), 3)).toBe("No rows.");
});

const workspace = (id: string, more: Partial<WorkspaceInfo> = {}) => ({ id, slug: id, title: id, state: "ready", created_at: "2026-12-01T00:00:00Z", ...more }) as WorkspaceInfo;
const chat = (id: string, workspace_id: string, at: string, more: Partial<ChatInfo> = {}) =>
  ({ id, workspace_id, title: id, closed: false, kind: "chat", created_at: at, last_activity_at: at, ...more }) as ChatInfo;

test("a result is offered to the conversation behind the page first, then to the others, the last active first", () => {
  const workspaces = [workspace("checkout"), workspace("search"), workspace("empty", { created_at: "2026-12-20T00:00:00Z" }), workspace("old", { state: "archived" })];
  const chats = [
    chat("filters", "search", "2026-12-23T09:00:00Z"),
    chat("pay", "checkout", "2026-12-22T09:00:00Z"),
    chat("tests", "checkout", "2026-12-21T09:00:00Z"),
    chat("closed", "checkout", "2026-12-23T10:00:00Z", { closed: true }),
    chat("delegated", "checkout", "2026-12-23T10:00:00Z", { parent_chat: "pay" }),
    chat("past", "old", "2026-12-23T10:00:00Z"),
  ];
  const named = (behind: string | null) => chatTargets(workspaces, chats, behind).map((target) => `${target.workspace.id}/${target.chat?.id ?? "new"}`);
  expect(named(null)).toEqual(["search/filters", "checkout/pay", "checkout/tests", "empty/new"]);
  expect(named("tests")).toEqual(["checkout/tests", "search/filters", "checkout/pay", "empty/new"]);
});
