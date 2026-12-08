import { resolve } from "node:path";

const REPO = /^(?:github\.com\/)?[a-z\d][\w.-]*\/[a-z\d_][\w.-]*$/i;
const PULL = /^(?:\d+|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+)$/i;
const JSON_FIELDS = /^[a-zA-Z][\w]*(?:,[a-zA-Z][\w]*)*$/;
const JQ_FIELD = /^(?:\.[a-zA-Z_]\w*)+$/;
const OUTPUT_LIMIT = /^[ \t]*(?:head|tail)[ \t]+(?:-[cn][ \t]+|-)[1-9]\d*[ \t]*$/;
const READ_FLAGS: Readonly<Record<string, readonly string[]>> = {
  view: ["-c", "--comments"],
  diff: ["--name-only", "--patch"],
  checks: ["--required"],
};

/** Match only literal GitHub CLI reads. A display title is never a source of shell arguments. */
export function isGitHubPullRequestRead(command: string, cwd: string, roots: readonly string[]): boolean {
  if (/[\r\n]/.test(command)) return false;
  const [read, limit, ...pipeline] = command.split("|");
  if (!read || pipeline.length || (limit !== undefined && !OUTPUT_LIMIT.test(limit))) return false;
  const [first, second, ...rest] = read.split("&&");
  if (!first || rest.length > 0) return false;
  if (second !== undefined) {
    const directory = /^[ \t]*cd[ \t]+([a-zA-Z\d_./-]+)[ \t]*$/.exec(first)?.[1];
    if (!directory || directory.startsWith("-") || directory.split("/").includes("..") ||
        !roots.includes(resolve(cwd, directory))) return false;
  }
  const line = second ?? first;
  // Only literal words and an optional stderr-to-stdout merge are supported.
  const word = /^(?:[\w./:@,=-]+|'[\w./:@,=-]+'|"[\w./:@,=-]+")$/;
  const [gh, pr, verb, ...args] = line.replace(/^[ \t]+|[ \t]+$/g, "").replace(/[ \t]+2>&1$/, "").split(/[ \t]+/);
  if (gh !== "gh" || pr !== "pr" || !verb || !Object.hasOwn(READ_FLAGS, verb)) return false;
  if (!args.every((arg) => word.test(arg))) return false;
  const flags = READ_FLAGS[verb] ?? [];
  let hasPull = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] ?? "";
    if (flags.includes(arg)) continue;
    const equals = arg.indexOf("=");
    const flag = equals < 0 ? arg : arg.slice(0, equals);
    const valuePattern = flag === "-R" || flag === "--repo" ? REPO
      : verb !== "diff" && flag === "--json" ? JSON_FIELDS
      : verb !== "diff" && (flag === "-q" || flag === "--jq") ? JQ_FIELD
      : null;
    if (valuePattern) {
      const value = equals < 0 ? unquote(args[++index] ?? "") : arg.slice(equals + 1);
      if (!valuePattern.test(value)) return false;
      continue;
    }
    if (hasPull || !PULL.test(unquote(arg))) return false;
    hasPull = true;
  }
  return true;
}

function unquote(word: string): string {
  return word.startsWith("'") || word.startsWith('"') ? word.slice(1, -1) : word;
}
