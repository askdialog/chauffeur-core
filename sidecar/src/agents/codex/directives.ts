// Standalone ChatGPT directives only. Unknown names can be examples or another Markdown dialect.
const prefixes = [
  "browser-complete", "code-comment", "git-stage", "git-commit", "git-create-branch", "git-push", "git-create-pr",
  "inbox-item", "archive-thread", "created-thread", "thread-purpose-changed", "pr-auto-fix-progress",
  "automation-update", "automation-citation", "scheduled-task-receipt", "artifact-template", "page-preview",
  "codex-realtime-inline", "codex-inline-vis",
].map((name) => `::${name}{`);

const directive = /^ {0,3}::([\w-]+)\{((?:[^"{}]|"(?:\\.|[^"\\])*")*)\}([\s\S]*)/;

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

/** A line of directives alone, in words. Any other line comes back as it is. */
function render(line: string): string {
  const shown: string[] = [];
  let rest = line;
  for (let match = directive.exec(rest); match; match = directive.exec(rest)) {
    shown.push(words(match[1], match[2] ?? ""));
    rest = (match[3] ?? "").trimStart();
  }
  return !shown.length || rest ? line : shown.filter(Boolean).join("\n");
}

/** Whether `text` is known directives alone, or may still become it. */
function possible(text: string): boolean {
  if (!prefixes.some((prefix) => prefix.startsWith(text) || text.startsWith(prefix))) return false;
  const rest = directive.exec(text)?.[3];
  return rest === undefined || possible(rest.trimStart());
}

/** Pass ordinary deltas through immediately. Only a possible directive needs the rest of its line. */
export class DirectiveStream {
  private line = "";
  private sent = 0;
  private fence = "";
  private ticks = 0;
  /** The blank text before the first word, held: a message of silent directives shows nothing. */
  private lead: string | null = "";

  push(delta: string): string {
    let output = "";
    for (const part of delta.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
      this.line += part;
      if (part.endsWith("\n")) output += this.endLine();
      else if (!this.candidate()) {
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

  private candidate(): boolean {
    return !this.sent && !this.fence && !this.ticks && possible(this.line.replace(/^ {0,3}/, ""));
  }

  private endLine(): string {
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
    } else if (!line.trim()) this.ticks = 0; // Inline code ends with its paragraph.
    else if (fence && !this.ticks) this.fence = fence;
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
