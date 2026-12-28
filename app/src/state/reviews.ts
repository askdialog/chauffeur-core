import type { ReviewSubject } from "@chauffeur/protocol";
import { canUndo, leftAfterUndo, needsDraft, standingDecision } from "@/lib/reviewSubjects";
import { errorMessage } from "@/lib/rpc";
import { changeReviews, client, loadReviews, openReviewConversation, toast, useApp } from "./app";
import { useProposalAnswer, useProposalNote } from "./inbox";

export function openMoment(workspace: string, chat: string, seq?: number) {
  void openReviewConversation(workspace, chat, seq).catch((error) => toast(`Could not open the conversation: ${errorMessage(error)}`, "error"));
}

export async function undoReview(id: string) {
  try {
    const info = await changeReviews(() => client.call("reviews.undo", { decision_id: id }));
    for (const [subject, attempt] of attempts) if (attempt.key === id) attempts.delete(subject);
    toast(leftAfterUndo(info, id) ?? "Answer undone");
  } catch (error) {
    toast(`Could not undo your answer: ${errorMessage(error)}`, "error");
  }
}

export async function prepareReview(s: ReviewSubject) {
  const key = `subject:${s.id}`;
  if (key in useProposalAnswer.getState()) return;
  useProposalAnswer.setState({ [key]: true });
  try {
    await changeReviews(() => client.call("reviews.prepare_fix", { subject_id: s.id }));
  } catch (error) {
    toast(`Could not prepare the draft: ${errorMessage(error)}`, "error");
  } finally {
    useProposalAnswer.setState(({ [key]: _, ...rest }) => rest, true);
  }
}

// A lost reply can be retried with the same key until the answer changes.
const attempts = new Map<string, { answer: string; key: string }>();
const accepted = { instruction: "Added the instruction", permission: "Allowed the rule", external: "Marked done", code: "Marked ready for review" };

export async function decideReview(s: ReviewSubject, yes: boolean) {
  const key = `subject:${s.id}`;
  const { answeringReviews } = useApp.getState();
  if (answeringReviews.has(s.id) || key in useProposalAnswer.getState() || (yes && needsDraft(s))) return;
  const action = !yes ? "decline" : s.fix.kind === "external" ? "done" : "apply";
  const note = useProposalNote.getState()[key]?.trim() || null;
  const answer = JSON.stringify([s.last_proposed, action, note]);
  const prior = attempts.get(s.id);
  const attempt = prior?.answer === answer ? prior : { answer, key: crypto.randomUUID() };
  attempts.set(s.id, attempt);
  useApp.setState({ answeringReviews: new Set(answeringReviews).add(s.id) });
  try {
    const info = await changeReviews(() => client.call("reviews.decide", {
      subject_ids: [s.id], fix: s.fix, action, note, idempotency_key: attempt.key,
    }));
    attempts.delete(s.id);
    useProposalNote.setState(({ [key]: _, ...rest }) => rest, true);
    const updated = info.subjects.find((one) => one.id === s.id);
    const decision = updated && standingDecision(updated);
    const undo = updated && decision && canUndo(updated) ? { label: "Undo", run: () => void undoReview(decision.id) } : undefined;
    const left = updated?.code_fix?.left?.join(" ");
    toast(left || `${yes ? accepted[s.fix.kind] : "Declined"}: ${s.title}`, "info", undo);
  } catch (error) {
    loadReviews();
    toast(`Could not answer “${s.title}”: ${errorMessage(error)}`, "error");
  } finally {
    useApp.setState((state) => {
      const remaining = new Set(state.answeringReviews);
      remaining.delete(s.id);
      return { answeringReviews: remaining };
    });
  }
}
