import { describe, expect, test } from "bun:test";
import type { ChatEvent, OpenRequest } from "@chauffeur/protocol";
import { bannerText, opening } from "./bannerText";

const ask = (request: Partial<ChatEvent> & { type: ChatEvent["type"] }, chat = "c"): OpenRequest =>
  ({ chat_id: chat, request: { request_id: "r", ...request } }) as OpenRequest;

describe("bannerText", () => {
  test("a finished turn says what the agent last wrote", () => {
    const result = { last_text: "The filter now uses the discounted price.\n\nTwo tests added.", open_requests: [] };
    expect(bannerText("finished", "c", result)).toBe("The filter now uses the discounted price. Two tests added.");
  });

  test("a question says the question, and how many follow", () => {
    const question = (text: string) => ({ question: text, header: "", options: [], multiSelect: false });
    const one = ask({ type: "question", questions: [question("Which team takes CHK-212?")] } as never);
    const three = ask({ type: "question", questions: [question("Which team?"), question("b"), question("c")] } as never);
    expect(bannerText("needs_input", "c", { last_text: "I sorted them.", open_requests: [one] })).toBe("Which team takes CHK-212?");
    expect(bannerText("needs_input", "c", { last_text: null, open_requests: [three] })).toBe("Which team? (+2)");
  });

  test("a question and a confirmation read as plain text, a command stays as it runs", () => {
    const question = ask({ type: "question", questions: [{ question: "In src/price.js, `filterByPrice` compares **listPrice**: keep it?" }] } as never);
    const confirmation = ask({ type: "mcp_elicitation", server_name: "linear", message: "Delete `CHK-212`?" } as never);
    const titled = ask({ type: "permission_request", tool_name: "mcp__linear__create_issue", input: {}, title: "Create `CHK-213`" } as never);
    const bash = ask({ type: "permission_request", tool_name: "Bash", input: { command: "echo `date` **/*.md" }, title: null } as never);
    const said = (request: OpenRequest) => bannerText("needs_input", "c", { last_text: null, open_requests: [request] });
    expect(said(question)).toBe("In src/price.js, filterByPrice compares listPrice: keep it?");
    expect(said(confirmation)).toBe("Delete CHK-212?");
    expect(said(titled)).toBe("linear create_issue: Create CHK-213");
    expect(said(bash)).toBe("Bash: echo `date` **/*.md");
    // Nothing but code: better shown as it is than not at all.
    expect(said(ask({ type: "mcp_elicitation", server_name: "x", message: "```\nrm -r build\n```" } as never))).toBe("``` rm -r build ```");
  });

  test("a permission request says the exact command rather than the agent's sentence about it", () => {
    const bash = ask({ type: "permission_request", tool_name: "Bash", input: { command: "make reindex ENV=staging" }, title: "Reindex?" } as never);
    const mcp = ask({ type: "permission_request", tool_name: "mcp__linear__create_issue", input: {}, title: "Create the ticket" } as never);
    expect(bannerText("needs_input", "c", { last_text: null, open_requests: [bash] })).toBe("Bash: make reindex ENV=staging");
    expect(bannerText("needs_input", "c", { last_text: null, open_requests: [mcp] })).toBe("linear create_issue: Create the ticket");
    const run = ask({ type: "permission_request", tool_name: "mcp__chauffeur__propose_run_command", input: { repo: "web", command: "cd app\nnpm run dev" }, title: "Run web with this command?" } as never);
    expect(bannerText("needs_input", "c", { last_text: null, open_requests: [run] })).toBe("Run web: cd app npm run dev");
  });

  test("a confirmation and an expired login say what they are about", () => {
    const confirmation = ask({ type: "mcp_elicitation", server_name: "linear", message: "Delete the project?" } as never);
    const login = ask({ type: "session_request", session: "aws", label: "AWS staging" } as never);
    expect(bannerText("needs_input", "c", { last_text: null, open_requests: [confirmation] })).toBe("Delete the project?");
    expect(bannerText("needs_input", "c", { last_text: null, open_requests: [login] })).toBe("Log in to AWS staging");
  });

  test("another chat's request, a failure or an empty answer leave the banner to the chat's title", () => {
    const other = ask({ type: "mcp_elicitation", server_name: "linear", message: "Theirs" } as never, "other");
    expect(bannerText("needs_input", "c", { last_text: "Mine", open_requests: [other] })).toBeNull();
    expect(bannerText("failed", "c", { last_text: "Before it failed", open_requests: [] })).toBeNull();
    expect(bannerText("finished", "c", { last_text: null, open_requests: [] })).toBeNull();
    expect(bannerText("finished", "c", { last_text: "```\nonly code\n```", open_requests: [] })).toBeNull();
  });
});

describe("opening", () => {
  test("reads as plain text: no headings, code blocks, tables, images nor marks", () => {
    const text = [
      "## Result",
      "",
      "**Done:** the [filter](https://example.com/a) uses `price`, see _notes_.",
      "",
      "```ts",
      "const hidden = 1;",
      "```",
      "| a | b |",
      "|---|---|",
      "| 1 | 2 |",
      "![shot](a.png)",
      "- first point",
      "1. second point",
      "> a quote",
    ].join("\n");
    expect(opening(text)).toBe("Done: the filter uses price, see notes. first point second point a quote");
  });

  test("keeps the characters that are not marks", () => {
    expect(opening("snake_case_name costs 2 * 3 * 4 and a_b")).toBe("snake_case_name costs 2 * 3 * 4 and a_b");
  });

  test("ends a long answer at a word, with an ellipsis", () => {
    const text = opening(`${"word ".repeat(80)}`);
    expect(text.length).toBeLessThanOrEqual(180);
    expect(text.endsWith("word…")).toBe(true);
  });
});
