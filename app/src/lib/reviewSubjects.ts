// What the Reviews screen derives from the subjects `reviews.info` serves
// (docs/adr/reviews-subjects-and-decisions.md): kinds and their names, the measure of the week,
// what a row says of its fix, which action a subject offers, the instructions applied together,
// and "What moved". It decides nothing: every decision is the daemon's, which may still refuse it.
import type {
  AgentKind,
  ReviewCodeFix,
  ReviewDecision,
  ReviewMeasure,
  ReviewMove,
  ReviewSubject,
  ReviewSubjectKind,
  ReviewsInfo,
} from "@chauffeur/protocol";
import { dayRange, plural, type Tone } from "./reviews";

export const KINDS: Record<ReviewSubjectKind, { label: string; short: string; tone: Tone }> = {
  instruction: { label: "Personal instruction", short: "Instruction", tone: "success" },
  permission: { label: "Permission", short: "Permission", tone: "danger" },
  code: { label: "Code", short: "Code", tone: "working" },
  external: { label: "External", short: "External", tone: "attention" },
};

export const KIND_ORDER: ReviewSubjectKind[] = ["instruction", "permission", "code", "external"];

export const AGENTS: Record<AgentKind, string> = { claude: "Claude", codex: "Codex", vibe: "Mistral Vibe" };

/**
 * The file an agent's personal instructions go to, as the user usually finds it. The daemon writes
 * the one the agent reads (CLAUDE_CONFIG_DIR, Codex's override), named exactly once written.
 */
export const INSTRUCTION_FILES: Record<AgentKind, string> = {
  claude: "~/.claude/CLAUDE.md",
  codex: "~/.codex/AGENTS.md",
  vibe: "Mistral Vibe's instructions",
};

export const kindOf = (s: ReviewSubject): ReviewSubjectKind => s.fix.kind;

/** Open subjects to decide; the others (applied, declined, later, done, withdrawn) are decided. */
export const isOpen = (s: ReviewSubject): boolean => s.state === "open";

/** The subject's latest decision still standing, which its Undo takes back; none when open. */
export function standingDecision(s: ReviewSubject): ReviewDecision | null {
  return s.decisions.findLast((d) => d.undone_at === null) ?? null;
}

/** `Nov 23–29`: the week a measure's `week_end` (a Sunday) closes, Sunday 18:00 to Sunday 18:00. */
export function weekLabel(weekEnd: string): string {
  const end = new Date(`${weekEnd}T12:00:00`);
  if (Number.isNaN(end.getTime())) return weekEnd;
  const start = new Date(end);
  start.setDate(end.getDate() - 6);
  const day = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return dayRange(day(start), weekEnd);
}

export type Trend = "up" | "down" | "flat";

export interface MeasureNow {
  /** The last counted week; null for a measure the daemon cannot count, which is unknown, never 0. */
  count: number | null;
  previous: number | null;
  trend: Trend | null;
}

export function measureNow(m: ReviewMeasure): MeasureNow {
  const last = m.weeks.at(-1);
  const before = m.weeks.at(-2);
  if (m.counting.kind !== "user_messages" || !last) return { count: null, previous: null, trend: null };
  if (!before) return { count: last.count, previous: null, trend: null };
  const trend = last.count > before.count ? "up" : last.count < before.count ? "down" : "flat";
  return { count: last.count, previous: before.count, trend };
}

/** Every measure counts something that costs the user: fewer is better. */
export function trendBadge(trend: Trend): { label: string; tone: Tone } {
  return trend === "up" ? { label: "Growing", tone: "attention" } : trend === "down" ? { label: "Improving", tone: "success" } : { label: "No change", tone: "neutral" };
}

export const TREND_MARK: Record<Trend, string> = { up: "↑", down: "↓", flat: "→" };

/** What the "This week" column says: the count, or the lower bound the evidence gives when the daemon cannot count it. */
export function weekMeasure(s: ReviewSubject): { text: string; title: string } {
  const now = measureNow(s.measure);
  if (now.count !== null) return { text: String(now.count), title: `${s.measure.label}, the last week the review counted` };
  return {
    text: `≥ ${s.weight.occurrences}`,
    title: `The review cannot count “${s.measure.label}”: at least ${plural(s.weight.occurrences, "chat-day")} with it in the evidence`,
  };
}

/** `38 min`, `1 h 14 min`: how long something took, from two instants. */
export function duration(from: string, to: string): string {
  const ms = Date.parse(to) - Date.parse(from);
  if (!Number.isFinite(ms) || ms < 0) return "";
  const minutes = Math.max(1, Math.round(ms / 60000));
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return `${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ""}`;
}

/** `$1.24`: the agent's session cost as its last turn reported it; empty when it reported none. */
function cost(usd: number | undefined): string {
  if (usd === undefined || usd < 0.005) return "";
  return `$${usd.toFixed(2)}`;
}

/** The agent, model, time and cost of a code fix, as the daemon reports them: `Claude · opus · 38 min · $1.24`. */
export function codeFixLine(fix: ReviewCodeFix, now: string): string {
  const time = fix.started_at ? duration(fix.started_at, fix.finished_at ?? now) : "";
  return [
    AGENTS[fix.agent],
    fix.model,
    time && (fix.finished_at || fix.state !== "preparing" ? time : `${time} so far`),
    cost(fix.cost_usd),
  ]
    .filter(Boolean)
    .join(" · ");
}

export type FixIcon = "file" | "pr" | "steps" | "preparing" | "alert" | "pending";

/** The "Fix" column of a row. */
export function fixSummary(s: ReviewSubject, now: string): { icon: FixIcon; text: string } {
  const fix = s.fix;
  switch (fix.kind) {
    case "instruction":
      return { icon: "file", text: `${plural(fix.agents.length, "file")} · +1` };
    case "permission":
      return { icon: "file", text: "1 file · +1 rule" };
    case "external":
      return { icon: "steps", text: `Proposal · ${plural(fix.steps.length, "step")}` };
    case "code": {
      const code = s.code_fix;
      if (!code) return { icon: "pending", text: "Not prepared yet" };
      if (code.state === "preparing") {
        const time = code.started_at ? duration(code.started_at, now) : "";
        return { icon: "preparing", text: time ? `Preparing · ${time}` : "Preparing" };
      }
      if (code.state === "failed") return { icon: "alert", text: "Failed" };
      if (code.state === "not_started") return { icon: "alert", text: "Not started" };
      const open = code.pull_requests.filter((p) => !p.closed_at && !p.merged_at);
      const shown = open.length ? open : code.pull_requests;
      const draft = shown.every((p) => p.draft);
      if (shown.length === 1) return { icon: "pr", text: `PR #${shown[0]!.number}${draft ? " · draft" : ""}` };
      return { icon: "pr", text: `${shown.length} ${draft ? "draft " : ""}PRs` };
    }
  }
}

export type Primary = { action: "apply" | "done" | "prepare"; label: string; disabled: string | null };

/**
 * The decision a subject's main button offers. A code subject's Apply waits for its draft; one never
 * prepared, or whose agent could not start, offers Prepare now instead; a failed one is carried on
 * by the user with its agent, so its Apply stays unavailable.
 */
export function primaryAction(s: ReviewSubject): Primary {
  const prepare = (): Primary =>
    s.state === "later"
      ? { action: "prepare", label: "Prepare now", disabled: "It is postponed: undo Later to prepare its fix now" }
      : { action: "prepare", label: "Prepare now", disabled: null };
  switch (s.fix.kind) {
    case "instruction":
      return { action: "apply", label: "Apply", disabled: null };
    case "permission":
      return { action: "apply", label: "Allow", disabled: null };
    case "external":
      return { action: "done", label: "I did it", disabled: null };
    case "code": {
      const code = s.code_fix;
      if (!code || code.state === "not_started") return prepare();
      if (code.state === "preparing") return { action: "apply", label: "Apply", disabled: "Its agent is still preparing the draft pull request" };
      if (code.state === "failed") return { action: "apply", label: "Apply", disabled: "No draft pull request to apply: carry on with its agent in its workspace" };
      return { action: "apply", label: "Apply", disabled: null };
    }
  }
}

/** The lines applying these instructions adds, by file: one diff for several instructions. */
export function instructionDiff(subjects: ReviewSubject[]): Array<{ agent: AgentKind; path: string; lines: string[] }> {
  const files = new Map<AgentKind, string[]>();
  for (const s of subjects) {
    if (s.fix.kind !== "instruction") continue;
    for (const agent of s.fix.agents) files.set(agent, [...(files.get(agent) ?? []), s.fix.line]);
  }
  return [...files].map(([agent, lines]) => ({ agent, path: INSTRUCTION_FILES[agent], lines }));
}

/**
 * Why an undo left something in the user's files: its decision's writes the daemon could not take
 * back (the user changed them, or the agent reads another file now). Null when all were taken back.
 */
export function leftAfterUndo(info: Pick<ReviewsInfo, "subjects">, decisionId: string): string | null {
  const decision = info.subjects.flatMap((s) => s.decisions).find((d) => d.id === decisionId);
  const left = (decision?.writes ?? []).filter((w) => w.left);
  if (!left.length) return null;
  return `Undone, but left in ${left.map((w) => `${w.path}: ${w.left}`).join("; ")}. Remove it there by hand if you want it gone.`;
}

/** The subjects shown in one kind, and how many of each kind are open. */
export function kindCounts(open: ReviewSubject[]): Record<ReviewSubjectKind, number> {
  const counts = { instruction: 0, permission: 0, code: 0, external: 0 };
  for (const s of open) counts[kindOf(s)] += 1;
  return counts;
}

/** The next row J or K moves to, staying on the ends; the first row when none has focus. */
export function stepFocus(ids: string[], current: string | null, step: 1 | -1): string | null {
  if (!ids.length) return null;
  const index = current === null ? -1 : ids.indexOf(current);
  if (index < 0) return ids[0]!;
  return ids[Math.min(ids.length - 1, Math.max(0, index + step))]!;
}

/** A decided subject's row: what was decided, and when or why. */
export function decidedLine(s: ReviewSubject): { label: string; tone: Tone; detail: string } {
  const decision = standingDecision(s);
  const when = decision ? shortWhen(decision.recorded_at) : "";
  switch (s.state) {
    case "applied":
      return { label: "Applied", tone: "success", detail: decision?.note ? `“${decision.note}”` : when };
    case "declined":
      return { label: "Declined", tone: "neutral", detail: decision?.note ? `“${decision.note}”` : when };
    case "later":
      return { label: "Later", tone: "neutral", detail: decision?.note ? `“${decision.note}”` : "Back next review" };
    case "done":
      return { label: "Done by you", tone: "success", detail: decision?.note ? `“${decision.note}”` : when };
    case "withdrawn":
      return { label: "Withdrawn", tone: "neutral", detail: "No effect after two weeks" };
    case "open":
      return { label: "Open", tone: "neutral", detail: "" };
  }
}

/** `Mon 09:12`, in local time. */
export function shortWhen(iso: string): string {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return "";
  return `${t.toLocaleDateString("en-US", { weekday: "short" })} ${t.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;
}

/** What a decided subject's row offers: Undo for what can be taken back, Reopen for a decline, Decide now for Later. */
export function decidedAction(s: ReviewSubject): { label: string; kind: "undo" | "open" } | null {
  const decision = standingDecision(s);
  switch (s.state) {
    case "applied":
      return decision ? { label: "Undo", kind: "undo" } : null;
    case "done":
      return decision ? { label: "Not done", kind: "undo" } : null;
    // A code subject's decline closed its drafts and archived its workspace: it cannot be undone.
    case "declined":
      return decision && !s.code_fix?.closed_by ? { label: "Reopen", kind: "undo" } : null;
    case "later":
      return { label: "Decide now", kind: "open" };
    default:
      return null;
  }
}

export interface MovedRow {
  move: ReviewMove;
  subject: ReviewSubject | null;
  title: string;
  value: string;
  badge: { label: string; tone: Tone };
}

const MOVE_BADGE: Record<ReviewMove["kind"], { label: string; tone: Tone }> = {
  new: { label: "New", tone: "accent" },
  up: { label: "Growing", tone: "attention" },
  down: { label: "Improving", tone: "success" },
  withdrawn: { label: "Withdrawn", tone: "neutral" },
  returned: { label: "Back: worse", tone: "attention" },
};

/** "What moved" at the latest weekly count, with the subject each move names. */
export function movedRows(info: Pick<ReviewsInfo, "moved" | "subjects">): MovedRow[] {
  const byId = new Map(info.subjects.map((s) => [s.id, s]));
  return info.moved.map((move) => {
    const subject = byId.get(move.subject_id) ?? null;
    const value =
      move.from !== null && move.to !== null ? `${move.from} → ${move.to}` : move.to !== null ? String(move.to) : move.from !== null ? String(move.from) : "";
    return { move, subject, title: subject?.title ?? "A subject no longer listed", value, badge: MOVE_BADGE[move.kind] };
  });
}

/** What a permission lets the agent do, in one line. */
export function permissionLine(rule: string, agent: AgentKind): string {
  return `${AGENTS[agent]} may use ${rule} without asking you, in every workspace on this Mac. Undo removes the rule, and it asks again.`;
}

/** The text an external subject's Copy puts on the clipboard. */
export function stepsText(system: string, steps: string[]): string {
  return [`In ${system}:`, ...steps.map((step, i) => `${i + 1}. ${step}`)].join("\n");
}
