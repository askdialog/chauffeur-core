//! The subjects of the weekly reviews: each with its evidence, a measure the daemon counts again
//! from the event log, a prepared fix and the user's decisions (docs/adr/reviews-subjects-and-decisions.md).
//!
//! The model proposes a subject; the daemon keeps it under a stable id, counts its measure, sorts
//! by weight and records decisions. Deciding only records state here: nothing is written outside
//! the daemon's store and no agent is started.
use super::*;
use chrono::{DateTime, Utc};
use rusqlite::params;
use serde::{Deserialize, Serialize};

/// How far back a measure's series goes, when the event log goes that far.
const WEEKS: u64 = 26;
/// A settled subject stays listed this long after its last decision, so it can be undone.
const LISTED_DAYS: i64 = 28;

/// A subject as the daemon keeps it; its state is derived from the decisions.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub(super) struct Stored {
    pub id: String,
    pub title: String,
    pub summary: String,
    pub fix: ReviewFix,
    pub evidence: Vec<ReviewEvidence>,
    pub minutes_each: u32,
    pub cost_reason: String,
    pub measure: ReviewMeasure,
    pub withdrawal: Option<ReviewWithdrawal>,
    pub first_proposed: String,
    pub last_proposed: String,
}

/// The local instant a week of the measures ends: its Sunday at 18:00, when the weekly review runs.
fn week_end(sunday: NaiveDate) -> Result<DateTime<Utc>> {
    Local
        .from_local_datetime(&sunday.and_hms_opt(18, 0, 0).expect("18:00"))
        .earliest()
        .map(|t| t.with_timezone(&Utc))
        .ok_or_else(|| Error::Unavailable(format!("no local 18:00 on {sunday}")))
}

fn stamp(t: DateTime<Utc>) -> String {
    t.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// The Sunday of the latest weekly review at or before `now`.
pub(super) fn latest_week(now: DateTime<Local>) -> Result<NaiveDate> {
    let day = now.date_naive();
    let sunday = day - Days::new(u64::from(day.weekday().num_days_from_sunday()));
    Ok(if week_end(sunday)? > now.with_timezone(&Utc) {
        sunday - Days::new(7)
    } else {
        sunday
    })
}

/// Whether `text`, as the user typed it, matches the phrases.
fn matches(text: &str, phrases: &[String], whole_message: bool) -> bool {
    let typed = crate::find_routines::clean(text)
        .replace("[pasted text]", " ")
        .to_lowercase();
    if whole_message {
        let bare = typed.trim_matches(|c: char| !c.is_alphanumeric());
        return phrases.iter().any(|p| bare == p.to_lowercase());
    }
    phrases.iter().any(|phrase| {
        let phrase = phrase.to_lowercase();
        typed.match_indices(&phrase).any(|(at, _)| {
            let before = typed[..at].chars().next_back();
            let after = typed[at + phrase.len()..].chars().next();
            !before.is_some_and(char::is_alphanumeric) && !after.is_some_and(char::is_alphanumeric)
        })
    })
}

/// Counts each measure for every whole week the event log covers, up to the latest review.
fn count(store: &Store, measures: &mut [&mut ReviewMeasure], now: DateTime<Local>) -> Result<()> {
    if measures.is_empty() {
        return Ok(());
    }
    let first: Option<String> =
        store.with(|c| c.query_row("SELECT MIN(ts) FROM events", [], |r| r.get(0)))?;
    let latest = latest_week(now)?;
    // Oldest first: (Sunday, start, end).
    let mut weeks = Vec::new();
    for back in (0..WEEKS).rev() {
        let sunday = latest - Days::new(7 * back);
        let start = stamp(week_end(sunday - Days::new(7))?);
        if first
            .as_deref()
            .is_some_and(|first| start.as_str() >= first)
        {
            weeks.push((sunday, start, stamp(week_end(sunday)?)));
        }
    }
    let written = match (weeks.first(), weeks.last()) {
        (Some(first), Some(last)) => store.written_between(&first.1, &last.2)?,
        _ => Vec::new(),
    };
    let counted_at = now.with_timezone(&Utc);
    for measure in measures.iter_mut() {
        measure.counted_at = Some(stamp(counted_at));
        let ReviewCounting::UserMessages {
            phrases,
            whole_message,
        } = &measure.counting
        else {
            measure.weeks.clear();
            continue;
        };
        let mut counts = vec![0u32; weeks.len()];
        for message in &written {
            if !matches(&message.text, phrases, *whole_message) {
                continue;
            }
            let week = weeks.partition_point(|(_, _, end)| end.as_str() <= message.at.as_str());
            if let Some(count) = counts.get_mut(week) {
                *count += 1;
            }
        }
        measure.weeks = weeks
            .iter()
            .zip(counts)
            .map(|((sunday, _, _), count)| ReviewMeasureWeek {
                week_end: sunday.to_string(),
                count,
            })
            .collect();
    }
    Ok(())
}

pub(super) fn stored(store: &Store) -> Result<Vec<Stored>> {
    let rows: Vec<String> = store.with(|c| {
        c.prepare("SELECT json FROM review_subjects ORDER BY rowid")?
            .query_map([], |r| r.get(0))?
            .collect()
    })?;
    rows.iter()
        .map(|s| serde_json::from_str(s).map_err(|e| Error::Internal(e.into())))
        .collect()
}

fn save(store: &Store, subjects: &[Stored]) -> Result<()> {
    let at = now();
    let rows = subjects
        .iter()
        .map(|s| Ok((s.id.clone(), serde_json::to_string(s)?)))
        .collect::<Result<Vec<_>>>()?;
    store.with(|c| {
        let tx = c.unchecked_transaction()?;
        for (id, json) in &rows {
            tx.execute(
                "INSERT INTO review_subjects(id,json,updated_at) VALUES(?1,?2,?3)
                 ON CONFLICT(id) DO UPDATE SET json=excluded.json,updated_at=excluded.updated_at",
                params![id, json, at],
            )?;
        }
        tx.commit()
    })
}

pub(crate) fn decisions(store: &Store) -> Result<Vec<ReviewDecision>> {
    let rows: Vec<String> = store.with(|c| {
        c.prepare("SELECT json FROM review_decisions ORDER BY recorded_at,rowid")?
            .query_map([], |r| r.get(0))?
            .collect()
    })?;
    rows.iter()
        .map(|s| serde_json::from_str(s).map_err(|e| Error::Internal(e.into())))
        .collect()
}

/// The subject's latest decision still standing.
fn standing<'a>(id: &str, decisions: &'a [ReviewDecision]) -> Option<&'a ReviewDecision> {
    decisions
        .iter()
        .rev()
        .find(|d| d.undone_at.is_none() && d.subject_ids.iter().any(|s| s == id))
}

/// The weeks that ended by `at`, and those that ended after it: a decision taken on Sunday evening,
/// after the review, is judged on the next two weeks.
fn around<'a>(
    weeks: &'a [ReviewMeasureWeek],
    at: &str,
) -> Result<(Vec<&'a ReviewMeasureWeek>, Vec<&'a ReviewMeasureWeek>)> {
    let mut before = Vec::new();
    let mut after = Vec::new();
    for week in weeks {
        let sunday: NaiveDate = week
            .week_end
            .parse()
            .map_err(|e: chrono::ParseError| Error::Internal(e.into()))?;
        if stamp(week_end(sunday)?).as_str() <= at {
            before.push(week);
        } else {
            after.push(week);
        }
    }
    Ok((before, after))
}

/// A declined subject is worse when the last week counted since the decline is at least twice
/// the last week before it, and higher by 3 or more. An unknown measure is never worse.
fn worse(measure: &ReviewMeasure, declined_at: &str) -> Result<bool> {
    if !matches!(measure.counting, ReviewCounting::UserMessages { .. }) {
        return Ok(false);
    }
    let (before, after) = around(&measure.weeks, declined_at)?;
    Ok(match (before.last(), after.last()) {
        (Some(before), Some(after)) => {
            after.count >= before.count.saturating_mul(2) && after.count >= before.count + 3
        }
        _ => false,
    })
}

fn state(s: &Stored, decisions: &[ReviewDecision]) -> Result<(ReviewSubjectState, bool)> {
    if s.withdrawal.is_some() {
        return Ok((ReviewSubjectState::Withdrawn, false));
    }
    Ok(match standing(&s.id, decisions) {
        None => (ReviewSubjectState::Open, false),
        Some(d) => match d.action {
            ReviewDecisionAction::Apply => (ReviewSubjectState::Applied, false),
            ReviewDecisionAction::Later => (ReviewSubjectState::Later, false),
            ReviewDecisionAction::Done => (ReviewSubjectState::Done, false),
            ReviewDecisionAction::Decline if worse(&s.measure, &d.recorded_at)? => {
                (ReviewSubjectState::Open, true)
            }
            ReviewDecisionAction::Decline => (ReviewSubjectState::Declined, false),
        },
    })
}

/// Distinct chat-days among the evidence: the evidence is already deduplicated that way.
fn weight(s: &Stored) -> ReviewWeight {
    let counted = matches!(s.measure.counting, ReviewCounting::UserMessages { .. })
        .then(|| s.measure.weeks.last().map(|w| w.count))
        .flatten();
    let occurrences = counted.unwrap_or(s.evidence.len() as u32);
    ReviewWeight {
        value: occurrences.saturating_mul(s.minutes_each),
        occurrences,
        counted: counted.is_some(),
        minutes_each: s.minutes_each,
        cost_reason: s.cost_reason.clone(),
    }
}

/// The subjects to show, heaviest first: those of the latest refresh, and any applied or
/// postponed one, or decided in the last 28 days.
pub(super) fn list(store: &Store, now: DateTime<Local>) -> Result<Vec<ReviewSubject>> {
    let decisions = decisions(store)?;
    let latest = store.kv_get("reviews.subjects_at")?;
    let recent = stamp(now.with_timezone(&Utc) - chrono::Duration::days(LISTED_DAYS));
    let mut out = Vec::new();
    for s in stored(store)? {
        let (state, worse_since_declined) = state(&s, &decisions)?;
        let mine: Vec<ReviewDecision> = decisions
            .iter()
            .filter(|d| d.subject_ids.contains(&s.id))
            .cloned()
            .collect();
        let touched = mine
            .iter()
            .map(|d| d.undone_at.as_deref().unwrap_or(&d.recorded_at))
            .chain(s.withdrawal.as_ref().map(|w| w.at.as_str()))
            .any(|at| at >= recent.as_str());
        if latest.as_deref() != Some(s.last_proposed.as_str())
            && !matches!(
                state,
                ReviewSubjectState::Applied | ReviewSubjectState::Later
            )
            && !touched
        {
            continue;
        }
        out.push(ReviewSubject {
            weight: weight(&s),
            id: s.id,
            title: s.title,
            summary: s.summary,
            fix: s.fix,
            evidence: s.evidence,
            measure: s.measure,
            state,
            worse_since_declined,
            decisions: mine,
            withdrawal: s.withdrawal,
            first_proposed: s.first_proposed,
            last_proposed: s.last_proposed,
        });
    }
    out.sort_by(|a, b| {
        b.weight
            .value
            .cmp(&a.weight.value)
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok(out)
}

/// What changed at the latest weekly count, compared with the week before.
pub(super) fn moved(
    store: &Store,
    subjects: &[ReviewSubject],
) -> Result<(Option<String>, Vec<ReviewMove>)> {
    let Some(week) = store.kv_get("reviews.counted_week")? else {
        return Ok((None, Vec::new()));
    };
    let sunday: NaiveDate = week
        .parse()
        .map_err(|e: chrono::ParseError| Error::Internal(e.into()))?;
    let since = stamp(week_end(sunday)?);
    let mut out = Vec::new();
    for s in subjects {
        let kind = |kind, from, to| ReviewMove {
            subject_id: s.id.clone(),
            kind,
            from,
            to,
        };
        if s.first_proposed >= since {
            out.push(kind(
                ReviewMoveKind::New,
                None,
                s.measure.weeks.last().map(|w| w.count),
            ));
        } else if s.withdrawal.as_ref().is_some_and(|w| w.at >= since) {
            out.push(kind(ReviewMoveKind::Withdrawn, None, None));
        } else if s.worse_since_declined {
            out.push(kind(
                ReviewMoveKind::Returned,
                None,
                s.measure.weeks.last().map(|w| w.count),
            ));
        } else if let [.., from, to] = s.measure.weeks.as_slice()
            && to.week_end == week
            && from.count != to.count
        {
            let up = to.count > from.count;
            out.push(kind(
                if up {
                    ReviewMoveKind::Up
                } else {
                    ReviewMoveKind::Down
                },
                Some(from.count),
                Some(to.count),
            ));
        }
    }
    Ok((Some(week), out))
}

/// A subject proposed by the model, checked by the analysis.
pub(super) struct Proposed {
    pub id: String,
    pub title: String,
    pub summary: String,
    pub fix: ReviewFix,
    pub evidence: Vec<ReviewEvidence>,
    pub minutes_each: u32,
    pub cost_reason: String,
    pub label: String,
    pub counting: ReviewCounting,
}

/// Keeps the refresh's subjects under their ids. A subject the user settled keeps the fix and the
/// measure they decided on; a new or changed measure is counted at once, so a subject is born
/// with its past weeks.
pub(super) fn merge(store: &Store, proposed: Vec<Proposed>, now: DateTime<Local>) -> Result<()> {
    let at = stamp(now.with_timezone(&Utc));
    let decisions = decisions(store)?;
    let mut existing: HashMap<String, Stored> = stored(store)?
        .into_iter()
        .map(|s| (s.id.clone(), s))
        .collect();
    let mut changed = Vec::new();
    let mut recount = Vec::new();
    for p in proposed {
        let mut s = match existing.remove(&p.id) {
            Some(mut s) => {
                let open = matches!(
                    state(&s, &decisions)?.0,
                    ReviewSubjectState::Open | ReviewSubjectState::Later
                );
                if open {
                    if s.measure.counting != p.counting {
                        recount.push(changed.len());
                        s.measure.counting = p.counting;
                    }
                    s.measure.label = p.label;
                    s.title = p.title;
                    s.summary = p.summary;
                    s.fix = p.fix;
                    s.minutes_each = p.minutes_each;
                    s.cost_reason = p.cost_reason;
                }
                s.evidence = p.evidence;
                s
            }
            None => {
                recount.push(changed.len());
                Stored {
                    id: p.id,
                    title: p.title,
                    summary: p.summary,
                    fix: p.fix,
                    evidence: p.evidence,
                    minutes_each: p.minutes_each,
                    cost_reason: p.cost_reason,
                    measure: ReviewMeasure {
                        label: p.label,
                        counting: p.counting,
                        weeks: Vec::new(),
                        counted_at: None,
                    },
                    withdrawal: None,
                    first_proposed: at.clone(),
                    last_proposed: at.clone(),
                }
            }
        };
        s.last_proposed = at.clone();
        changed.push(s);
    }
    let mut measures: Vec<&mut ReviewMeasure> = changed
        .iter_mut()
        .enumerate()
        .filter(|(i, _)| recount.contains(i))
        .map(|(_, s)| &mut s.measure)
        .collect();
    count(store, &mut measures, now)?;
    save(store, &changed)?;
    store.kv_set("reviews.subjects_at", &at)
}

/// The weekly count, once per weekly review: counts the measures of the subjects still shown or
/// applied again, then withdraws each applied fix whose measure shows no effect after two weeks.
pub(crate) fn weekly(store: &Store, now: DateTime<Local>) -> Result<()> {
    let week = latest_week(now)?.to_string();
    if store.kv_get("reviews.counted_week")?.as_deref() == Some(week.as_str()) {
        return Ok(());
    }
    let shown: HashSet<String> = list(store, now)?.into_iter().map(|s| s.id).collect();
    let decisions = decisions(store)?;
    let mut subjects: Vec<Stored> = stored(store)?
        .into_iter()
        .filter(|s| shown.contains(&s.id))
        .collect();
    let mut measures: Vec<&mut ReviewMeasure> =
        subjects.iter_mut().map(|s| &mut s.measure).collect();
    count(store, &mut measures, now)?;
    let at = stamp(now.with_timezone(&Utc));
    for s in &mut subjects {
        if s.withdrawal.is_some() {
            continue;
        }
        let Some(applied) =
            standing(&s.id, &decisions).filter(|d| d.action == ReviewDecisionAction::Apply)
        else {
            continue;
        };
        if let Some((before, after)) = no_effect(&s.measure, &applied.recorded_at)? {
            s.withdrawal = Some(ReviewWithdrawal {
                at: at.clone(),
                before,
                after,
            });
        }
    }
    save(store, &subjects)?;
    store.kv_set("reviews.counted_week", &week)
}

/// The two weeks before a fix was applied and the first two after, when the later ones
/// add up to no fewer occurrences: the fix had no effect. Unknown measures are never judged.
fn no_effect(
    measure: &ReviewMeasure,
    applied_at: &str,
) -> Result<Option<(Vec<ReviewMeasureWeek>, Vec<ReviewMeasureWeek>)>> {
    if !matches!(measure.counting, ReviewCounting::UserMessages { .. }) {
        return Ok(None);
    }
    let (before, after) = around(&measure.weeks, applied_at)?;
    if before.len() < 2 || after.len() < 2 {
        return Ok(None);
    }
    let before: Vec<ReviewMeasureWeek> = before[before.len() - 2..]
        .iter()
        .map(|w| (*w).clone())
        .collect();
    let after: Vec<ReviewMeasureWeek> = after[..2].iter().map(|w| (*w).clone()).collect();
    let total = |weeks: &[ReviewMeasureWeek]| weeks.iter().map(|w| w.count).sum::<u32>();
    Ok((total(&after) >= total(&before)).then_some((before, after)))
}

fn refusal(kind: ReviewSubjectKind) -> Error {
    match kind {
        ReviewSubjectKind::Instruction => Error::Unavailable(
            "Applying a personal instruction from Reviews is not built yet: Chauffeur does not write your instruction files from here; decline it or choose Later".into(),
        ),
        ReviewSubjectKind::Permission => Error::Unavailable(
            "Granting a permission from Reviews is not built yet; decline it or choose Later".into(),
        ),
        ReviewSubjectKind::Code => Error::Unavailable(
            "A review does not prepare a code fix yet, so there is no draft pull request to apply; decline it or choose Later".into(),
        ),
        ReviewSubjectKind::External => Error::BadRequest(
            "Chauffeur never changes an external system: make the change yourself, then mark it done".into(),
        ),
    }
}

pub(super) fn decide(store: &Store, params: ReviewDecideParams, at: &str) -> Result<()> {
    if uuid::Uuid::parse_str(&params.idempotency_key).is_err() {
        return Err(Error::BadRequest(
            "The decision request ID is invalid; reload Reviews and try again".into(),
        ));
    }
    let note = params
        .note
        .as_deref()
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .map(String::from);
    if note.as_ref().is_some_and(|n| n.chars().count() > 2000) {
        return Err(Error::BadRequest(
            "Keep the note of a decision under 2000 characters".into(),
        ));
    }
    let mut ids: Vec<String> = Vec::new();
    for id in params.subject_ids {
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    if ids.is_empty() || ids.len() > 100 {
        return Err(Error::BadRequest(
            "Choose between 1 and 100 subjects to decide on".into(),
        ));
    }
    let decision = ReviewDecision {
        id: params.idempotency_key,
        subject_ids: ids,
        action: params.action,
        note,
        recorded_at: at.into(),
        undone_at: None,
    };
    let same = |old: &ReviewDecision| {
        old.subject_ids == decision.subject_ids
            && old.action == decision.action
            && old.note == decision.note
    };
    let used = || {
        Error::Conflict(
            "This decision request was already used for another decision; decide again".into(),
        )
    };
    let decisions = decisions(store)?;
    if let Some(old) = decisions.iter().find(|d| d.id == decision.id) {
        return if same(old) { Ok(()) } else { Err(used()) };
    }
    let subjects: HashMap<String, Stored> = stored(store)?
        .into_iter()
        .map(|s| (s.id.clone(), s))
        .collect();
    let mut chosen = Vec::new();
    for id in &decision.subject_ids {
        chosen.push(subjects.get(id).ok_or_else(|| {
            Error::NotFound(format!(
                "The subject {id} is no longer in Reviews; refresh Reviews and decide again"
            ))
        })?);
    }
    let kinds: Vec<ReviewSubjectKind> = chosen.iter().map(|s| s.fix.kind()).collect();
    match decision.action {
        ReviewDecisionAction::Apply => {
            if kinds.len() > 1 && kinds.iter().any(|k| *k != ReviewSubjectKind::Instruction) {
                return Err(Error::BadRequest(
                    "Only personal instructions are applied together: apply a permission, a code change or an external change on its own".into(),
                ));
            }
            return Err(refusal(kinds[0]));
        }
        ReviewDecisionAction::Done if kinds.iter().any(|k| *k != ReviewSubjectKind::External) => {
            return Err(Error::BadRequest(
                "Done is for an external change you made yourself; decline this subject or choose Later".into(),
            ));
        }
        _ => {}
    }
    for s in &chosen {
        match state(s, &decisions)?.0 {
            ReviewSubjectState::Withdrawn => {
                return Err(Error::Conflict(format!(
                    "“{}” was withdrawn after two weeks without effect; it can no longer be decided",
                    s.title
                )));
            }
            ReviewSubjectState::Applied => {
                return Err(Error::Conflict(format!(
                    "“{}” is applied: undo it before deciding again",
                    s.title
                )));
            }
            _ => {}
        }
    }
    let json = serde_json::to_string(&decision)?;
    let conflict = store.with(|c| {
        let tx = c.unchecked_transaction()?;
        let existing: Option<String> = tx
            .query_row(
                "SELECT json FROM review_decisions WHERE id=?1",
                [&decision.id],
                |r| r.get(0),
            )
            .optional()?;
        let conflict = match existing {
            Some(existing) => serde_json::from_str::<ReviewDecision>(&existing)
                .map(|old| !same(&old))
                .unwrap_or(true),
            None => {
                tx.execute(
                    "INSERT INTO review_decisions(id,json,recorded_at) VALUES(?1,?2,?3)",
                    params![decision.id, json, decision.recorded_at],
                )?;
                false
            }
        };
        tx.commit()?;
        Ok(conflict)
    })?;
    if conflict { Err(used()) } else { Ok(()) }
}

pub(super) fn undo(store: &Store, decision_id: &str, at: &str) -> Result<()> {
    let mut decision = decisions(store)?
        .into_iter()
        .find(|d| d.id == decision_id)
        .ok_or_else(|| Error::NotFound("This decision is not in Reviews; reload Reviews".into()))?;
    if decision.undone_at.is_some() {
        return Ok(());
    }
    if stored(store)?
        .iter()
        .any(|s| s.withdrawal.is_some() && decision.subject_ids.contains(&s.id))
    {
        return Err(Error::Conflict(
            "This fix was withdrawn after two weeks without effect; there is nothing to undo"
                .into(),
        ));
    }
    decision.undone_at = Some(at.into());
    let json = serde_json::to_string(&decision)?;
    store.with(|c| {
        c.execute(
            "UPDATE review_decisions SET json=?2 WHERE id=?1 AND json_extract(json,'$.undone_at') IS NULL",
            params![decision.id, json],
        )
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chauffeur_protocol::model::AgentKind;

    fn at(y: i32, m: u32, d: u32, h: u32) -> DateTime<Local> {
        Local.with_ymd_and_hms(y, m, d, h, 0, 0).earliest().unwrap()
    }

    fn evidence(id: &str, chat: &str) -> ReviewEvidence {
        ReviewEvidence {
            id: id.into(),
            workspace_id: "w".into(),
            chat_id: chat.into(),
            workspace: "work".into(),
            branch: "branch".into(),
            at: "2026-11-25T12:00:00Z".into(),
            quote: "translate this".into(),
            source_seq: 1,
            from_review: false,
            role: "user_message".into(),
            human: true,
        }
    }

    fn instruction() -> ReviewFix {
        ReviewFix::Instruction {
            line: "Answer in the user's language.".into(),
            agents: vec![AgentKind::Claude, AgentKind::Codex],
        }
    }

    fn phrases(words: &[&str], whole_message: bool) -> ReviewCounting {
        ReviewCounting::UserMessages {
            phrases: words.iter().map(|w| w.to_string()).collect(),
            whole_message,
        }
    }

    fn proposed(id: &str, minutes: u32, fix: ReviewFix, counting: ReviewCounting) -> Proposed {
        Proposed {
            id: id.into(),
            title: format!("Subject {id}"),
            summary: "It keeps happening.".into(),
            fix,
            evidence: vec![evidence("e1", "c1"), evidence("e2", "c2")],
            minutes_each: minutes,
            cost_reason: "A message to type again.".into(),
            label: "messages".into(),
            counting,
        }
    }

    /// A daemon with one ordinary chat to write the user's messages in.
    async fn daemon(root: &std::path::Path) -> (Arc<Daemon>, String, String) {
        let d = super::super::tests::seed(root).await;
        let (workspace, chat) = d
            .store
            .with(|c| {
                c.query_row(
                    "SELECT workspace_id,chat_id FROM events WHERE json_extract(payload,'$.event.event.text') LIKE 'schema-check%' LIMIT 1",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
            })
            .unwrap();
        (d, workspace, chat)
    }

    fn say(
        d: &Daemon,
        workspace: &str,
        chat: &str,
        when: DateTime<Local>,
        event: serde_json::Value,
    ) {
        let ts = stamp(when.with_timezone(&Utc));
        let payload = serde_json::json!({"ts":ts,"event":{"scope":"chat","workspace_id":workspace,"chat_id":chat,"event":event}});
        d.store
            .append_event(
                &ts,
                Some(workspace),
                Some(chat),
                false,
                &payload.to_string(),
            )
            .unwrap();
    }

    fn typed(d: &Daemon, workspace: &str, chat: &str, when: DateTime<Local>, text: &str) {
        say(
            d,
            workspace,
            chat,
            when,
            serde_json::json!({"type":"user_message","text":text,"queued":false}),
        );
    }

    fn decide_as(
        store: &Store,
        ids: &[&str],
        action: ReviewDecisionAction,
        note: Option<&str>,
    ) -> Result<String> {
        decide_at(store, ids, action, note, at(2026, 11, 29, 20))
    }

    fn decide_at(
        store: &Store,
        ids: &[&str],
        action: ReviewDecisionAction,
        note: Option<&str>,
        when: DateTime<Local>,
    ) -> Result<String> {
        let key = uuid::Uuid::new_v4().to_string();
        decide(
            store,
            ReviewDecideParams {
                subject_ids: ids.iter().map(|s| s.to_string()).collect(),
                action,
                note: note.map(String::from),
                idempotency_key: key.clone(),
            },
            &stamp(when.with_timezone(&Utc)),
        )
        .map(|()| key)
    }

    fn input(evidence_ids: &[&str]) -> data::Input {
        data::Input {
            seq: 1,
            reports: vec![],
            evidence: evidence_ids
                .iter()
                .enumerate()
                .map(|(i, id)| (id.to_string(), evidence(id, &format!("c{i}"))))
                .collect(),
            source_coverage: vec![],
            followed_ids: HashSet::new(),
            repos: HashSet::from(["core".to_string()]),
            request: String::new(),
        }
    }

    #[test]
    fn every_subject_of_the_answer_is_kept_and_invented_evidence_is_refused() {
        let ids: Vec<String> = (0..14).map(|i| format!("e{i}")).collect();
        let input = input(&ids.iter().map(String::as_str).collect::<Vec<_>>());
        let mut subjects: Vec<serde_json::Value> = (0..14)
            .map(|i| serde_json::json!({"id":format!("subject-{i}"),"title":format!("Subject {i}"),"evidence_ids":[format!("e{i}")],
                "minutes_each":2,"measure":{"label":"messages","phrases":["traduis"]},
                "fix":{"kind":"instruction","line":"Answer in French.","agents":["claude","codex"]}}))
            .collect();
        subjects.push(serde_json::json!({"id":"invented","title":"Invented","evidence_ids":["e999","made-up"],"minutes_each":5,
            "measure":{"label":"x","phrases":["x"]},"fix":{"kind":"external","system":"Tracker","steps":["Add a status"]}}));
        subjects.push(serde_json::json!({"id":"unknown-repo","title":"Unknown repo","evidence_ids":["e1"],"minutes_each":5,
            "measure":{"label":"x"},"fix":{"kind":"code","repos":["elsewhere"],"brief":"Change it"}}));
        subjects.push(serde_json::json!({"id":"vibe-permission","title":"Vibe permission","evidence_ids":["e1"],"minutes_each":5,
            "measure":{"label":"x"},"fix":{"kind":"permission","rule":"Bash(ls)","agent":"vibe"}}));
        let answer =
            serde_json::json!({"overview":"Fourteen subjects","subjects":subjects}).to_string();
        let kept = analysis::subjects(&answer, &input, &[]).unwrap();
        assert_eq!(kept.len(), 14, "no cap on the number of subjects");
        assert!(kept.iter().all(|s| s.id.starts_with("subject-")));
        let mixed = serde_json::json!({"overview":"o","subjects":[{"id":"mixed","title":"Mixed","evidence_ids":["e3","made-up"],
            "minutes_each":1,"measure":{"label":"x"},"fix":{"kind":"external","system":"Tracker","steps":["Add a status"]}}]}).to_string();
        let kept = analysis::subjects(&mixed, &input, &[]).unwrap();
        assert_eq!(kept[0].evidence.len(), 1);
        assert_eq!(kept[0].evidence[0].id, "e3");
    }

    #[test]
    fn a_subject_keeps_its_id_when_the_model_renames_its_slug() {
        let input = input(&["e1"]);
        let previous = Stored {
            id: "answer-in-french".into(),
            title: "Answers come in English".into(),
            summary: String::new(),
            fix: instruction(),
            evidence: vec![],
            minutes_each: 1,
            cost_reason: String::new(),
            measure: ReviewMeasure {
                label: "x".into(),
                counting: phrases(&["traduis"], false),
                weeks: vec![],
                counted_at: None,
            },
            withdrawal: None,
            first_proposed: now(),
            last_proposed: now(),
        };
        let answer = serde_json::json!({"overview":"o","subjects":[{"id":"french-answers","title":"answers come in english","evidence_ids":["e1"],
            "minutes_each":1,"measure":{"label":"x"},"fix":{"kind":"instruction","line":"Answer in French.","agents":["claude"]}}]}).to_string();
        let kept = analysis::subjects(&answer, &input, &[previous]).unwrap();
        assert_eq!(kept[0].id, "answer-in-french");
    }

    #[tokio::test]
    async fn a_measure_is_counted_from_the_users_own_messages_with_its_past_weeks() {
        let dir = tempfile::tempdir().unwrap();
        let (d, w, c) = daemon(dir.path()).await;
        typed(&d, &w, &c, at(2026, 11, 1, 12), "hello");
        typed(&d, &w, &c, at(2026, 11, 10, 9), "Traduis en français");
        typed(&d, &w, &c, at(2026, 11, 18, 9), "traduis stp");
        typed(
            &d,
            &w,
            &c,
            at(2026, 11, 20, 9),
            "Peux-tu traduire ? traduis.",
        );
        typed(&d, &w, &c, at(2026, 11, 24, 9), "traduis");
        typed(&d, &w, &c, at(2026, 11, 25, 9), "TRADUIS !");
        typed(&d, &w, &c, at(2026, 11, 29, 17), "traduis");
        // None of these count: a word containing it, pasted text, an agent's text, a guest's suggestion.
        typed(&d, &w, &c, at(2026, 11, 26, 9), "intraduisible");
        typed(
            &d,
            &w,
            &c,
            at(2026, 11, 26, 10),
            "see <pasted_content id=\"1\">traduis</pasted_content>",
        );
        say(
            &d,
            &w,
            &c,
            at(2026, 11, 26, 11),
            serde_json::json!({"type":"assistant_text","message_id":"m","text":"traduis"}),
        );
        say(
            &d,
            &w,
            &c,
            at(2026, 11, 26, 12),
            serde_json::json!({"type":"user_message","text":"traduis","queued":false,"suggested_by":"guest"}),
        );
        // After the review of Sunday 29 at 18:00: next week's.
        typed(&d, &w, &c, at(2026, 11, 29, 19), "traduis");
        let now = at(2026, 11, 29, 19);
        merge(
            &d.store,
            vec![proposed(
                "french",
                3,
                instruction(),
                phrases(&["traduis"], false),
            )],
            now,
        )
        .unwrap();
        let listed = list(&d.store, now).unwrap();
        let weeks: Vec<(&str, u32)> = listed[0]
            .measure
            .weeks
            .iter()
            .map(|w| (w.week_end.as_str(), w.count))
            .collect();
        assert_eq!(
            weeks,
            [
                ("2026-11-08", 0),
                ("2026-11-15", 1),
                ("2026-11-22", 2),
                ("2026-11-29", 3)
            ]
        );
        assert_eq!(
            listed[0].weight,
            ReviewWeight {
                value: 9,
                occurrences: 3,
                counted: true,
                minutes_each: 3,
                cost_reason: "A message to type again.".into()
            }
        );

        merge(
            &d.store,
            vec![proposed(
                "merged",
                1,
                instruction(),
                phrases(&["traduis"], true),
            )],
            now,
        )
        .unwrap();
        let whole = list(&d.store, now)
            .unwrap()
            .into_iter()
            .find(|s| s.id == "merged")
            .unwrap();
        assert_eq!(
            whole
                .measure
                .weeks
                .iter()
                .map(|w| w.count)
                .collect::<Vec<_>>(),
            [0, 0, 0, 3]
        );
    }

    #[tokio::test]
    async fn a_measure_the_daemon_cannot_count_is_unknown_never_zero() {
        let dir = tempfile::tempdir().unwrap();
        let (d, w, c) = daemon(dir.path()).await;
        typed(&d, &w, &c, at(2026, 11, 1, 12), "hello");
        let now = at(2026, 11, 29, 19);
        let counting = ReviewCounting::Unknown {
            description: "Permission prompts approved by hand".into(),
        };
        merge(
            &d.store,
            vec![proposed("browser", 2, instruction(), counting.clone())],
            now,
        )
        .unwrap();
        let s = &list(&d.store, now).unwrap()[0];
        assert_eq!(s.measure.counting, counting);
        assert!(s.measure.weeks.is_empty(), "no week, not a week of zero");
        assert!(!s.weight.counted);
        assert_eq!(
            s.weight.occurrences, 2,
            "the evidence's chat-days, a lower bound"
        );
    }

    #[tokio::test]
    async fn subjects_are_sorted_by_weight() {
        let dir = tempfile::tempdir().unwrap();
        let (d, w, c) = daemon(dir.path()).await;
        typed(&d, &w, &c, at(2026, 11, 1, 12), "hello");
        for day in 23..=28 {
            typed(&d, &w, &c, at(2026, 11, day, 9), "mergé");
        }
        let now = at(2026, 11, 29, 19);
        let unknown = ReviewCounting::Unknown {
            description: "x".into(),
        };
        merge(
            &d.store,
            vec![
                proposed("light", 1, instruction(), unknown.clone()),
                proposed("merged", 2, instruction(), phrases(&["mergé"], true)),
                proposed("heavy", 30, instruction(), unknown),
            ],
            now,
        )
        .unwrap();
        let order: Vec<(String, u32)> = list(&d.store, now)
            .unwrap()
            .into_iter()
            .map(|s| (s.id, s.weight.value))
            .collect();
        assert_eq!(
            order,
            [
                ("heavy".into(), 60),
                ("merged".into(), 12),
                ("light".into(), 2)
            ]
        );
    }

    #[tokio::test]
    async fn decide_and_undo_are_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        let (d, _, _) = daemon(dir.path()).await;
        let now = at(2026, 11, 29, 19);
        merge(
            &d.store,
            vec![proposed(
                "french",
                1,
                instruction(),
                ReviewCounting::Unknown {
                    description: "x".into(),
                },
            )],
            now,
        )
        .unwrap();
        let params = ReviewDecideParams {
            subject_ids: vec!["french".into(), "french".into()],
            action: ReviewDecisionAction::Later,
            note: Some("  After the release  ".into()),
            idempotency_key: uuid::Uuid::new_v4().to_string(),
        };
        decide(&d.store, params.clone(), &crate::store::now()).unwrap();
        decide(&d.store, params.clone(), &crate::store::now()).unwrap();
        let s = &list(&d.store, now).unwrap()[0];
        assert_eq!(s.state, ReviewSubjectState::Later);
        assert_eq!(s.decisions.len(), 1);
        assert_eq!(s.decisions[0].note.as_deref(), Some("After the release"));
        assert!(matches!(
            decide(
                &d.store,
                ReviewDecideParams {
                    action: ReviewDecisionAction::Decline,
                    ..params.clone()
                },
                &crate::store::now()
            ),
            Err(Error::Conflict(_))
        ));
        undo(&d.store, &params.idempotency_key, &crate::store::now()).unwrap();
        let undone = list(&d.store, now).unwrap()[0].decisions[0]
            .undone_at
            .clone();
        undo(&d.store, &params.idempotency_key, &crate::store::now()).unwrap();
        let s = &list(&d.store, now).unwrap()[0];
        assert_eq!(s.state, ReviewSubjectState::Open);
        assert_eq!(
            s.decisions[0].undone_at, undone,
            "a second undo changes nothing"
        );
        assert!(matches!(
            undo(&d.store, "unknown", &crate::store::now()),
            Err(Error::NotFound(_))
        ));
    }

    #[tokio::test]
    async fn apply_is_refused_on_the_kinds_not_built_and_done_is_for_external_ones() {
        let dir = tempfile::tempdir().unwrap();
        let (d, _, _) = daemon(dir.path()).await;
        let now = at(2026, 11, 29, 19);
        let unknown = || ReviewCounting::Unknown {
            description: "x".into(),
        };
        merge(
            &d.store,
            vec![
                proposed("instruction", 1, instruction(), unknown()),
                proposed("instruction-2", 1, instruction(), unknown()),
                proposed(
                    "permission",
                    1,
                    ReviewFix::Permission {
                        rule: "Bash(ls)".into(),
                        agent: AgentKind::Claude,
                    },
                    unknown(),
                ),
                proposed(
                    "code",
                    1,
                    ReviewFix::Code {
                        repos: vec!["core".into()],
                        brief: "Fix it".into(),
                    },
                    unknown(),
                ),
                proposed(
                    "external",
                    1,
                    ReviewFix::External {
                        system: "Tracker".into(),
                        steps: vec!["Add a status".into()],
                    },
                    unknown(),
                ),
            ],
            now,
        )
        .unwrap();
        for id in ["instruction", "permission", "code"] {
            let refused = decide_as(&d.store, &[id], ReviewDecisionAction::Apply, None);
            assert!(
                matches!(refused, Err(Error::Unavailable(ref m)) if m.contains("not built yet") || m.contains("not prepare")),
                "{id}: {refused:?}"
            );
        }
        assert!(matches!(
            decide_as(
                &d.store,
                &["instruction", "instruction-2"],
                ReviewDecisionAction::Apply,
                None
            ),
            Err(Error::Unavailable(_))
        ));
        assert!(matches!(
            decide_as(&d.store, &["instruction", "permission"], ReviewDecisionAction::Apply, None),
            Err(Error::BadRequest(m)) if m.contains("on its own")
        ));
        assert!(matches!(
            decide_as(&d.store, &["external"], ReviewDecisionAction::Apply, None),
            Err(Error::BadRequest(_))
        ));
        assert!(matches!(
            decide_as(&d.store, &["instruction"], ReviewDecisionAction::Done, None),
            Err(Error::BadRequest(_))
        ));
        assert!(
            decisions(&d.store).unwrap().is_empty(),
            "a refusal records nothing"
        );
        decide_as(
            &d.store,
            &["external"],
            ReviewDecisionAction::Done,
            Some("Added the status"),
        )
        .unwrap();
        let states: HashMap<String, ReviewSubjectState> = list(&d.store, now)
            .unwrap()
            .into_iter()
            .map(|s| (s.id, s.state))
            .collect();
        assert_eq!(states["external"], ReviewSubjectState::Done);
        assert_eq!(states["instruction"], ReviewSubjectState::Open);
    }

    #[tokio::test]
    async fn a_declined_subject_stays_declined_until_its_measure_gets_worse() {
        let dir = tempfile::tempdir().unwrap();
        let (d, w, c) = daemon(dir.path()).await;
        typed(&d, &w, &c, at(2026, 11, 1, 12), "hello");
        typed(&d, &w, &c, at(2026, 11, 24, 9), "mergé");
        typed(&d, &w, &c, at(2026, 11, 25, 9), "mergé");
        let sunday = at(2026, 11, 29, 19);
        merge(
            &d.store,
            vec![proposed(
                "merged",
                1,
                instruction(),
                phrases(&["mergé"], true),
            )],
            sunday,
        )
        .unwrap();
        decide_as(
            &d.store,
            &["merged"],
            ReviewDecisionAction::Decline,
            Some("I like typing it"),
        )
        .unwrap();
        let mut again = proposed(
            "merged",
            9,
            ReviewFix::External {
                system: "Tracker".into(),
                steps: vec!["x".into()],
            },
            phrases(&["merged"], false),
        );
        again.title = "A new title".into();
        merge(&d.store, vec![again], at(2026, 11, 30, 9)).unwrap();
        let s = &list(&d.store, at(2026, 11, 30, 9)).unwrap()[0];
        assert_eq!(s.state, ReviewSubjectState::Declined);
        assert_eq!(
            s.title, "Subject merged",
            "the declined fix is kept as decided"
        );
        assert_eq!(s.fix, instruction());
        assert_eq!(s.decisions[0].note.as_deref(), Some("I like typing it"));

        for day in 1..=5 {
            typed(&d, &w, &c, at(2026, 12, day, 9), "mergé");
        }
        weekly(&d.store, at(2026, 12, 6, 19)).unwrap();
        let s = &list(&d.store, at(2026, 12, 6, 19)).unwrap()[0];
        assert_eq!(
            s.state,
            ReviewSubjectState::Open,
            "five a week after two is worse"
        );
        assert!(s.worse_since_declined);
        assert_eq!(s.decisions.len(), 1, "the decline is kept");
        let (_, moved) = moved(&d.store, std::slice::from_ref(s)).unwrap();
        assert_eq!(moved[0].kind, ReviewMoveKind::Returned);
    }

    #[tokio::test]
    async fn an_applied_fix_without_effect_after_two_weeks_is_withdrawn() {
        let dir = tempfile::tempdir().unwrap();
        let (d, w, c) = daemon(dir.path()).await;
        typed(&d, &w, &c, at(2026, 11, 1, 12), "hello");
        // Two a week before the fix, in both subjects' measures; after it, two a week of the
        // first and none of the second.
        for (month, day) in [
            (11, 17),
            (11, 18),
            (11, 24),
            (11, 25),
            (12, 1),
            (12, 2),
            (12, 8),
            (12, 9),
        ] {
            typed(&d, &w, &c, at(2026, month, day, 9), "traduis");
        }
        for (month, day) in [(11, 17), (11, 18), (11, 24), (11, 25)] {
            typed(&d, &w, &c, at(2026, month, day, 10), "mergé");
        }
        merge(
            &d.store,
            vec![
                proposed("no-effect", 1, instruction(), phrases(&["traduis"], false)),
                proposed("effect", 1, instruction(), phrases(&["mergé"], false)),
            ],
            at(2026, 11, 29, 18),
        )
        .unwrap();
        // Applying is not built: the test sets the state a later piece will record.
        for id in ["no-effect", "effect"] {
            let applied = ReviewDecision {
                id: uuid::Uuid::new_v4().to_string(),
                subject_ids: vec![id.into()],
                action: ReviewDecisionAction::Apply,
                note: None,
                recorded_at: stamp(at(2026, 11, 29, 19).with_timezone(&Utc)),
                undone_at: None,
            };
            d.store
                .with(|c| {
                    c.execute(
                        "INSERT INTO review_decisions(id,json,recorded_at) VALUES(?1,?2,?3)",
                        params![
                            applied.id,
                            serde_json::to_string(&applied).unwrap(),
                            applied.recorded_at
                        ],
                    )
                })
                .unwrap();
        }
        weekly(&d.store, at(2026, 12, 6, 19)).unwrap();
        let state = |now| -> HashMap<String, ReviewSubject> {
            list(&d.store, now)
                .unwrap()
                .into_iter()
                .map(|s| (s.id.clone(), s))
                .collect()
        };
        assert_eq!(
            state(at(2026, 12, 6, 19))["no-effect"].state,
            ReviewSubjectState::Applied,
            "one week after is not two"
        );
        weekly(&d.store, at(2026, 12, 13, 19)).unwrap();
        let subjects = state(at(2026, 12, 13, 19));
        let withdrawn = &subjects["no-effect"];
        assert_eq!(withdrawn.state, ReviewSubjectState::Withdrawn);
        let w = withdrawn.withdrawal.as_ref().unwrap();
        let weeks = |weeks: &[ReviewMeasureWeek]| {
            weeks
                .iter()
                .map(|w| (w.week_end.clone(), w.count))
                .collect::<Vec<_>>()
        };
        assert_eq!(
            weeks(&w.before),
            [("2026-11-22".into(), 2), ("2026-11-29".into(), 2)]
        );
        assert_eq!(
            weeks(&w.after),
            [("2026-12-06".into(), 2), ("2026-12-13".into(), 2)]
        );
        assert_eq!(subjects["effect"].state, ReviewSubjectState::Applied);
        let applied = withdrawn.decisions[0].id.clone();
        assert!(matches!(
            undo(&d.store, &applied, &crate::store::now()),
            Err(Error::Conflict(_))
        ));
        assert!(matches!(
            decide_as(&d.store, &["no-effect"], ReviewDecisionAction::Later, None),
            Err(Error::Conflict(_))
        ));
    }

    #[tokio::test]
    async fn reviews_without_subjects_read_as_before() {
        let dir = tempfile::tempdir().unwrap();
        let (d, _, _) = daemon(dir.path()).await;
        d.store
            .kv_set("reviews.projection", r#"{"generated_at":"2026-11-20T10:00:00.000Z","source_seq":1,"overview":"Earlier insights","patterns":[],"experiments":[],"gaps":[],"report_ids":[]}"#)
            .unwrap();
        let info = info(&d).unwrap();
        assert_eq!(info.projection.unwrap().overview, "Earlier insights");
        assert!(info.subjects.is_empty() && info.moved.is_empty() && info.counted_week.is_none());
        let old: ReviewsInfo = serde_json::from_value(serde_json::json!({"auto_refresh_enabled":false,"source_seq":0,"projection":null,"reports":[],
            "followups":[],"running":false,"stale":false,"last_error":null,"coverage_start":"2026-11-01","coverage_end":"2026-11-28","next_weekly":null})).unwrap();
        assert!(old.subjects.is_empty());
    }
}
