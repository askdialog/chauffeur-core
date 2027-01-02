// Standalone ChatGPT directives only. Unknown names can be examples or another Markdown dialect.
const prefixes = [
  "browser-complete", "code-comment", "git-stage", "git-commit", "git-create-branch", "git-push", "git-create-pr",
  "inbox-item", "archive-thread", "created-thread", "thread-purpose-changed", "pr-auto-fix-progress",
  "automation-update", "automation-citation", "scheduled-task-receipt", "artifact-template", "page-preview",
  "codex-realtime-inline", "codex-inline-vis",
].map((name) => `::${name}{`);

const directive = /^ {0,3}::([\w-]+)\{((?:[^"{}]|"(?:\\.|[^"\\])*")*)\}([\s\S]*)/;

function render(line: string): string {
  const match = directive.exec(line);
  if (!match || match[3]?.trim()) return line;
  const [, name, attributes = ""] = match;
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
  private fence = "";
  private ticks = 0;

  push(delta: string): string {
    let output = "";
    for (const part of delta.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
      this.line += part;
      if (part.endsWith("\n")) output += this.finish();
      else if (!this.candidate()) {
        output += this.line.slice(this.sent);
        this.sent = this.line.length;
      }
    }
    return output;
  }

  private candidate(): boolean {
    if (this.sent || this.fence || this.ticks) return false;
    const text = this.line.replace(/^ {0,3}/, "");
    if (!prefixes.some((prefix) => prefix.startsWith(text) || text.startsWith(prefix))) return false;
    return !text.includes("}") || !directive.exec(text)?.[3]?.trim();
  }

  finish(): string {
    const line = this.line;
    const rest = line.slice(this.sent);
    const candidate = this.candidate();
    this.line = "";
    this.sent = 0;
    if (candidate) {
      const text = render(line);
      return text && text !== line && line.endsWith("\n") ? text + "\n" : text;
    }
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (this.fence) {
      if (fence?.startsWith(this.fence) && line.trim() === fence) this.fence = "";
    } else if (fence && !this.ticks) this.fence = fence;
    else if (!/^(?: {4}|\t)/.test(line)) {
      for (const run of line.replace(/\\[\\`]/g, "").match(/`+/g) ?? []) {
        if (!this.ticks || this.ticks === run.length) this.ticks = this.ticks ? 0 : run.length;
      }
    }
    return rest;
  }
}

export function plainText(text: string): string {
  if (!text.includes("::")) return text;
  const stream = new DirectiveStream();
  return stream.push(text) + stream.finish();
}
