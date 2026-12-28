import { useEffect, useState } from "react";
import { isOpen, pastAnswers } from "@/lib/reviewSubjects";
import { plural, reportsNewestFirst, shortDay } from "@/lib/reviews";
import { errorMessage } from "@/lib/rpc";
import { changeReviews, client, loadReviews, showPage, toast, useApp } from "@/state/app";
import { openMoment, undoReview } from "@/state/reviews";
import { BackToAutomations } from "./automations/common";
import { ReviewSettings } from "./automations/ReviewSettings";
import { PullRequests } from "./ReviewProposal";
import { Button, Spinner } from "./ui";

export function ReviewsPage() {
  const info = useApp((s) => s.reviews);
  const error = useApp((s) => s.reviewsError);
  const [retrying, setRetrying] = useState(false);
  useEffect(loadReviews, []);

  async function retry() {
    setRetrying(true);
    try {
      await changeReviews(() => client.call("reviews.refresh", {}));
    } catch (error) {
      toast(`Could not try the weekly review again: ${errorMessage(error)}`, "error");
    } finally {
      setRetrying(false);
    }
  }

  const count = info?.subjects.filter(isOpen).length ?? 0;
  const answers = pastAnswers(info?.subjects ?? []);
  const reports = reportsNewestFirst(info?.reports ?? []);
  return (
    <section className="flex min-h-0 flex-1 flex-col" data-testid="weekly-review">
      <header className="flex h-11 shrink-0 items-center gap-2 border-b border-line px-4" data-tauri-drag-region>
        <BackToAutomations />
        <h1 className="truncate text-[13px] font-semibold">Weekly review</h1>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto p-5">
        <div className="mx-auto max-w-[720px] space-y-5 text-[12.5px] text-fg">
          {count > 0 && <Button onClick={() => showPage("inbox")}>Open Inbox · {plural(count, "proposal")} to decide</Button>}
          {error && <div role="alert" className="text-danger">Could not read the reviews. {error} <Button size="sm" onClick={loadReviews}>Retry</Button></div>}
          {info?.last_error && !info.running && (
            <div role="alert" className="flex items-center justify-between gap-3 rounded-md border border-danger/30 bg-danger/10 p-3 text-danger">
              <p className="wrap-anywhere selectable">The analysis failed. {info.last_error}</p>
              <Button size="sm" busy={retrying} onClick={() => void retry()}>Try again</Button>
            </div>
          )}
          {info?.running && <p className="text-muted">Reading your reviews…</p>}
          <section>
            <h2 className="mb-2 text-[14px] font-semibold">Settings</h2>
            <ReviewSettings />
          </section>
          {!info && !error && <Spinner />}
          {info && <>
            <section>
              <h2 className="mb-2 text-[14px] font-semibold">Your answers</h2>
              {!answers.length && <p className="text-muted">Your answers in the Inbox will appear here.</p>}
              {answers.map(({ subject, decision, at, label, undoable }) => (
                <div key={`${subject.id}:${decision?.id ?? "github"}`} className="flex items-start gap-3 border-t border-line py-3">
                  <div className="min-w-0 flex-1 space-y-1 wrap-anywhere selectable">
                    <p className="text-muted">{shortDay(at)} · {label}</p>
                    <p className="font-medium">{subject.title}</p>
                    {decision?.note && <p>{decision.note}</p>}
                    {decision?.writes?.filter((w) => w.subject_id === subject.id).map((w) => (
                      <p key={w.path}><code>{w.path}</code> · {w.text} {w.left}</p>
                    ))}
                    {subject.code_fix && <PullRequests code={subject.code_fix} />}
                    {subject.code_fix?.left?.map((why) => <p key={why} className="text-attention">{why}</p>)}
                  </div>
                  {decision && undoable && <Button size="sm" onClick={() => void undoReview(decision.id)}>
                    {decision.subject_ids.length > 1 ? `Undo all ${decision.subject_ids.length}` : "Undo"}
                  </Button>}
                </div>
              ))}
            </section>
            <section>
              <h2 className="mb-2 text-[14px] font-semibold">Past reviews</h2>
              {!reports.length && <p className="text-muted">No reviews yet.</p>}
              {reports.map((report) => (
                <button key={report.id} className="flex w-full items-center gap-3 border-t border-line py-3 text-left hover:text-accent disabled:text-muted"
                  disabled={!report.workspace_id || !report.chat_id}
                  onClick={() => openMoment(report.workspace_id!, report.chat_id!)}>
                  <span className="w-12 shrink-0 text-muted">{shortDay(report.date)}</span>
                  <span className="min-w-0 flex-1 truncate">{report.title || (report.kind === "weekly" ? "Weekly review" : "Daily review")}</span>
                  {report.archived && <span className="text-muted">Archived</span>}
                  {report.status !== "complete" && <span className="text-muted">{report.status}</span>}
                </button>
              ))}
            </section>
          </>}
        </div>
      </div>
    </section>
  );
}
