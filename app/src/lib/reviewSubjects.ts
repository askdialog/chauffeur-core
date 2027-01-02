// Shared with the phone, including the weekly list and its action labels.
import type {
  AgentKind,
  ReviewDecision,
  ReviewMeasure,
  ReviewMove,
  ReviewSubject,
  ReviewSubjectKind,
  ReviewsInfo,
} from "@chauffeur/protocol";
import { dayRange, plural, type Tone } from "./reviews";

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

function githubAnswer(s: ReviewSubject) {
  const prs = s.code_fix?.pull_requests;
  if (!prs?.length) return null;
  let at = "";
  for (const pr of prs) {
    const end = pr.merged_at || pr.closed_at;
    if (!end) return null;
    if (!at || Date.parse(end) > Date.parse(at)) at = end;
  }
  return { at, label: prs.some((p) => p.merged_at) ? "Merged on GitHub" : "Closed on GitHub" };
}

export const isOpen = (s: ReviewSubject): boolean => s.state === "open" && !githubAnswer(s);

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
  return `${AGENTS[agent]} may use ${rule} without asking you, in every workspace on this computer. Undo removes the rule, and it asks again.`;
}

/** The text an external subject's Copy puts on the clipboard. */
export function stepsText(system: string, steps: string[]): string {
  return [`In ${system}:`, ...steps.map((step, i) => `${i + 1}. ${step}`)].join("\n");
}

export function frequency(s: ReviewSubject): string {
  const { count, previous } = measureNow(s.measure);
  if (count === null) return `${plural(s.weight.occurrences, "moment")} seen`;
  if (count) return `${plural(count, "time")} last week${previous === null ? "" : `, ${previous || "none"} the week before`}`;
  const month = s.measure.weeks.slice(-4).reduce((sum, week) => sum + week.count, 0);
  if (month) return `${plural(month, "time")} in the last 4 weeks, none in the last one`;
  return `${plural(s.evidence.length, "moment")} seen`;
}

export function needsDraft(s: ReviewSubject): string | null {
  if (s.fix.kind !== "code") return null;
  const code = s.code_fix;
  if (code?.state === "preparing") return "The agent is still working on the draft.";
  if (code?.state === "draft_ready" && code.pull_requests.some((p) => p.draft && !p.ready_at && !p.closed_at && !p.merged_at)) return null;
  return "There is no open draft to mark ready.";
}

export function canUndo(s: ReviewSubject): boolean {
  if (s.code_fix?.pull_requests.some((p) => p.merged_at || p.closed_at)) return false;
  return decidedAction(s)?.kind === "undo";
}

export function pastAnswers(subjects: ReviewSubject[]) {
  return subjects.flatMap((subject) => {
    const latest = standingDecision(subject);
    const github = subject.state === "open" && githubAnswer(subject);
    const answers: { subject: ReviewSubject; decision: ReviewDecision | null; at: string; label: string; undoable: boolean }[] = [];
    if (github) answers.push({ subject, ...github, decision: null, undoable: false });
    for (const decision of subject.decisions) {
      const current = decision === latest;
      // Undoing a group leaves an instruction already taken back for lack of effect as it was.
      const takenBack = subject.withdrawal && decision === subject.decisions.at(-1);
      if (decision.action === "later" || (decision.undone_at && !takenBack)) continue;
      const at = takenBack ? subject.withdrawal!.at : decision.recorded_at;
      const label = takenBack ? "Taken back after two weeks with no effect" : { apply: "Accepted", decline: "Declined", done: "Done" }[decision.action];
      answers.push({ subject, decision, at, label, undoable: current && canUndo(subject) });
    }
    return answers;
  }).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}
