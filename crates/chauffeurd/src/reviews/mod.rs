//! Derived review insights are replaceable; explicit user decisions are durable and independent.
use crate::{
    Daemon, Error, Result,
    store::{Store, now},
};
use chauffeur_protocol::reviews::*;
use chauffeur_protocol::sidecar::{AgentAskParams, AgentAskResult, SidecarCall};
use chrono::{Datelike, Days, Local, NaiveDate, TimeZone};
use rusqlite::OptionalExtension;
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
    time::Duration,
};

mod allow_rules;
mod analysis;
mod code_fixes;
mod data;
mod fixes;
mod subjects;
#[cfg(test)]
pub(crate) mod tests;

#[derive(Default)]
pub(crate) struct ReviewInsights {
    running: Mutex<bool>,
    pr_reads: Mutex<HashMap<String, std::time::Instant>>,
}

pub fn info(d: &Daemon) -> Result<ReviewsInfo> {
    let today = Local::now().date_naive();
    let (subjects, counted_week, moved) = subjects::list(&d.store, Local::now())
        .and_then(|subjects| {
            let (week, moved) = subjects::moved(&d.store, &subjects)?;
            Ok((subjects, week, moved))
        })
        .unwrap_or_else(|error| {
            tracing::warn!(%error, "could not read the review subjects");
            (Vec::new(), None, Vec::new())
        });
    let projection = data::projection(&d.store)?;
    let seq = data::source_seq(&d.store)?;
    let reports = data::reports(&d.store)?;
    let eligible = data::has_completed_text(&d.store)?;
    let last_error = d.store.kv_get("reviews.error")?;
    let mut sunday = today + Days::new(u64::from(6 - today.weekday().num_days_from_monday()));
    if sunday == today && chrono::Timelike::hour(&Local::now()) >= 18 {
        sunday = sunday + Days::new(7);
    }
    let next = sunday
        .and_hms_opt(18, 0, 0)
        .and_then(|t| Local.from_local_datetime(&t).earliest());
    Ok(ReviewsInfo {
        auto_refresh_enabled: false,
        source_seq: seq,
        stale: projection.as_ref().map_or(eligible, |p| {
            p.source_seq != seq
                || p.source_coverage.len() != 28
                || p.source_coverage
                    .last()
                    .is_none_or(|c| c.date != today.to_string())
        }),
        projection,
        reports,
        followups: data::followups(&d.store)?,
        running: *d.review_insights.running.lock().unwrap(),
        last_error,
        coverage_start: (today - Days::new(27)).to_string(),
        coverage_end: today.to_string(),
        next_weekly: if d.settings.get().daily_review.enabled {
            next.map(|t| t.to_rfc3339())
        } else {
            None
        },
        moved,
        counted_week,
        subjects,
        not_started: crate::daily_review::not_started(d)?,
    })
}

/// Records a decision on subjects; applying a personal instruction or a permission writes it in
/// the agent's own files first. On a code subject, Apply marks its draft pull requests ready for
/// review and Decline stops its agent, closes them and archives its workspace.
/// Where a decision comes from: the Mac (the app, the CLI), or the phone through the mobile host.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Origin {
    Mac,
    Phone,
}

/// A permission is granted on the Mac only: the phone may read it, decline it or postpone it, never
/// apply it. A choice awaiting Justin, not one of his decisions; `false` lifts it.
pub(crate) const PERMISSIONS_STAY_ON_THE_MAC: bool = true;

/// The refusal of `PERMISSIONS_STAY_ON_THE_MAC`, which the phone shows on the card.
pub const PERMISSION_ON_THE_MAC: &str =
    "Allow this on your Mac: a permission is granted from Chauffeur on the Mac, not from the phone";

pub async fn decide(
    d: &Arc<Daemon>,
    params: ReviewDecideParams,
    origin: Origin,
) -> Result<ReviewsInfo> {
    let _fixes = code_fixes::lock().await;
    let recorded = subjects::decide(
        &d.store,
        &|| crate::global_instructions::Homes::of(d),
        params,
        &now(),
        origin,
    )?;
    if let Some(decision) = recorded {
        Box::pin(code_fixes::after_decision(d, &decision)).await?;
    }
    info(d)
}

/// Undoes a decision, taking back what applying it wrote while it is still there as written; a
/// code subject's pull requests go back to draft.
pub async fn undo(d: &Arc<Daemon>, params: ReviewUndoParams) -> Result<ReviewsInfo> {
    let _fixes = code_fixes::lock().await;
    if let Some(decision) = subjects::decisions(&d.store)?
        .into_iter()
        .find(|decision| decision.id == params.decision_id)
    {
        Box::pin(code_fixes::before_undo(d, &decision)).await?;
    }
    subjects::undo(
        &d.store,
        &|| crate::global_instructions::Homes::of(d),
        &params.decision_id,
        &now(),
    )?;
    info(d)
}

/// Starts preparing a code subject's fix that was never prepared or could not start.
pub async fn prepare_fix(d: &Arc<Daemon>, params: ReviewPrepareFixParams) -> Result<ReviewsInfo> {
    Box::pin(code_fixes::request(d, &params.subject_id)).await?;
    info(d)
}

/// The weekly review's preparation of code fixes, after its count.
pub(crate) async fn prepare_fixes(d: &Arc<Daemon>) -> Result<()> {
    code_fixes::prepare_due(d).await
}

/// At start, carries each code fix on from where a stopped daemon left it.
pub(crate) async fn resume_fixes(d: &Arc<Daemon>) -> Result<()> {
    code_fixes::resume(d).await?;
    reconcile_fixes(d).await
}

pub(crate) use code_fixes::{
    protected_branches, prs_read, reconcile_fixes, turn_ended as fix_turn_ended, unattended,
};

/// Counts the subjects' measures again for the weekly review of `sunday`, and withdraws applied
/// fixes without effect.
pub(crate) fn weekly_count(d: &Daemon, sunday: NaiveDate) -> Result<()> {
    subjects::weekly(
        &d.store,
        &|| crate::global_instructions::Homes::of(d),
        sunday,
    )
}

/// Whether the weekly review of `sunday` gave its report.
pub(crate) fn weekly_reported(d: &Daemon, sunday: NaiveDate) -> Result<bool> {
    let id = format!("weekly:{sunday}");
    Ok(data::reports(&d.store)?
        .iter()
        .any(|report| report.id == id && report.status == ReviewReportStatus::Complete))
}

pub(crate) fn latest_reported(
    d: &Daemon,
    since: NaiveDate,
    until: NaiveDate,
) -> Result<Option<NaiveDate>> {
    Ok(data::reports(&d.store)?
        .into_iter()
        .filter(|r| r.kind == ReviewCadence::Weekly && r.status == ReviewReportStatus::Complete)
        .filter_map(|r| r.date.parse::<NaiveDate>().ok())
        .find(|day| (since..=until).contains(day)))
}

/// Tells the phone the weekly review of `sunday` is ready (`RegistryEvent::WeeklyReviewReady`),
/// once its subjects are counted and their fixes started, when one is open to decide.
pub(crate) fn announce_weekly(d: &Daemon, sunday: NaiveDate) -> Result<bool> {
    let open = subjects::list(&d.store, Local::now())?
        .iter()
        .any(subjects::is_open);
    if open {
        d.events.registry(
            chauffeur_protocol::events::RegistryEvent::WeeklyReviewReady {
                week: sunday.to_string(),
            },
        );
    }
    Ok(open)
}

pub(crate) fn subject_decisions(store: &Store) -> Result<Vec<ReviewDecision>> {
    subjects::decisions(store)
}

/// A projection made while the report was streaming can list it without having
/// read its final turn.
pub(crate) fn analysed(d: &Daemon, week: NaiveDate) -> Result<bool> {
    let Some(projection) = data::projection(&d.store)? else {
        return Ok(false);
    };
    if !projection.report_ids.contains(&format!("weekly:{week}")) {
        return Ok(false);
    }
    let ended = d.store.with(|c| c.query_row(&format!(
        "SELECT MAX(seq) FROM events WHERE chat_id=(
           SELECT id FROM chats WHERE workspace_id=(SELECT workspace_id FROM weekly_reviews WHERE day=?1)
           ORDER BY created_at,id LIMIT 1) AND {}='turn_ended'", crate::store::EVENT_TYPE),
        [week.to_string()], |r| r.get::<_,Option<i64>>(0)))?;
    Ok(ended.is_some_and(|seq| seq <= projection.source_seq))
}

pub fn refresh(d: &Arc<Daemon>) -> Result<ReviewsInfo> {
    start_refresh(d, None)?;
    info(d)
}

pub(crate) fn refreshing(d: &Daemon) -> bool {
    *d.review_insights.running.lock().unwrap()
}

pub(crate) fn start_refresh(d: &Arc<Daemon>, week: Option<NaiveDate>) -> Result<()> {
    if d.paths.home.join("worker").exists() {
        return Err(Error::Unavailable(
            "Review insights run on your desktop".into(),
        ));
    }
    if !data::has_completed_text(&d.store)? {
        return Err(Error::Unavailable(
            "No review text has finished in the last 28 days; wait for a review to finish".into(),
        ));
    }
    let mut running = d.review_insights.running.lock().unwrap();
    if *running {
        return Ok(());
    }
    *running = true;
    let d = d.clone();
    tokio::spawn(async move {
        let result = analyse(&d, week).await;
        if let Err(error) = result {
            let _ = d.store.kv_set("reviews.error", &error.to_string());
            if let Some(week) = week {
                let _guard = d.review_settings_lock.lock().await;
                if let Err(error) = crate::daily_review::analysis_failed(&d, week, &error) {
                    tracing::warn!(%error, "could not schedule another review analysis");
                }
            }
            tracing::warn!(%error, "could not refresh review insights");
        } else {
            let _ = d.store.kv_delete("reviews.error");
        }
        *d.review_insights.running.lock().unwrap() = false;
        d.events
            .registry(chauffeur_protocol::events::RegistryEvent::ReviewsChanged);
        crate::daily_review::analysis_finished();
    });
    Ok(())
}

async fn analyse(d: &Arc<Daemon>, week: Option<NaiveDate>) -> Result<()> {
    let settings = d.settings.get();
    let default = if let Some(agent) = settings.daily_review.agent {
        crate::chats::agent_choice(d, agent)?
    } else {
        crate::chats::default_choice(d)?
    };
    let model = settings
        .daily_review
        .model
        .clone()
        .or_else(|| (!default.model.is_empty()).then_some(default.model));
    let read = d.clone();
    let mut input = tokio::task::spawn_blocking(move || data::input(&read))
        .await
        .map_err(|e| Error::Internal(e.into()))??;
    if let Some(week) = week
        && !input.reports.iter().any(|r| {
            r.kind == ReviewCadence::Weekly
                && r.date == week.to_string()
                && r.status == ReviewReportStatus::Complete
        })
    {
        return Err(Error::Unavailable(format!(
            "The weekly report for {week} is unavailable; retry when it is complete"
        )));
    }
    let request = SidecarCall::AgentAsk(AgentAskParams {
        agent: default.agent,
        model,
        effort: default.effort,
        instructions: analysis::INSTRUCTIONS.into(),
        request: std::mem::take(&mut input.request),
        timeout_ms: 600_000,
    });
    let answer = tokio::select! {
        _ = d.shutdown.cancelled() => return Err(Error::Unavailable("Review insights were interrupted; refresh to retry".into())),
        result = tokio::time::timeout(Duration::from_secs(630), d.chats.sidecar.call(request)) =>
            result.map_err(|_|Error::Unavailable("Review insights timed out; refresh to retry".into()))??,
    };
    let answer: AgentAskResult = serde_json::from_value(answer)?;
    let projection = analysis::parse(&answer.text, &input, data::projection(&d.store)?.as_ref())?;
    // First: an analysis whose proposals are lost is one to make again.
    let proposed = analysis::subjects(&answer.text, &input, &subjects::stored(&d.store)?)?;
    subjects::merge(&d.store, proposed, Local::now())?;
    d.store
        .kv_set("reviews.projection", &serde_json::to_string(&projection)?)
}

pub fn follow_up(d: &Daemon, params: ReviewFollowUpParams) -> Result<ReviewsInfo> {
    let note = params.note.trim();
    if note.chars().count() < 10 || note.chars().count() > 6000 {
        return Err(Error::BadRequest(
            "Describe the decision or result in 10–6000 characters".into(),
        ));
    }
    if uuid::Uuid::parse_str(&params.idempotency_key).is_err() {
        return Err(Error::BadRequest(
            "The follow-up request ID is invalid; open Automations › Weekly review and try again"
                .into(),
        ));
    }
    // A committed retry still succeeds after its original evidence or projection was deleted.
    let existing: Option<String> = d.store.with(|c| {
        c.query_row(
            "SELECT json FROM review_followups WHERE id=?1",
            [&params.idempotency_key],
            |r| r.get(0),
        )
        .optional()
    })?;
    if let Some(existing) = existing {
        let old: ReviewFollowUp = serde_json::from_str(&existing)?;
        if old.experiment_id == params.experiment_id
            && old.status == params.status
            && old.note == note
            && old.source.as_ref().map(|s| s.source_seq) == params.source_seq
        {
            return info(d);
        }
        return Err(Error::Conflict(
            "This follow-up request was already used for another update; submit a new update"
                .into(),
        ));
    }
    let projection = data::projection(&d.store)?.ok_or_else(|| {
        Error::NotFound(
            "Review insights are not available; open Automations › Weekly review".into(),
        )
    })?;
    if !projection
        .experiments
        .iter()
        .any(|e| e.id == params.experiment_id)
    {
        return Err(Error::NotFound(
            "This recommendation is no longer available; open Automations › Weekly review".into(),
        ));
    }
    let source = params
        .source_seq
        .map(|seq| data::evidence(&d.store, seq))
        .transpose()?
        .flatten();
    if params.source_seq.is_some() && source.as_ref().is_none_or(|s| s.quote.is_empty()) {
        return Err(Error::BadRequest(
            "The evidence source is unavailable; choose another source".into(),
        ));
    }
    if params.status == Some(ReviewRecommendationStatus::ObservedEffect)
        && (source.is_none()
            || note.chars().count() < 20
            || !note.chars().any(|c| c.is_ascii_digit()))
    {
        return Err(Error::BadRequest("An observed effect needs a dated evidence source and a note describing its measurement".into()));
    }
    let followup = ReviewFollowUp {
        id: params.idempotency_key,
        experiment_id: params.experiment_id,
        status: params.status,
        note: note.into(),
        source,
        recorded_at: now(),
    };
    let json = serde_json::to_string(&followup)?;
    let conflict=d.store.with(|c| {
        let tx=c.unchecked_transaction()?;
        let mut conflict=false;
        let existing:Option<String>=tx.query_row("SELECT json FROM review_followups WHERE id=?1",[&followup.id],|r|r.get(0)).optional()?;
        if let Some(existing)=existing {
            let old:ReviewFollowUp=serde_json::from_str(&existing).map_err(|e|rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?;
            if old.experiment_id!=followup.experiment_id || old.note!=followup.note || old.status!=followup.status || old.source.as_ref().map(|s|s.source_seq)!=followup.source.as_ref().map(|s|s.source_seq) {
                conflict=true;
            }
        } else {
            tx.execute("INSERT INTO review_followups(id,experiment_id,json,recorded_at) VALUES(?1,?2,?3,?4)",rusqlite::params![followup.id,followup.experiment_id,json,followup.recorded_at])?;
        }
        tx.commit()?;
        Ok(conflict)
    })?;
    if conflict {
        return Err(Error::Conflict(
            "This follow-up request was already used for another update; submit a new update"
                .into(),
        ));
    }
    info(d)
}

pub(crate) fn followups(store: &Store) -> Result<Vec<ReviewFollowUp>> {
    data::followups(store)
}
