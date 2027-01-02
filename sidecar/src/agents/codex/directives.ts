// Lines meant for the ChatGPT desktop app's own interface, which its plugins and the conversations
// begun there make Codex write. Only known names, alone on their line and outside code: any other can
// be an example or another Markdown dialect.
const names = [
  "browser-complete", "code-comment", "git-stage", "git-commit", "git-create-branch", "git-push", "git-create-pr",
  "inbox-item", "archive-thread", "created-thread", "thread-purpose-changed", "pr-auto-fix-progress",
  "automation-update", "automation-citation", "scheduled-task-receipt", "artifact-template", "page-preview",
  "codex-realtime-inline", "codex-inline-vis",
];
const prefixes = names.map((name) => `::${name}{`);
const directive = new RegExp(String.raw`^\s*::(${names.join("|")})\{((?:[^"{}]|"(?:\\.|[^"\\])*")*)\}`);

/** A longer line is text: an unfinished directive is read again at each delta. */
const LONGEST_LINE = 20_000;

/** What the reader needs of one directive: nothing for those that only tell the app what was done. */
function words(name: string | undefined, attributes: string): string {
  if (name !== "browser-complete" && name !== "code-comment") return "";
  const fields = new Map<string, string>();
  for (const [, key, quoted, bare] of attributes.matchAll(/([\w-]+)\s*=\s*(?:"((?:\\.|[^"\\])*)"|(\S+))/g)) {
    if (key) fields.set(key, quoted?.replace(/\\(["\\n])/g, (_, c) => c === "n" ? "\n" : c) ?? bare ?? "");
  }
  const title = fields.get("title");
  if (name === "browser-complete") return title ?? "";
  const start = fields.get("start");
  const end = fields.get("end");
  const range = start && end && start !== end ? `${start}-${end}` : start || end;
  const location = [fields.get("file"), range].filter(Boolean).join(":");
  return [title, location, fields.get("body")].filter(Boolean).join("\n") || attributes;
}

/** Pass ordinary deltas through immediately. Only a possible directive needs the rest of its line. */
export class DirectiveStream {
  private line = "";
  private sent = 0;
  /** What the line's complete directives say. */
  private said: string[] = [];
  /** What follows them: blank, or another directive arriving. Null once the line is ordinary text. */
  private tail: string | null = "";
  private fence = "";
  private ticks = 0;
  /** The blank text before the first word, held: a message of silent directives shows nothing. */
  private lead: string | null = "";

  push(delta: string): string {
    let output = "";
    for (const part of delta.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
      this.line += part;
      this.read(part);
      if (part.endsWith("\n")) output += this.endLine();
      else if (this.tail === null) {
        output += this.line.slice(this.sent);
        this.sent = this.line.length;
      }
    }
    return this.visible(output);
  }

  finish(): string {
    return this.visible(this.endLine());
  }

  private visible(text: string): string {
    if (this.lead === null) return text;
    const all = this.lead + text;
    this.lead = all.trim() ? null : all;
    return this.lead === null ? all : "";
  }

  private read(part: string): void {
    if (this.tail === null) return;
    let tail = this.tail + part;
    for (let match = directive.exec(tail); match; match = directive.exec(tail)) {
      this.said.push(words(match[1], match[2] ?? ""));
      tail = tail.slice(match[0].length);
    }
    const next = tail.trimStart();
    const indented = /^(?: {4}| *\t)/.test(this.line);
    const possible = prefixes.some((prefix) => prefix.startsWith(next) || next.startsWith(prefix));
    this.tail = possible && !indented && this.line.length <= LONGEST_LINE ? tail : null;
  }

  private endLine(): string {
    const { line, sent, said, tail } = this;
    const directives = said.length > 0 && tail !== null && !tail.trim();
    if (!directives) this.markCode(line);
    this.line = "";
    this.sent = 0;
    this.said = [];
    this.tail = this.fence || this.ticks ? null : "";
    if (!directives) return line.slice(sent);
    const text = said.filter(Boolean).join("\n");
    return text && line.endsWith("\n") ? text + "\n" : text;
  }

  /** Keeps track of the code the next line is in: a fenced block, or inline code over several lines. */
  private markCode(line: string): void {
    // A block may open right after a list's bullet or number.
    const fence = /^ {0,3}(?:(?:[-*+]|\d{1,9}[.)]) +)*(`{3,}(?=[^`]*$)|~{3,})/.exec(line)?.[1];
    if (this.fence) {
      if (fence?.startsWith(this.fence) && line.trim() === fence) this.fence = "";
    } else if (fence || !line.trim()) {
      // Both end the paragraph, and the inline code left open in it.
      this.fence = fence ?? "";
      this.ticks = 0;
    } else if (!/^(?: {4}|\t)/.test(line)) {
      for (const run of line.replace(/\\[\\`]/g, "").match(/`+/g) ?? []) {
        if (!this.ticks || this.ticks === run.length) this.ticks = this.ticks ? 0 : run.length;
      }
    }
  }
}

export function plainText(text: string): string {
  if (!text.includes("::")) return text;
  const stream = new DirectiveStream();
  return stream.push(text) + stream.finish();
}
