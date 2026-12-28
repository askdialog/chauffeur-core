// What a desktop banner says of a chat: its agent's last words, or what it waits for. The chat's
// title does not tell: it is the start of the user's first message, the same at every turn.

import type { OpenRequest, WaitResult } from "@chauffeur/protocol";
import type { Attention } from "./attention";
import { runCommandProposal, shortToolName, toolSummary } from "./chat";

/** macOS shows about four lines of a banner's body. */
const LENGTH = 180;

/** Null when nothing better than the chat's title is known: a failure, an answer without prose. */
export function bannerText(attention: Attention, chat: string, result: Pick<WaitResult, "last_text" | "open_requests">): string | null {
  if (attention === "finished") return opening(result.last_text ?? "") || null;
  if (attention === "failed") return null;
  const open = result.open_requests.find((request) => request.chat_id === chat);
  return (open && shorten(requestText(open.request))) || null;
}

/**
 * The command itself, exactly as it runs, comes before the agent's own sentence about it, which may
 * leave something out. What an agent writes reads as plain text.
 */
function requestText(request: OpenRequest["request"]): string {
  switch (request.type) {
    case "question": {
      const more = request.questions.length - 1;
      return `${plainText(request.questions[0]?.question ?? "")}${more > 0 ? ` (+${more})` : ""}`;
    }
    case "permission_request": {
      const run = runCommandProposal({ toolName: request.tool_name, input: request.input });
      if (run) return `Run ${run.repo}: ${run.command}`;
      const about = toolSummary(request.tool_name, request.input) || plainText(request.title ?? "");
      return about ? `${shortToolName(request.tool_name)}: ${about}` : shortToolName(request.tool_name);
    }
    case "mcp_elicitation":
      return plainText(request.message);
    case "session_request":
      return `Log in to ${request.label}`;
    default:
      return "";
  }
}

/** A sentence in Markdown as plain text; as it is when nothing of it is prose. */
export const plainText = (markdown: string): string => opening(markdown) || markdown;

/** The start of a Markdown message as plain text: its prose and list items, without headings, code blocks, tables and images. */
export function opening(markdown: string): string {
  const prose = markdown
    .replace(/^ {0,3}(```|~~~)[\s\S]*?(^ {0,3}\1.*$|$(?![\s\S]))/gm, "")
    .replace(/^ {0,3}(#{1,6} .*|\|.*|[-*_]{3,}\s*)$/gm, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(>|[-*+] |\d+[.)] )\s*/gm, "")
    .replace(/(\*\*|__)(\S(?:.*?\S)?)\1/g, "$2")
    .replace(/(^|[^\w*])([*_])([^\s*_](?:[^*_\n]*[^\s*_])?)\2(?![\w*])/gm, "$1$3")
    .replace(/`([^`\n]+)`/g, "$1");
  return shorten(prose);
}

function shorten(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= LENGTH) return line;
  const cut = line.slice(0, LENGTH - 1);
  return `${cut.slice(0, cut.lastIndexOf(" ") > LENGTH / 2 ? cut.lastIndexOf(" ") : undefined)}…`;
}
