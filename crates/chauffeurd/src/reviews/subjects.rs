//! The subjects of the weekly reviews: each with its evidence, a measure the daemon counts again
//! from the event log, a prepared fix and the user's decisions (docs/adr/reviews-subjects-and-decisions.md).
//!
//! The model proposes a subject; the daemon keeps it under a stable id, counts its measure, sorts
//! by weight and records decisions. Applying a personal instruction or a permission writes it in
//! the agent's own files first (`fixes`), and its undo or withdrawal takes back that alone. A
//! code subject's fix, its agent and draft pull request, are `code_fixes`'.
use super::fixes;
use super::*;
use crate::global_instructions::{Homes, Taken};
use chrono::{DateTime, Utc};
use rusqlite::params;
use serde::{Deserialize, Serialize};

/// How far back a measure's series goes, when the event log goes that far.
const WEEKS: u64 = 26;
/// A settled subject stays listed this long after its last decision, so it can be undone.
const LISTED_DAYS: i64 = 28;
/// A subject never decided and not proposed for this long is forgotten.
const FORGOTTEN_DAYS: i64 = 90;

/// Refreshes, weekly counts and decisions read then write subjects: one at a time, so none
/// writes back what another changed meanwhile.
static WRITES: std::sync::Mutex<()> = std::sync::Mutex::new(());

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
    /// The declines this subject came back from, once worse: kept, so that it stays back when
    /// the week before a decline leaves the counted weeks, or a later decline is undone. Also the
    /// postponements it came back from at the next weekly review.
    #[serde(default)]
    pub returned_from: Vec<String>,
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

/// A message as the user typed it, pasted text left out, in lower case.
fn typed(text: &str) -> String {
    crate::find_routines::clean(text)
        .replace("[pasted text]", " ")
        .to_lowercase()
}

/// Whether `typed` (see [`typed`]) matches the phrases.
fn matches(typed: &str, phrases: &[String], whole_message: bool) -> bool {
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
    // A fork copies its source's messages with their times: one typed message counts once.
    let mut seen = HashSet::new();
    let written: Vec<(String, String)> = written
        .into_iter()
        .filter(|m| seen.insert((m.at.clone(), m.text.clone())))
        .map(|m| (m.at, typed(&m.text)))
        .collect();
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
        for (at, text) in &written {
            if !matches(text, phrases, *whole_message) {
                continue;
            }
            let week = weeks.partition_point(|(_, _, end)| end.as_str() <= at.as_str());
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

/// A declined subject is worse when a week counted since the decline is at least twice the last
/// week before it, and higher by 3 or more. It stays so: once back, a subject does not hide again
/// at a quieter week, and a weekly count that failed loses nothing, the next one counting every
/// week again. An unknown measure is never worse.
fn worse(measure: &ReviewMeasure, declined_at: &str) -> Result<bool> {
    if !matches!(measure.counting, ReviewCounting::UserMessages { .. }) {
        return Ok(false);
    }
    let (before, after) = around(&measure.weeks, declined_at)?;
    Ok(before.last().is_some_and(|before| {
        after.iter().any(|after| {
            after.count >= before.count.saturating_mul(2) && after.count >= before.count + 3
        })
    }))
}

/// Records that a declined subject got worse, against the decline standing.
fn note_return(s: &mut Stored, decisions: &[ReviewDecision]) -> Result<()> {
    if let Some(d) = standing(&s.id, decisions)
        && d.action == ReviewDecisionAction::Decline
        && !s.returned_from.contains(&d.id)
        && worse(&s.measure, &d.recorded_at)?
    {
        s.returned_from.push(d.id.clone());
    }
    Ok(())
}

fn state(s: &Stored, decisions: &[ReviewDecision]) -> Result<(ReviewSubjectState, bool)> {
    if s.withdrawal.is_some() {
        return Ok((ReviewSubjectState::Withdrawn, false));
    }
    Ok(match standing(&s.id, decisions) {
        None => (ReviewSubjectState::Open, false),
        Some(d) => match d.action {
            ReviewDecisionAction::Apply => (ReviewSubjectState::Applied, false),
            ReviewDecisionAction::Later if s.returned_from.contains(&d.id) => {
                (ReviewSubjectState::Open, false)
            }
            ReviewDecisionAction::Later => (ReviewSubjectState::Later, false),
            ReviewDecisionAction::Done => (ReviewSubjectState::Done, false),
            ReviewDecisionAction::Decline
                if s.returned_from.contains(&d.id) || worse(&s.measure, &d.recorded_at)? =>
            {
                (ReviewSubjectState::Open, true)
            }
            ReviewDecisionAction::Decline => (ReviewSubjectState::Declined, false),
        },
    })
}

/// Runs `then` on a subject and its state with the subjects' writes held, so that no refresh or
/// decision changes them meanwhile; with what it returned and the subject as read. None when the
/// subject is gone or `then` returns none.
pub(super) fn claim<T>(
    store: &Store,
    id: &str,
    then: impl FnOnce(&Stored, ReviewSubjectState) -> Result<Option<T>>,
) -> Result<Option<(Stored, T)>> {
    let _writing = WRITES.lock().unwrap();
    let Some(s) = stored(store)?.into_iter().find(|s| s.id == id) else {
        return Ok(None);
    };
    let state = state_of(store, &s)?;
    Ok(then(&s, state)?.map(|t| (s, t)))
}

pub(super) fn state_of(store: &Store, s: &Stored) -> Result<ReviewSubjectState> {
    Ok(state(s, &decisions(store)?)?.0)
}

pub(super) fn standing_decision(store: &Store, id: &str) -> Result<Option<ReviewDecision>> {
    Ok(standing(id, &decisions(store)?).cloned())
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

fn resolved_at(fix: &ReviewCodeFix) -> Option<&str> {
    let mut last = None;
    for pr in &fix.pull_requests {
        let at = pr.merged_at.as_deref().or(pr.closed_at.as_deref())?;
        last = last.max(Some(at));
    }
    last
}

pub(super) fn is_open(s: &ReviewSubject) -> bool {
    s.state == ReviewSubjectState::Open && s.code_fix.as_ref().and_then(resolved_at).is_none()
}

/// The subjects to show, heaviest first: those of the latest refresh, and any applied, postponed,
/// back from a decline, or decided in the last 28 days.
pub(super) fn list(store: &Store, now: DateTime<Local>) -> Result<Vec<ReviewSubject>> {
    let decisions = decisions(store)?;
    let mut fixes = super::code_fixes::all(store)?;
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
        let keep_fix = fixes.get(&s.id).is_some_and(|fix| match resolved_at(fix) {
            Some(at) => at >= recent.as_str(),
            None => {
                state == ReviewSubjectState::Open
                    && (fix.state == ReviewCodeFixState::Preparing || !fix.pull_requests.is_empty())
            }
        });
        if !keep_fix
            && latest.as_deref() != Some(s.last_proposed.as_str())
            && !matches!(
                state,
                ReviewSubjectState::Applied | ReviewSubjectState::Later
            )
            && !touched
            && !worse_since_declined
        {
            continue;
        }
        out.push(ReviewSubject {
            code_fix: fixes.remove(&s.id),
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

/// Whether a declined subject became worse at the week `week`, not before.
fn returned_at(s: &ReviewSubject, week: &str) -> Result<bool> {
    let Some(declined) = s
        .decisions
        .iter()
        .rev()
        .find(|d| d.undone_at.is_none() && d.action == ReviewDecisionAction::Decline)
    else {
        return Ok(false);
    };
    let [earlier @ .., last] = s.measure.weeks.as_slice() else {
        return Ok(false);
    };
    let before = ReviewMeasure {
        weeks: earlier.to_vec(),
        ..s.measure.clone()
    };
    Ok(last.week_end == week && !worse(&before, &declined.recorded_at)?)
}

/// What changed at the latest weekly count, compared with the week before. A subject is new when
/// it was first proposed after that count.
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
        } else if s.worse_since_declined && returned_at(s, &week)? {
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

/// Keeps the refresh's subjects under their ids. A subject with a decision standing, or whose code
/// fix an agent prepares, keeps the fix and the measure it was decided or prepared on; a new or changed measure is counted at once, so a subject
/// is born with its past weeks. Subjects never decided, never prepared and not proposed for 90 days
/// are forgotten.
pub(super) fn merge(store: &Store, proposed: Vec<Proposed>, now: DateTime<Local>) -> Result<()> {
    let _writing = WRITES.lock().unwrap();
    let at = stamp(now.with_timezone(&Utc));
    let decisions = decisions(store)?;
    // A code fix being or already prepared was made from the subject's fix as it was.
    let prepared = super::code_fixes::all(store)?;
    let mut existing: HashMap<String, Stored> = stored(store)?
        .into_iter()
        .map(|s| (s.id.clone(), s))
        .collect();
    let mut changed = Vec::new();
    let mut recount = Vec::new();
    for p in proposed {
        let mut s = match existing.remove(&p.id) {
            Some(mut s) => {
                if s.withdrawal.is_none()
                    && standing(&s.id, &decisions).is_none()
                    && !prepared.contains_key(&s.id)
                {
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
                    returned_from: Vec::new(),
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
    for s in &mut changed {
        note_return(s, &decisions)?;
    }
    save(store, &changed)?;
    let forgotten = stamp(now.with_timezone(&Utc) - chrono::Duration::days(FORGOTTEN_DAYS));
    let stale: Vec<String> = existing
        .into_values()
        .filter(|s| {
            s.last_proposed < forgotten
                && s.withdrawal.is_none()
                && !prepared.contains_key(&s.id)
                && !decisions.iter().any(|d| d.subject_ids.contains(&s.id))
        })
        .map(|s| s.id)
        .collect();
    store.with(|c| {
        let tx = c.unchecked_transaction()?;
        for id in &stale {
            tx.execute("DELETE FROM review_subjects WHERE id=?1", [id])?;
        }
        tx.commit()
    })?;
    store.kv_set("reviews.subjects_at", &at)
}

/// The count of the weekly review of `sunday`, as of its 18:00: counts the measures of the subjects
/// shown again, then withdraws each applied fix whose measure shows no effect after two weeks,
/// taking back what it wrote as an undo does.
/// A Sunday already counted, or older than one, is left as it is.
pub(crate) fn weekly(store: &Store, files: Files, sunday: NaiveDate) -> Result<()> {
    let _writing = WRITES.lock().unwrap();
    let week = sunday.to_string();
    if store
        .kv_get("reviews.counted_week")?
        .is_some_and(|counted| counted >= week)
    {
        return Ok(());
    }
    let now = week_end(sunday)?.with_timezone(&Local);
    let shown: HashSet<String> = list(store, now)?.into_iter().map(|s| s.id).collect();
    let mut decisions = decisions(store)?;
    // A declined subject is counted even once no longer listed, so that it can come back.
    let mut subjects: Vec<Stored> = stored(store)?
        .into_iter()
        .filter(|s| {
            shown.contains(&s.id)
                || standing(&s.id, &decisions)
                    .is_some_and(|d| d.action == ReviewDecisionAction::Decline)
        })
        .collect();
    // A refresh during a catch-up may have counted later weeks already: those stay.
    let mut measures: Vec<&mut ReviewMeasure> = subjects
        .iter_mut()
        .map(|s| &mut s.measure)
        .filter(|m| m.weeks.last().is_none_or(|w| w.week_end <= week))
        .collect();
    count(store, &mut measures, now)?;
    let at = stamp(now.with_timezone(&Utc));
    for s in &mut subjects {
        note_return(s, &decisions)?;
        // Postponed before this review: back at it, its counts brought up to date above.
        if let Some(d) = standing(&s.id, &decisions)
            && d.action == ReviewDecisionAction::Later
            && d.recorded_at <= at
            && !s.returned_from.contains(&d.id)
        {
            s.returned_from.push(d.id.clone());
        }
        // A code fix is merged by the user: the daemon has nothing it could take back.
        if s.withdrawal.is_some() || s.fix.kind() == ReviewSubjectKind::Code {
            continue;
        }
        let Some(applied) = standing(&s.id, &decisions)
            .filter(|d| d.action == ReviewDecisionAction::Apply)
            .map(|d| d.id.clone())
        else {
            continue;
        };
        let applied = decisions
            .iter_mut()
            .find(|d| d.id == applied)
            .expect("standing among them");
        let Some((before, after)) = no_effect(&s.measure, &applied.recorded_at)? else {
            continue;
        };
        // Withdrawn only once what it wrote is taken back; else tried again at the next count.
        // The decision is changed in place: a second withdrawal of its group keeps the first.
        if let Err(error) = take_back(store, files, applied, &at, |w| w.subject_id == s.id, |_| {})
        {
            tracing::warn!(%error, subject = %s.id, "could not withdraw an applied fix");
            continue;
        }
        s.withdrawal = Some(ReviewWithdrawal {
            at: at.clone(),
            before,
            after,
        });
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

/// Where the agents' files are, found only when a decision writes them.
pub(super) type Files<'a> = &'a dyn Fn() -> Result<Homes>;

/// Records a decision; the decision when it is a new one, which a code subject's then carries out
/// (`code_fixes::after_decision`), none when the same request was recorded already.
pub(super) fn decide(
    store: &Store,
    files: Files,
    params: ReviewDecideParams,
    at: &str,
    origin: super::Origin,
) -> Result<Option<ReviewDecision>> {
    let _writing = WRITES.lock().unwrap();
    if uuid::Uuid::parse_str(&params.idempotency_key).is_err() {
        return Err(Error::BadRequest(
            "The decision request ID is invalid; reopen the Inbox and try again".into(),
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
    let mut decision = ReviewDecision {
        id: params.idempotency_key,
        subject_ids: ids,
        action: params.action,
        note,
        recorded_at: at.into(),
        undone_at: None,
        writes: Vec::new(),
    };
    let used = || {
        Error::Conflict(
            "This decision request was already used for another decision; decide again".into(),
        )
    };
    let decisions = decisions(store)?;
    if let Some(old) = decisions.iter().find(|d| d.id == decision.id) {
        return if same(old, &decision) {
            Ok(None)
        } else {
            Err(used())
        };
    }
    let subjects: HashMap<String, Stored> = stored(store)?
        .into_iter()
        .map(|s| (s.id.clone(), s))
        .collect();
    let mut chosen = Vec::new();
    for id in &decision.subject_ids {
        chosen.push(subjects.get(id).ok_or_else(|| {
            Error::NotFound(format!(
                "The subject {id} is no longer available. Reopen the Inbox and decide again"
            ))
        })?);
    }
    if let [s] = chosen.as_slice()
        && params.fix.is_some_and(|fix| fix != s.fix)
    {
        return Err(Error::Conflict(
            "This proposal has changed: read it again before you answer.".into(),
        ));
    }
    let kinds: Vec<ReviewSubjectKind> = chosen.iter().map(|s| s.fix.kind()).collect();
    match decision.action {
        // Read under the subjects' lock, with the kinds the decision is applied with.
        ReviewDecisionAction::Apply
            if super::PERMISSIONS_STAY_ON_THE_MAC
                && origin == super::Origin::Phone
                && kinds.contains(&ReviewSubjectKind::Permission) =>
        {
            return Err(Error::BadRequest(super::PERMISSION_ON_THE_MAC.into()));
        }
        ReviewDecisionAction::Apply => {
            if kinds.len() > 1 && kinds.iter().any(|k| *k != ReviewSubjectKind::Instruction) {
                return Err(Error::BadRequest(
                    "Only personal instructions are applied together: apply a permission, a code change or an external change on its own".into(),
                ));
            }
            match kinds[0] {
                ReviewSubjectKind::Code => super::code_fixes::check_apply(store, chosen[0])?,
                ReviewSubjectKind::External => return Err(Error::BadRequest(
                    "Chauffeur never changes an external system: make the change yourself, then mark it done".into(),
                )),
                ReviewSubjectKind::Instruction | ReviewSubjectKind::Permission => {}
            }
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
    if decision.action != ReviewDecisionAction::Apply || kinds[0] == ReviewSubjectKind::Code {
        return if record(store, &decision)? {
            Err(used())
        } else {
            Ok(Some(decision))
        };
    }
    // The decision is recorded with what will be written before anything is: a write is never
    // made without its record. A write refused then forgets it, the subjects staying undecided
    // and the reason reaching the caller.
    let homes = files()?;
    let mut recorded = false;
    let applied = fixes::apply(&homes, &chosen, &mut |writes| {
        decision.writes = writes.to_vec();
        if record(store, &decision)? {
            return Err(used());
        }
        recorded = true;
        Ok(())
    });
    if let Err(error) = applied {
        // Refused: the files are as they were, unless one could not be put back, which the
        // error names. Nothing is taken back on a guess.
        if recorded && let Err(error) = forget(store, &decision.id) {
            tracing::warn!(%error, decision = %decision.id, "could not forget a decision whose fix was not written");
        }
        return Err(error);
    }
    // Written: confirmed, so that its undo may take it back.
    let mut confirmed = decision.clone();
    for w in &mut confirmed.writes {
        w.confirmed = true;
    }
    let Err(error) = put(store, &confirmed) else {
        return Ok(Some(confirmed));
    };
    // Written but not confirmed: taken back while still there as written, and forgotten.
    let writes: Vec<&ReviewWrite> = decision.writes.iter().collect();
    let mut left = Vec::new();
    let cleaned = fixes::take_back(&homes, &writes, &mut |taken| {
        left = taken
            .iter()
            .filter_map(|t| match t {
                Taken::Left(why) => Some(why.clone()),
                Taken::Removed => None,
            })
            .collect();
        Ok(())
    });
    if cleaned.is_ok() && !left.is_empty() {
        if let Err(error) = forget(store, &decision.id) {
            tracing::warn!(%error, decision = %decision.id, "could not forget a decision whose fix was taken back");
        }
        return Err(Error::Conflict(format!(
            "Chauffeur wrote the fix but could not record it ({error}), and left it where it was \
             changed meanwhile: {}",
            left.join("; ")
        )));
    }
    if let Err(stays) = cleaned {
        let paths: Vec<&str> = decision.writes.iter().map(|w| w.path.as_str()).collect();
        return Err(Error::Conflict(format!(
            "Chauffeur wrote the fix in {} but could not record it ({error}), nor take it back \
             ({stays}): remove it there by hand",
            paths.join(" and ")
        )));
    }
    if let Err(error) = forget(store, &decision.id) {
        tracing::warn!(%error, decision = %decision.id, "could not forget a decision whose fix was taken back");
    }
    Err(error)
}

/// Whether `old` is the decision `new` asks for again.
fn same(old: &ReviewDecision, new: &ReviewDecision) -> bool {
    old.subject_ids == new.subject_ids && old.action == new.action && old.note == new.note
}

pub(super) fn forget_decision(store: &Store, id: &str) -> Result<()> {
    let _writing = WRITES.lock().unwrap();
    forget(store, id)
}

fn forget(store: &Store, id: &str) -> Result<()> {
    store.with(|c| c.execute("DELETE FROM review_decisions WHERE id=?1", [id]))?;
    Ok(())
}

/// Inserts a new decision; true when its id is taken by another one.
fn record(store: &Store, decision: &ReviewDecision) -> Result<bool> {
    let json = serde_json::to_string(decision)?;
    store.with(|c| {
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
                .map(|old| !same(&old, decision))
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
    })
}

/// Undoes a decision. An applied one first takes back what it wrote and is still there: what a
/// withdrawal took back already is left, so a group of instructions one of which was withdrawn
/// undoes the others.
pub(super) fn undo(store: &Store, files: Files, decision_id: &str, at: &str) -> Result<()> {
    let _writing = WRITES.lock().unwrap();
    let mut decision = decisions(store)?
        .into_iter()
        .find(|d| d.id == decision_id)
        .ok_or_else(|| {
            Error::NotFound("This answer is unavailable. Reopen Automations › Weekly review".into())
        })?;
    if decision.undone_at.is_some() {
        return Ok(());
    }
    let withdrawn: HashSet<String> = stored(store)?
        .into_iter()
        .filter(|s| s.withdrawal.is_some())
        .map(|s| s.id)
        .collect();
    if decision.subject_ids.iter().all(|id| withdrawn.contains(id)) {
        return Err(Error::Conflict(
            "This fix was withdrawn after two weeks without effect; there is nothing to undo"
                .into(),
        ));
    }
    take_back(
        store,
        files,
        &mut decision,
        at,
        |w| !withdrawn.contains(&w.subject_id),
        |d| d.undone_at = Some(at.into()),
    )
}

/// Takes back the writes of `decision` that `which` names and are confirmed in the files, then
/// changes the decision by `then`. What will become of each write is saved before any file is
/// written, and the decision is changed only once they are. A write never confirmed, or whose
/// take-back was cut short (the daemon stopped between saving it and writing), is left in the
/// files and said so: what they hold may then be the user's. A failure leaves the files and the
/// decision as they were.
fn take_back(
    store: &Store,
    files: Files,
    decision: &mut ReviewDecision,
    at: &str,
    which: impl Fn(&ReviewWrite) -> bool,
    then: impl FnOnce(&mut ReviewDecision),
) -> Result<()> {
    let before = decision.clone();
    let pending: Vec<usize> = (0..decision.writes.len())
        .filter(|&i| {
            let w = &decision.writes[i];
            w.confirmed && w.taken_back_at.is_none() && which(w)
        })
        .collect();
    if !pending.is_empty() {
        let writes: Vec<&ReviewWrite> = pending.iter().map(|&i| &before.writes[i]).collect();
        let mut saved = false;
        let taken = files().and_then(|homes| {
            fixes::take_back(&homes, &writes, &mut |taken| {
                for (&i, taken) in pending.iter().zip(taken) {
                    let w = &mut decision.writes[i];
                    w.taken_back_at = Some(at.into());
                    if let Taken::Left(why) = taken {
                        w.left = Some(why.clone());
                    }
                }
                put(store, decision)?;
                saved = true;
                Ok(())
            })
        });
        if let Err(error) = taken {
            // A file that could not be put back may be without the text, or hold the user's: the
            // marks stay, as for a take-back cut short, and nothing is taken back on a guess.
            if saved && crate::global_instructions::kept(&error) {
                return Err(error);
            }
            if saved && let Err(error) = put(store, &before) {
                tracing::warn!(%error, decision = %before.id, "could not put back a decision whose fix stayed");
            }
            *decision = before;
            return Err(error);
        }
        for &i in &pending {
            decision.writes[i].confirmed = false;
        }
    }
    for w in decision.writes.iter_mut().filter(|w| which(w)) {
        if !w.confirmed && w.taken_back_at.is_none() {
            w.taken_back_at = Some(at.into());
            w.left = Some(format!(
                "Chauffeur never saw it written (the daemon stopped meanwhile): {} was left as it is",
                w.path
            ));
        } else if w.confirmed {
            // Saved as taken back by an attempt cut short: it may hold it still, or the user's.
            w.confirmed = false;
            w.left = Some(format!(
                "Taking it back was cut short (the daemon stopped): check {} and remove it there \
                 if it is still in it",
                w.path
            ));
        }
    }
    then(decision);
    put(store, decision)
}

/// Writes a decision again, as changed by an undo or a withdrawal.
fn put(store: &Store, decision: &ReviewDecision) -> Result<()> {
    let json = serde_json::to_string(decision)?;
    store.with(|c| {
        c.execute(
            "UPDATE review_decisions SET json=?2 WHERE id=?1",
            params![decision.id, json],
        )
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::Origin;
    use super::*;
    use crate::access::Access;
    use chauffeur_protocol::model::AgentKind;

    fn no_files() -> Result<Homes> {
        Err(Error::Unavailable("this test writes no file".into()))
    }

    fn at(y: i32, m: u32, d: u32, h: u32) -> DateTime<Local> {
        Local.with_ymd_and_hms(y, m, d, h, 0, 0).earliest().unwrap()
    }

    fn sunday(m: u32, d: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(2026, m, d).unwrap()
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

    fn external() -> ReviewFix {
        ReviewFix::External {
            system: "Tracker".into(),
            steps: vec!["Add a status".into()],
        }
    }

    fn phrases(words: &[&str], whole_message: bool) -> ReviewCounting {
        ReviewCounting::UserMessages {
            phrases: words.iter().map(|w| w.to_string()).collect(),
            whole_message,
        }
    }

    fn unknown() -> ReviewCounting {
        ReviewCounting::Unknown {
            description: "Permission prompts approved by hand".into(),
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

    /// A store with one ordinary workspace and two chats to write the user's messages in.
    fn store() -> Store {
        let store = Store::open_in_memory().unwrap();
        store
            .with(|c| {
                c.execute_batch(
                    "INSERT INTO workspaces(id,slug,path,branch,state,created_at)
                       VALUES('w','w','/w','b','ready','2026-10-01T00:00:00.000Z');
                     INSERT INTO chats(id,workspace_id,agent,permission_mode,status,created_at) VALUES
                       ('c','w','claude','default','idle','2026-10-01T00:00:00.000Z'),
                       ('fork','w','claude','default','idle','2026-10-01T00:00:00.000Z');",
                )
            })
            .unwrap();
        typed(&store, at(2026, 11, 1, 12), "hello");
        store
    }

    fn say(store: &Store, chat: &str, when: DateTime<Local>, event: serde_json::Value) {
        let ts = stamp(when.with_timezone(&Utc));
        let payload = serde_json::json!({"ts":ts,"event":{"scope":"chat","workspace_id":"w","chat_id":chat,"event":event}});
        store
            .append_event(&ts, Some("w"), Some(chat), false, &payload.to_string())
            .unwrap();
    }

    fn typed(store: &Store, when: DateTime<Local>, text: &str) {
        say(
            store,
            "c",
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
        let key = uuid::Uuid::new_v4().to_string();
        decide(
            store,
            &no_files,
            ReviewDecideParams {
                fix: None,
                subject_ids: ids.iter().map(|s| s.to_string()).collect(),
                action,
                note: note.map(String::from),
                idempotency_key: key.clone(),
            },
            &stamp(at(2026, 11, 29, 20).with_timezone(&Utc)),
            Origin::Mac,
        )
        .map(|_| key)
    }

    fn by_id(store: &Store, now: DateTime<Local>) -> HashMap<String, ReviewSubject> {
        list(store, now)
            .unwrap()
            .into_iter()
            .map(|s| (s.id.clone(), s))
            .collect()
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
    fn an_answer_with_no_subjects_still_makes_a_projection() {
        let input = input(&[]);
        let answer = r#"{"overview":"Nothing new","patterns":[],"experiments":[],"subjects":null}"#;
        assert!(analysis::parse(answer, &input, None).is_ok());
        assert!(analysis::subjects(answer, &input, &[]).unwrap().is_empty());
        let answer = r#"{"overview":"Nothing new","subjects":{"not":"a list"}}"#;
        assert!(analysis::parse(answer, &input, None).is_ok());
        assert!(analysis::subjects(answer, &input, &[]).unwrap().is_empty());
    }

    #[test]
    fn a_subject_keeps_its_id_when_the_model_renames_its_slug() {
        let store = store();
        merge(
            &store,
            vec![proposed("answer-in-french", 1, instruction(), unknown())],
            at(2026, 11, 22, 19),
        )
        .unwrap();
        let answer = serde_json::json!({"overview":"o","subjects":[{"id":"french-answers","title":"subject answer-in-french","evidence_ids":["e1"],
            "minutes_each":1,"measure":{"label":"x"},"fix":{"kind":"instruction","line":"Answer in French.","agents":["claude"]}}]}).to_string();
        let kept = analysis::subjects(&answer, &input(&["e1"]), &stored(&store).unwrap()).unwrap();
        assert_eq!(kept[0].id, "answer-in-french");
    }

    #[test]
    fn a_measure_is_counted_from_the_users_own_messages_with_its_past_weeks() {
        let store = store();
        typed(&store, at(2026, 11, 10, 9), "Traduis en français");
        typed(&store, at(2026, 11, 18, 9), "traduis stp");
        typed(&store, at(2026, 11, 20, 9), "Peux-tu traduire ? traduis.");
        typed(&store, at(2026, 11, 24, 9), "traduis");
        typed(&store, at(2026, 11, 25, 9), "TRADUIS !");
        typed(&store, at(2026, 11, 29, 17), "traduis");
        // None of these count: a word containing it, pasted text, an agent's text, a guest's
        // suggestion, a fork's copy of a message.
        typed(&store, at(2026, 11, 26, 9), "intraduisible");
        typed(
            &store,
            at(2026, 11, 26, 10),
            "see <pasted_content id=\"1\">traduis</pasted_content>",
        );
        say(
            &store,
            "c",
            at(2026, 11, 26, 11),
            serde_json::json!({"type":"assistant_text","message_id":"m","text":"traduis"}),
        );
        say(
            &store,
            "c",
            at(2026, 11, 26, 12),
            serde_json::json!({"type":"user_message","text":"traduis","queued":false,"suggested_by":"guest"}),
        );
        say(
            &store,
            "fork",
            at(2026, 11, 24, 9),
            serde_json::json!({"type":"user_message","text":"traduis","queued":false}),
        );
        // After the review of Sunday 29 at 18:00: next week's.
        typed(&store, at(2026, 11, 29, 19), "traduis");
        let now = at(2026, 11, 29, 19);
        merge(
            &store,
            vec![proposed(
                "french",
                3,
                instruction(),
                phrases(&["traduis"], false),
            )],
            now,
        )
        .unwrap();
        let listed = list(&store, now).unwrap();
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
            ],
            "the week ending Nov 1 is left out: the log does not cover it whole"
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
            &store,
            vec![proposed(
                "merged",
                1,
                instruction(),
                phrases(&["traduis"], true),
            )],
            now,
        )
        .unwrap();
        let whole = &by_id(&store, now)["merged"];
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

    #[test]
    fn a_measure_the_daemon_cannot_count_is_unknown_never_zero() {
        let store = store();
        let now = at(2026, 11, 29, 19);
        merge(
            &store,
            vec![proposed("browser", 2, instruction(), unknown())],
            now,
        )
        .unwrap();
        let s = &list(&store, now).unwrap()[0];
        assert_eq!(s.measure.counting, unknown());
        assert!(s.measure.weeks.is_empty(), "no week, not a week of zero");
        assert!(!s.weight.counted);
        assert_eq!(
            s.weight.occurrences, 2,
            "the evidence's chat-days, a lower bound"
        );
    }

    #[test]
    fn subjects_are_sorted_by_weight() {
        let store = store();
        for day in 23..=28 {
            typed(&store, at(2026, 11, day, 9), "mergé");
        }
        let now = at(2026, 11, 29, 19);
        merge(
            &store,
            vec![
                proposed("light", 1, instruction(), unknown()),
                proposed("merged", 2, instruction(), phrases(&["mergé"], true)),
                proposed("heavy", 30, instruction(), unknown()),
            ],
            now,
        )
        .unwrap();
        let order: Vec<(String, u32)> = list(&store, now)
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

    #[test]
    fn decide_and_undo_are_idempotent() {
        let store = store();
        let now = at(2026, 11, 29, 19);
        merge(
            &store,
            vec![proposed("french", 1, instruction(), unknown())],
            now,
        )
        .unwrap();
        let params = ReviewDecideParams {
            fix: None,
            subject_ids: vec!["french".into(), "french".into()],
            action: ReviewDecisionAction::Later,
            note: Some("  After the release  ".into()),
            idempotency_key: uuid::Uuid::new_v4().to_string(),
        };
        let stale = ReviewDecideParams {
            fix: Some(permission("Bash(ls)", AgentKind::Claude)),
            ..params.clone()
        };
        assert!(matches!(
            decide(
                &store,
                &no_files,
                stale,
                "2026-11-29T19:00:00.000Z",
                Origin::Mac
            ),
            Err(Error::Conflict(_))
        ));
        assert!(decisions(&store).unwrap().is_empty());
        decide(
            &store,
            &no_files,
            params.clone(),
            "2026-11-29T19:00:00.000Z",
            Origin::Mac,
        )
        .unwrap();
        decide(
            &store,
            &no_files,
            params.clone(),
            "2026-11-29T19:00:05.000Z",
            Origin::Mac,
        )
        .unwrap();
        let s = &list(&store, now).unwrap()[0];
        assert_eq!(s.state, ReviewSubjectState::Later);
        assert_eq!(s.decisions.len(), 1);
        assert_eq!(s.decisions[0].recorded_at, "2026-11-29T19:00:00.000Z");
        assert_eq!(s.decisions[0].note.as_deref(), Some("After the release"));
        let other = ReviewDecideParams {
            action: ReviewDecisionAction::Decline,
            ..params.clone()
        };
        assert!(matches!(
            decide(
                &store,
                &no_files,
                other,
                "2026-11-29T19:00:06.000Z",
                Origin::Mac
            ),
            Err(Error::Conflict(_))
        ));
        undo(
            &store,
            &no_files,
            &params.idempotency_key,
            "2026-11-29T19:01:00.000Z",
        )
        .unwrap();
        undo(
            &store,
            &no_files,
            &params.idempotency_key,
            "2026-11-29T19:02:00.000Z",
        )
        .unwrap();
        let s = &list(&store, now).unwrap()[0];
        assert_eq!(s.state, ReviewSubjectState::Open);
        assert_eq!(
            s.decisions[0].undone_at.as_deref(),
            Some("2026-11-29T19:01:00.000Z"),
            "a second undo changes nothing"
        );
        assert!(matches!(
            undo(&store, &no_files, "unknown", "2026-11-29T19:03:00.000Z"),
            Err(Error::NotFound(_))
        ));
    }

    #[test]
    fn apply_is_refused_on_code_and_external_subjects_and_done_is_for_external_ones() {
        let store = store();
        let now = at(2026, 11, 29, 19);
        merge(
            &store,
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
                proposed("external", 1, external(), unknown()),
            ],
            now,
        )
        .unwrap();
        assert!(matches!(
            decide_as(&store, &["code"], ReviewDecisionAction::Apply, None),
            Err(Error::Conflict(m)) if m.contains("not prepared yet")
        ));
        assert!(matches!(
            decide_as(&store, &["instruction", "permission"], ReviewDecisionAction::Apply, None),
            Err(Error::BadRequest(m)) if m.contains("on its own")
        ));
        assert!(matches!(
            decide_as(&store, &["external"], ReviewDecisionAction::Apply, None),
            Err(Error::BadRequest(_))
        ));
        assert!(matches!(
            decide_as(&store, &["instruction"], ReviewDecisionAction::Done, None),
            Err(Error::BadRequest(_))
        ));
        assert!(
            decisions(&store).unwrap().is_empty(),
            "a refusal records nothing"
        );
        decide_as(
            &store,
            &["external"],
            ReviewDecisionAction::Done,
            Some("Added the status"),
        )
        .unwrap();
        let subjects = by_id(&store, now);
        assert_eq!(subjects["external"].state, ReviewSubjectState::Done);
        assert_eq!(subjects["instruction"].state, ReviewSubjectState::Open);
    }

    #[test]
    fn a_refresh_does_not_change_the_fix_of_a_postponed_subject() {
        let store = store();
        merge(
            &store,
            vec![proposed("later", 1, instruction(), unknown())],
            at(2026, 11, 29, 19),
        )
        .unwrap();
        decide_as(&store, &["later"], ReviewDecisionAction::Later, None).unwrap();
        merge(
            &store,
            vec![proposed("later", 9, external(), phrases(&["x"], false))],
            at(2026, 11, 30, 9),
        )
        .unwrap();
        let s = &list(&store, at(2026, 11, 30, 9)).unwrap()[0];
        assert_eq!(s.fix, instruction());
        assert_eq!(s.measure.counting, unknown());
        assert_eq!(s.weight.minutes_each, 1);
    }

    #[test]
    fn a_postponed_subject_comes_back_at_the_next_weekly_review_with_its_counts_up_to_date() {
        let store = store();
        merge(
            &store,
            vec![proposed(
                "later",
                1,
                instruction(),
                phrases(&["traduis"], false),
            )],
            at(2026, 11, 29, 19),
        )
        .unwrap();
        let postponed = decide_as(&store, &["later"], ReviewDecisionAction::Later, None).unwrap();
        // Postponed on Sunday evening, after that review: it waits for the next one.
        weekly(&store, &no_files, sunday(11, 29)).unwrap();
        assert_eq!(
            by_id(&store, at(2026, 11, 30, 9))["later"].state,
            ReviewSubjectState::Later
        );
        typed(&store, at(2026, 12, 2, 9), "traduis");
        typed(&store, at(2026, 12, 3, 9), "traduis");
        weekly(&store, &no_files, sunday(12, 6)).unwrap();
        let back = &by_id(&store, at(2026, 12, 7, 9))["later"];
        assert_eq!(back.state, ReviewSubjectState::Open);
        assert_eq!(
            back.measure
                .weeks
                .last()
                .map(|w| (w.week_end.as_str(), w.count)),
            Some(("2026-12-06", 2))
        );
        assert_eq!(back.decisions[0].id, postponed, "its Later is kept");
        weekly(&store, &no_files, sunday(12, 13)).unwrap();
        assert_eq!(
            by_id(&store, at(2026, 12, 14, 9))["later"].state,
            ReviewSubjectState::Open,
            "it stays back"
        );
    }

    #[test]
    fn a_refresh_keeps_the_fix_a_code_fix_is_prepared_on() {
        let store = store();
        let code = |brief: &str| ReviewFix::Code {
            repos: vec!["web".into()],
            brief: brief.into(),
        };
        merge(
            &store,
            vec![proposed("code", 1, code("first"), unknown())],
            at(2026, 11, 29, 19),
        )
        .unwrap();
        store
            .with(|c| {
                c.execute(
                    "INSERT INTO review_fixes(subject_id, json) VALUES ('code', ?1)",
                    [serde_json::json!({"state":"preparing","agent":"claude"}).to_string()],
                )
            })
            .unwrap();
        merge(
            &store,
            vec![proposed("code", 1, code("second"), unknown())],
            at(2026, 11, 30, 9),
        )
        .unwrap();
        assert_eq!(
            list(&store, at(2026, 11, 30, 9)).unwrap()[0].fix,
            code("first")
        );
        merge(&store, vec![], at(2027, 3, 30, 9)).unwrap();
        assert_eq!(
            stored(&store).unwrap().len(),
            1,
            "a prepared subject is never forgotten"
        );
    }

    #[test]
    fn a_declined_subject_stays_declined_until_its_measure_gets_worse() {
        let store = store();
        typed(&store, at(2026, 11, 24, 9), "mergé");
        typed(&store, at(2026, 11, 25, 9), "mergé");
        merge(
            &store,
            vec![proposed(
                "merged",
                1,
                instruction(),
                phrases(&["mergé"], true),
            )],
            at(2026, 11, 29, 19),
        )
        .unwrap();
        weekly(&store, &no_files, sunday(11, 29)).unwrap();
        decide_as(
            &store,
            &["merged"],
            ReviewDecisionAction::Decline,
            Some("I like typing it"),
        )
        .unwrap();
        let mut again = proposed("merged", 9, external(), phrases(&["merged"], false));
        again.title = "A new title".into();
        merge(&store, vec![again], at(2026, 11, 30, 9)).unwrap();
        let s = &list(&store, at(2026, 11, 30, 9)).unwrap()[0];
        assert_eq!(s.state, ReviewSubjectState::Declined);
        assert_eq!(
            s.title, "Subject merged",
            "the declined fix is kept as decided"
        );
        assert_eq!(s.fix, instruction());
        assert_eq!(s.decisions[0].note.as_deref(), Some("I like typing it"));

        for day in 1..=5 {
            typed(&store, at(2026, 12, day, 9), "mergé");
        }
        weekly(&store, &no_files, sunday(12, 6)).unwrap();
        let s = &list(&store, at(2026, 12, 6, 19)).unwrap()[0];
        assert_eq!(
            s.state,
            ReviewSubjectState::Open,
            "five a week after two is worse"
        );
        assert!(s.worse_since_declined);
        assert_eq!(s.decisions.len(), 1, "the decline is kept");
        let (_, changes) = moved(&store, std::slice::from_ref(s)).unwrap();
        assert_eq!(changes[0].kind, ReviewMoveKind::Returned);

        for day in 7..=11 {
            typed(&store, at(2026, 12, day, 9), "mergé");
        }
        weekly(&store, &no_files, sunday(12, 13)).unwrap();
        let s = &list(&store, at(2026, 12, 13, 19)).unwrap()[0];
        let (_, changes) = moved(&store, std::slice::from_ref(s)).unwrap();
        assert!(
            changes.is_empty(),
            "it returned once, a week ago: {changes:?}"
        );
    }

    #[test]
    fn an_applied_fix_without_effect_after_two_weeks_is_withdrawn() {
        let store = store();
        // Two a week before the fix in both measures; after it, two a week of the first and none
        // of the second.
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
            typed(&store, at(2026, month, day, 9), "traduis");
        }
        for (month, day) in [(11, 17), (11, 18), (11, 24), (11, 25)] {
            typed(&store, at(2026, month, day, 10), "mergé");
        }
        merge(
            &store,
            vec![
                proposed("no-effect", 1, instruction(), phrases(&["traduis"], false)),
                proposed("effect", 1, instruction(), phrases(&["mergé"], false)),
            ],
            at(2026, 11, 29, 18),
        )
        .unwrap();
        // Decisions that wrote nothing: the files are another test's.
        for id in ["no-effect", "effect"] {
            let applied = ReviewDecision {
                id: uuid::Uuid::new_v4().to_string(),
                subject_ids: vec![id.into()],
                action: ReviewDecisionAction::Apply,
                note: None,
                recorded_at: stamp(at(2026, 11, 29, 19).with_timezone(&Utc)),
                undone_at: None,
                writes: Vec::new(),
            };
            store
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
        weekly(&store, &no_files, sunday(12, 6)).unwrap();
        assert_eq!(
            by_id(&store, at(2026, 12, 6, 19))["no-effect"].state,
            ReviewSubjectState::Applied,
            "one week after is not two"
        );
        weekly(&store, &no_files, sunday(12, 13)).unwrap();
        let subjects = by_id(&store, at(2026, 12, 13, 19));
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
            undo(&store, &no_files, &applied, &now()),
            Err(Error::Conflict(_))
        ));
        assert!(matches!(
            decide_as(&store, &["no-effect"], ReviewDecisionAction::Later, None),
            Err(Error::Conflict(_))
        ));
    }

    #[test]
    fn a_weekly_count_is_done_once_and_never_for_an_earlier_sunday() {
        let store = store();
        merge(
            &store,
            vec![proposed(
                "french",
                1,
                instruction(),
                phrases(&["traduis"], false),
            )],
            at(2026, 11, 22, 19),
        )
        .unwrap();
        weekly(&store, &no_files, sunday(11, 29)).unwrap();
        typed(&store, at(2026, 11, 25, 9), "traduis");
        weekly(&store, &no_files, sunday(11, 29)).unwrap();
        weekly(&store, &no_files, sunday(11, 22)).unwrap();
        let s = &list(&store, at(2026, 11, 30, 9)).unwrap()[0];
        assert_eq!(
            s.measure
                .weeks
                .last()
                .map(|w| (w.week_end.as_str(), w.count)),
            Some(("2026-11-29", 0))
        );
        assert_eq!(
            store.kv_get("reviews.counted_week").unwrap().as_deref(),
            Some("2026-11-29")
        );
    }

    #[test]
    fn a_subject_stays_back_once_worse_even_when_that_weeks_count_was_missed() {
        let store = store();
        typed(&store, at(2026, 11, 24, 9), "mergé");
        typed(&store, at(2026, 11, 25, 9), "mergé");
        merge(
            &store,
            vec![proposed(
                "merged",
                1,
                instruction(),
                phrases(&["mergé"], true),
            )],
            at(2026, 11, 29, 19),
        )
        .unwrap();
        decide_as(&store, &["merged"], ReviewDecisionAction::Decline, None).unwrap();
        for day in 1..=5 {
            typed(&store, at(2026, 12, day, 9), "mergé");
        }
        typed(&store, at(2026, 12, 8, 9), "mergé");
        // The count of December 6 failed; the next one counts every week again.
        weekly(&store, &no_files, sunday(12, 13)).unwrap();
        let s = &list(&store, at(2026, 12, 13, 19)).unwrap()[0];
        assert_eq!(
            s.state,
            ReviewSubjectState::Open,
            "worse on December 6, back to one since"
        );
        assert!(s.worse_since_declined);
    }

    #[test]
    fn a_subject_back_from_a_decline_stays_back_when_its_baseline_leaves_the_counted_weeks() {
        let store = store();
        typed(&store, at(2026, 11, 24, 9), "mergé");
        typed(&store, at(2026, 11, 25, 9), "mergé");
        merge(
            &store,
            vec![proposed(
                "merged",
                1,
                instruction(),
                phrases(&["mergé"], true),
            )],
            at(2026, 11, 29, 19),
        )
        .unwrap();
        decide_as(&store, &["merged"], ReviewDecisionAction::Decline, None).unwrap();
        // Long after the decline, no longer proposed nor listed, it gets worse.
        merge(
            &store,
            vec![proposed("other", 1, external(), unknown())],
            at(2026, 12, 20, 19),
        )
        .unwrap();
        for day in 28..=31 {
            typed(&store, at(2026, 12, day, 9), "mergé");
        }
        typed(&store, at(2027, 1, 1, 9), "mergé");
        assert!(!by_id(&store, at(2027, 1, 3, 19)).contains_key("merged"));
        weekly(
            &store,
            &no_files,
            NaiveDate::from_ymd_opt(2027, 1, 3).unwrap(),
        )
        .unwrap();
        assert_eq!(
            by_id(&store, at(2027, 1, 3, 19))["merged"].state,
            ReviewSubjectState::Open
        );
        // The week before the decline leaves the counted weeks.
        let mut s = stored(&store)
            .unwrap()
            .into_iter()
            .find(|s| s.id == "merged")
            .unwrap();
        s.measure
            .weeks
            .retain(|w| w.week_end.as_str() > "2026-11-29");
        save(&store, std::slice::from_ref(&s)).unwrap();
        let s = &by_id(&store, at(2027, 1, 4, 9))["merged"];
        assert_eq!(s.state, ReviewSubjectState::Open);
        assert!(s.worse_since_declined);
    }

    #[test]
    fn undoing_a_later_decline_leaves_a_subject_back_from_the_earlier_one() {
        let store = store();
        typed(&store, at(2026, 11, 24, 9), "mergé");
        typed(&store, at(2026, 11, 25, 9), "mergé");
        merge(
            &store,
            vec![proposed(
                "merged",
                1,
                instruction(),
                phrases(&["mergé"], true),
            )],
            at(2026, 11, 29, 19),
        )
        .unwrap();
        decide_as(&store, &["merged"], ReviewDecisionAction::Decline, None).unwrap();
        for day in 1..=5 {
            typed(&store, at(2026, 12, day, 9), "mergé");
        }
        weekly(&store, &no_files, sunday(12, 6)).unwrap();
        let second = uuid::Uuid::new_v4().to_string();
        let params = ReviewDecideParams {
            fix: None,
            subject_ids: vec!["merged".into()],
            action: ReviewDecisionAction::Decline,
            note: None,
            idempotency_key: second.clone(),
        };
        decide(
            &store,
            &no_files,
            params,
            &stamp(at(2026, 12, 6, 20).with_timezone(&Utc)),
            Origin::Mac,
        )
        .unwrap();
        for day in 7..=11 {
            typed(&store, at(2026, 12, day, 9), "mergé");
            typed(&store, at(2026, 12, day, 10), "mergé");
        }
        weekly(&store, &no_files, sunday(12, 13)).unwrap();
        let mut s = stored(&store).unwrap().remove(0);
        assert_eq!(s.returned_from.len(), 2);
        s.measure
            .weeks
            .retain(|w| w.week_end.as_str() > "2026-12-06");
        save(&store, std::slice::from_ref(&s)).unwrap();
        undo(&store, &no_files, &second, &now()).unwrap();
        assert_eq!(
            list(&store, at(2026, 12, 14, 9)).unwrap()[0].state,
            ReviewSubjectState::Open
        );
    }

    #[test]
    fn a_catch_up_count_keeps_the_later_weeks_a_refresh_counted() {
        let store = store();
        typed(&store, at(2026, 12, 2, 9), "traduis");
        merge(
            &store,
            vec![proposed(
                "french",
                1,
                instruction(),
                phrases(&["traduis"], false),
            )],
            at(2026, 12, 9, 9),
        )
        .unwrap();
        weekly(&store, &no_files, sunday(11, 29)).unwrap();
        let s = &list(&store, at(2026, 12, 9, 9)).unwrap()[0];
        assert_eq!(
            s.measure
                .weeks
                .last()
                .map(|w| (w.week_end.as_str(), w.count)),
            Some(("2026-12-06", 1))
        );
    }

    #[tokio::test]
    async fn a_subject_the_daemon_cannot_read_does_not_stop_the_present_reviews() {
        let dir = tempfile::tempdir().unwrap();
        let d = super::super::tests::seed(dir.path()).await;
        d.store
            .with(|c| {
                c.execute_batch(
                    "INSERT INTO review_subjects(id,json,updated_at) VALUES('broken','{not json','2026-11-29T19:00:00.000Z');
                     INSERT INTO review_decisions(id,json,recorded_at) VALUES('broken','{not json','2026-11-29T19:00:00.000Z');",
                )
            })
            .unwrap();
        assert!(info(&d).unwrap().subjects.is_empty());
        assert!(data::input(&d).is_ok(), "a refresh still gets its input");
        d.chats.sidecar.shutdown().await;
    }

    #[tokio::test]
    async fn the_weekly_review_is_announced_to_the_phone_only_with_a_subject_to_decide() {
        let dir = tempfile::tempdir().unwrap();
        let d = super::super::tests::seed(dir.path()).await;
        let sunday: NaiveDate = "2026-11-29".parse().unwrap();
        let mut live = d.events.subscribe();
        assert!(!super::super::announce_weekly(&d, sunday).unwrap());
        merge(
            &d.store,
            vec![proposed("french", 1, line("Answer in French."), unknown())],
            Local::now(),
        )
        .unwrap();
        assert!(super::super::announce_weekly(&d, sunday).unwrap());
        let envelope = live.recv().await.unwrap();
        assert!(
            envelope.seq.is_some(),
            "persisted, so the mobile host's push sees it"
        );
        assert!(matches!(
            &envelope.event,
            chauffeur_protocol::events::Event::Registry {
                event: chauffeur_protocol::events::RegistryEvent::WeeklyReviewReady { week },
            } if week == "2026-11-29"
        ));
        decide(
            &d.store,
            &no_files,
            ReviewDecideParams {
                fix: None,
                subject_ids: vec!["french".into()],
                action: ReviewDecisionAction::Decline,
                note: None,
                idempotency_key: uuid::Uuid::new_v4().to_string(),
            },
            &now(),
            Origin::Mac,
        )
        .unwrap();
        assert!(!super::super::announce_weekly(&d, sunday).unwrap());
        d.chats.sidecar.shutdown().await;
    }

    #[test]
    fn a_review_too_large_for_the_phone_is_refused_small_and_its_screens_data_left_out() {
        let trimmed = crate::rpc::phone_reviews(serde_json::json!({
            "subjects": [{"id": "s"}], "projection": {"overview": "o"}, "reports": [{}], "followups": [{}],
        }))
        .unwrap();
        assert_eq!(trimmed["subjects"][0]["id"], "s");
        assert!(trimmed["projection"].is_null());
        assert_eq!(trimmed["reports"], serde_json::json!([]));
        let large = serde_json::json!({ "subjects": [{"id": "s", "title": "x".repeat(3 << 20)}] });
        match crate::rpc::phone_reviews(large) {
            Err(Error::Unavailable(message)) => {
                assert!(message.contains("too large to show on the phone"));
                assert!(message.len() < 200, "small enough for any session");
            }
            other => panic!("{other:?}"),
        }
    }

    #[tokio::test]
    async fn a_decision_from_the_mobile_host_is_the_phone_s_and_cannot_allow_a_permission() {
        let dir = tempfile::tempdir().unwrap();
        let d = super::super::tests::seed(dir.path()).await;
        merge(
            &d.store,
            vec![proposed(
                "tests",
                1,
                permission("Bash(npm test:*)", AgentKind::Claude),
                unknown(),
            )],
            Local::now(),
        )
        .unwrap();
        let call = |action: &str| -> chauffeur_protocol::client::ClientCall {
            serde_json::from_value(serde_json::json!({"method": "reviews.decide", "params": {
                "subject_ids": ["tests"], "action": action, "note": null,
                "idempotency_key": uuid::Uuid::new_v4().to_string(),
            }}))
            .unwrap()
        };
        let refused = crate::rpc::handle_from(&d, Access::Phone, call("apply")).await;
        assert!(
            matches!(&refused, Err(Error::BadRequest(m)) if m == super::super::PERMISSION_ON_THE_MAC),
            "{refused:?}"
        );
        assert!(decisions(&d.store).unwrap().is_empty());
        let answer = crate::rpc::handle_from(&d, Access::Phone, call("later"))
            .await
            .unwrap();
        assert_eq!(decisions(&d.store).unwrap().len(), 1);
        d.store
            .kv_set("reviews.projection", r#"{"generated_at":"2026-11-20T10:00:00.000Z","source_seq":1,"overview":"Earlier insights","patterns":[],"experiments":[],"gaps":[],"report_ids":[]}"#)
            .unwrap();
        let info: chauffeur_protocol::client::ClientCall =
            serde_json::from_value(serde_json::json!({"method": "reviews.info", "params": {}}))
                .unwrap();
        for answer in [
            answer,
            crate::rpc::handle_from(&d, Access::Phone, info.clone())
                .await
                .unwrap(),
        ] {
            assert_eq!(answer["subjects"][0]["id"], "tests");
            assert!(
                answer["projection"].is_null(),
                "the phone gets the subjects only"
            );
        }
        let mac = crate::rpc::handle_from(&d, Access::Private, info)
            .await
            .unwrap();
        assert_eq!(mac["projection"]["overview"], "Earlier insights");
        d.chats.sidecar.shutdown().await;
    }

    #[tokio::test]
    async fn reviews_without_subjects_read_as_before() {
        let dir = tempfile::tempdir().unwrap();
        let d = super::super::tests::seed(dir.path()).await;
        d.store
            .kv_set("reviews.projection", r#"{"generated_at":"2026-11-20T10:00:00.000Z","source_seq":1,"overview":"Earlier insights","patterns":[],"experiments":[],"gaps":[],"report_ids":[]}"#)
            .unwrap();
        let info = info(&d).unwrap();
        assert_eq!(info.projection.unwrap().overview, "Earlier insights");
        assert!(info.subjects.is_empty() && info.moved.is_empty() && info.counted_week.is_none());
        let old: ReviewsInfo = serde_json::from_value(serde_json::json!({"auto_refresh_enabled":false,"source_seq":0,"projection":null,"reports":[],
            "followups":[],"running":false,"stale":false,"last_error":null,"coverage_start":"2026-11-01","coverage_end":"2026-11-28","next_weekly":null})).unwrap();
        assert!(old.subjects.is_empty());
        d.chats.sidecar.shutdown().await;
    }

    /// Agents' folders of a test, never the user's.
    struct Folders {
        _dir: tempfile::TempDir,
        homes: Homes,
    }

    fn folders() -> Folders {
        let dir = tempfile::tempdir().unwrap();
        let homes = Homes {
            claude: dir.path().join(".claude"),
            codex: dir.path().join(".codex"),
            home: Some(dir.path().to_path_buf()),
        };
        std::fs::create_dir(&homes.claude).unwrap();
        std::fs::create_dir(&homes.codex).unwrap();
        Folders { _dir: dir, homes }
    }

    impl Folders {
        fn claude(&self) -> std::path::PathBuf {
            self.homes.claude.join("CLAUDE.md")
        }
        fn codex(&self) -> std::path::PathBuf {
            self.homes.codex.join("AGENTS.md")
        }
        fn settings(&self) -> std::path::PathBuf {
            self.homes.claude.join("settings.json")
        }
        fn decide(
            &self,
            store: &Store,
            ids: &[&str],
            action: ReviewDecisionAction,
        ) -> Result<String> {
            self.decide_from(store, ids, action, Origin::Mac)
        }
        fn decide_from(
            &self,
            store: &Store,
            ids: &[&str],
            action: ReviewDecisionAction,
            origin: Origin,
        ) -> Result<String> {
            let key = uuid::Uuid::new_v4().to_string();
            let homes = self.homes.clone();
            decide(
                store,
                &move || Ok(homes.clone()),
                ReviewDecideParams {
                    fix: None,
                    subject_ids: ids.iter().map(|s| s.to_string()).collect(),
                    action,
                    note: None,
                    idempotency_key: key.clone(),
                },
                &stamp(at(2026, 11, 29, 20).with_timezone(&Utc)),
                origin,
            )
            .map(|_| key)
        }
        fn undo(&self, store: &Store, id: &str) -> Result<()> {
            let homes = self.homes.clone();
            undo(store, &move || Ok(homes.clone()), id, &now())
        }
        fn weekly(&self, store: &Store, sunday: NaiveDate) {
            let homes = self.homes.clone();
            weekly(store, &move || Ok(homes.clone()), sunday).unwrap();
        }
    }

    fn read(path: &std::path::Path) -> String {
        std::fs::read_to_string(path).unwrap()
    }

    fn line(text: &str) -> ReviewFix {
        ReviewFix::Instruction {
            line: text.into(),
            agents: vec![AgentKind::Claude, AgentKind::Codex],
        }
    }

    fn permission(rule: &str, agent: AgentKind) -> ReviewFix {
        ReviewFix::Permission {
            rule: rule.into(),
            agent,
        }
    }

    fn decision(store: &Store, id: &str) -> ReviewDecision {
        decisions(store)
            .unwrap()
            .into_iter()
            .find(|d| d.id == id)
            .unwrap()
    }

    #[test]
    fn instructions_applied_together_are_written_once_each_and_their_undo_gives_the_files_back() {
        let f = folders();
        let claude = "# Me\r\n\r\n- Be brief.\r\n";
        std::fs::write(f.claude(), claude).unwrap();
        let store = store();
        let now = at(2026, 11, 29, 19);
        merge(
            &store,
            vec![
                proposed("french", 1, line("Answer in French."), unknown()),
                proposed(
                    "tests",
                    1,
                    line("Run the tests before a commit."),
                    unknown(),
                ),
            ],
            now,
        )
        .unwrap();
        let id = f
            .decide(&store, &["french", "tests"], ReviewDecisionAction::Apply)
            .unwrap();
        assert_eq!(
            read(&f.claude()),
            "# Me\r\n\r\n- Be brief.\r\n- Answer in French.\r\n- Run the tests before a commit.\r\n"
        );
        assert_eq!(
            read(&f.codex()),
            "- Answer in French.\n- Run the tests before a commit.\n",
            "a missing file is made"
        );
        let applied = decision(&store, &id);
        let written: Vec<(&str, AgentKind, &str)> = applied
            .writes
            .iter()
            .map(|w| (w.subject_id.as_str(), w.agent, w.path.as_str()))
            .collect();
        assert_eq!(
            written,
            [
                ("french", AgentKind::Claude, "~/.claude/CLAUDE.md"),
                ("french", AgentKind::Codex, "~/.codex/AGENTS.md"),
                ("tests", AgentKind::Claude, "~/.claude/CLAUDE.md"),
                ("tests", AgentKind::Codex, "~/.codex/AGENTS.md"),
            ]
        );
        assert!(
            by_id(&store, now)
                .values()
                .all(|s| s.state == ReviewSubjectState::Applied)
        );
        f.undo(&store, &id).unwrap();
        assert_eq!(read(&f.claude()), claude);
        assert_eq!(read(&f.codex()), "");
        let undone = decision(&store, &id);
        assert!(undone.undone_at.is_some());
        assert!(
            undone
                .writes
                .iter()
                .all(|w| w.taken_back_at.is_some() && w.left.is_none())
        );
        assert!(
            by_id(&store, now)
                .values()
                .all(|s| s.state == ReviewSubjectState::Open)
        );
    }

    #[test]
    fn undo_leaves_an_instruction_the_user_changed_or_copied_and_says_why() {
        let f = folders();
        let store = store();
        let now = at(2026, 11, 29, 19);
        merge(
            &store,
            vec![proposed("french", 1, line("Answer in French."), unknown())],
            now,
        )
        .unwrap();
        let id = f
            .decide(&store, &["french"], ReviewDecisionAction::Apply)
            .unwrap();
        let claude = "- Answer in French, always.\n";
        std::fs::write(f.claude(), claude).unwrap();
        let codex = "- Answer in French.\n\n- Answer in French.\n";
        std::fs::write(f.codex(), codex).unwrap();
        f.undo(&store, &id).unwrap();
        assert_eq!(read(&f.claude()), claude);
        assert_eq!(read(&f.codex()), codex);
        let left: Vec<String> = decision(&store, &id)
            .writes
            .into_iter()
            .map(|w| w.left.unwrap())
            .collect();
        assert!(left[0].contains("no longer holds it"), "{}", left[0]);
        assert!(left[1].contains("2 times"), "{}", left[1]);
        assert_eq!(by_id(&store, now)["french"].state, ReviewSubjectState::Open);
    }

    #[test]
    fn a_write_refused_leaves_every_file_and_the_subject_undecided() {
        let f = folders();
        let target = f.homes.claude.join("elsewhere.md");
        std::fs::write(&target, "- Mine.\n").unwrap();
        std::os::unix::fs::symlink(&target, f.claude()).unwrap();
        let store = store();
        let now = at(2026, 11, 29, 19);
        merge(
            &store,
            vec![proposed("french", 1, line("Answer in French."), unknown())],
            now,
        )
        .unwrap();
        let refused = f.decide(&store, &["french"], ReviewDecisionAction::Apply);
        assert!(
            matches!(&refused, Err(Error::Conflict(m)) if m.contains("symbolic link")),
            "{refused:?}"
        );
        assert!(!f.codex().exists(), "both files or neither");
        assert_eq!(read(&target), "- Mine.\n");
        let s = &by_id(&store, now)["french"];
        assert_eq!(s.state, ReviewSubjectState::Open);
        assert!(s.decisions.is_empty());
    }

    #[test]
    fn an_agent_not_on_this_machine_is_passed_over_and_an_instruction_there_already_is_not_written()
    {
        let f = folders();
        std::fs::remove_dir(&f.homes.codex).unwrap();
        std::fs::write(f.claude(), "Answer   in French.\n").unwrap();
        let store = store();
        let now = at(2026, 11, 29, 19);
        merge(
            &store,
            vec![
                proposed("french", 1, line("Answer in French."), unknown()),
                proposed("brief", 1, line("Be brief."), unknown()),
            ],
            now,
        )
        .unwrap();
        let id = f
            .decide(&store, &["french", "brief"], ReviewDecisionAction::Apply)
            .unwrap();
        assert_eq!(read(&f.claude()), "Answer   in French.\n\n- Be brief.\n");
        let written: Vec<(String, AgentKind)> = decision(&store, &id)
            .writes
            .into_iter()
            .map(|w| (w.subject_id, w.agent))
            .collect();
        assert_eq!(written, [("brief".to_string(), AgentKind::Claude)]);
        f.undo(&store, &id).unwrap();
        assert_eq!(
            read(&f.claude()),
            "Answer   in French.\n",
            "the user's own stays"
        );
    }

    #[test]
    fn a_permission_is_added_to_claude_codes_settings_and_its_undo_gives_the_file_back() {
        let f = folders();
        let settings = "{\n  \"model\": \"opus\",\n  \"permissions\": {\n    \"allow\": [\n      \"Bash(ls:*)\"\n    ]\n  }\n}\n";
        std::fs::write(f.settings(), settings).unwrap();
        let store = store();
        let now = at(2026, 11, 29, 19);
        merge(
            &store,
            vec![
                proposed(
                    "tests",
                    1,
                    permission("Bash(npm test:*)", AgentKind::Claude),
                    unknown(),
                ),
                proposed(
                    "codex",
                    1,
                    permission("npm test", AgentKind::Codex),
                    unknown(),
                ),
                proposed(
                    "bad",
                    1,
                    permission("run the tests", AgentKind::Claude),
                    unknown(),
                ),
                proposed("french", 1, line("Answer in French."), unknown()),
            ],
            now,
        )
        .unwrap();
        assert!(matches!(
            f.decide(&store, &["tests", "french"], ReviewDecisionAction::Apply),
            Err(Error::BadRequest(m)) if m.contains("on its own")
        ));
        assert!(matches!(
            f.decide(&store, &["codex"], ReviewDecisionAction::Apply),
            Err(Error::Unavailable(m)) if m.contains("Claude Code only")
        ));
        assert!(matches!(
            f.decide(&store, &["bad"], ReviewDecisionAction::Apply),
            Err(Error::BadRequest(_))
        ));
        assert_eq!(read(&f.settings()), settings);
        let id = f
            .decide(&store, &["tests"], ReviewDecisionAction::Apply)
            .unwrap();
        assert_eq!(
            read(&f.settings()),
            "{\n  \"model\": \"opus\",\n  \"permissions\": {\n    \"allow\": [\n      \"Bash(ls:*)\",\n      \"Bash(npm test:*)\"\n    ]\n  }\n}\n"
        );
        assert_eq!(
            by_id(&store, now)["tests"].state,
            ReviewSubjectState::Applied
        );
        f.undo(&store, &id).unwrap();
        assert_eq!(read(&f.settings()), settings);
        assert_eq!(by_id(&store, now)["tests"].state, ReviewSubjectState::Open);
    }

    #[test]
    fn the_phone_reads_declines_and_postpones_a_permission_but_never_applies_it() {
        let f = folders();
        let settings = "{\n  \"permissions\": {\n    \"allow\": []\n  }\n}\n";
        std::fs::write(f.settings(), settings).unwrap();
        let store = store();
        let now = at(2026, 11, 29, 19);
        merge(
            &store,
            vec![
                proposed(
                    "tests",
                    1,
                    permission("Bash(npm test:*)", AgentKind::Claude),
                    unknown(),
                ),
                proposed("french", 1, line("Answer in French."), unknown()),
            ],
            now,
        )
        .unwrap();
        for ids in [&["tests"][..], &["french", "tests"][..]] {
            assert!(matches!(
                f.decide_from(&store, ids, ReviewDecisionAction::Apply, Origin::Phone),
                Err(Error::BadRequest(m)) if m == super::super::PERMISSION_ON_THE_MAC
            ));
        }
        assert_eq!(read(&f.settings()), settings);
        assert!(decisions(&store).unwrap().is_empty());
        assert_eq!(by_id(&store, now)["tests"].state, ReviewSubjectState::Open);
        // An instruction is applied from the phone as from the Mac.
        f.decide_from(
            &store,
            &["french"],
            ReviewDecisionAction::Apply,
            Origin::Phone,
        )
        .unwrap();
        let later = f
            .decide_from(
                &store,
                &["tests"],
                ReviewDecisionAction::Later,
                Origin::Phone,
            )
            .unwrap();
        assert_eq!(by_id(&store, now)["tests"].state, ReviewSubjectState::Later);
        f.undo(&store, &later).unwrap();
        f.decide_from(
            &store,
            &["tests"],
            ReviewDecisionAction::Decline,
            Origin::Phone,
        )
        .unwrap();
        assert_eq!(
            by_id(&store, now)["tests"].state,
            ReviewSubjectState::Declined
        );
        assert_eq!(read(&f.settings()), settings);
    }

    #[test]
    fn a_permission_is_refused_on_settings_that_are_a_link_or_not_json_and_left_when_the_user_removed_it()
     {
        let f = folders();
        let store = store();
        let now = at(2026, 11, 29, 19);
        merge(
            &store,
            vec![proposed(
                "tests",
                1,
                permission("Bash(npm test:*)", AgentKind::Claude),
                unknown(),
            )],
            now,
        )
        .unwrap();
        std::fs::write(f.settings(), "{\"model\": \"opus\",}").unwrap();
        assert!(matches!(
            f.decide(&store, &["tests"], ReviewDecisionAction::Apply),
            Err(Error::Conflict(m)) if m.contains("not valid JSON")
        ));
        assert_eq!(read(&f.settings()), "{\"model\": \"opus\",}");
        std::fs::remove_file(f.settings()).unwrap();
        let real = f.homes.claude.join("dotfiles.json");
        std::fs::write(&real, "{}").unwrap();
        std::os::unix::fs::symlink(&real, f.settings()).unwrap();
        assert!(matches!(
            f.decide(&store, &["tests"], ReviewDecisionAction::Apply),
            Err(Error::Conflict(m)) if m.contains("symbolic link")
        ));
        assert_eq!(read(&real), "{}");
        assert!(by_id(&store, now)["tests"].decisions.is_empty());
        std::fs::remove_file(f.settings()).unwrap();
        let id = f
            .decide(&store, &["tests"], ReviewDecisionAction::Apply)
            .unwrap();
        let mine = "{\"permissions\": {\"allow\": [\"Bash(ls:*)\"]}}";
        std::fs::write(f.settings(), mine).unwrap();
        f.undo(&store, &id).unwrap();
        assert_eq!(read(&f.settings()), mine);
        let left = decision(&store, &id).writes[0].left.clone().unwrap();
        assert!(left.contains("no longer allows"), "{left}");
    }

    #[test]
    fn a_withdrawal_takes_back_its_instruction_and_undoing_its_group_takes_back_the_others() {
        let f = folders();
        let store = store();
        // Two a week before the fixes in both measures; after them, two a week of the first and
        // none of the second.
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
            typed(&store, at(2026, month, day, 9), "traduis");
        }
        for (month, day) in [(11, 17), (11, 18), (11, 24), (11, 25)] {
            typed(&store, at(2026, month, day, 10), "mergé");
        }
        merge(
            &store,
            vec![
                proposed(
                    "no-effect",
                    1,
                    line("Answer in French."),
                    phrases(&["traduis"], false),
                ),
                proposed(
                    "effect",
                    1,
                    line("Merge when green."),
                    phrases(&["mergé"], false),
                ),
            ],
            at(2026, 11, 29, 18),
        )
        .unwrap();
        let id = f
            .decide(
                &store,
                &["no-effect", "effect"],
                ReviewDecisionAction::Apply,
            )
            .unwrap();
        // A withdrawal that cannot write is tried again at the next count.
        let codex = read(&f.codex());
        std::fs::remove_file(f.codex()).unwrap();
        std::fs::write(f.homes.codex.join("real.md"), &codex).unwrap();
        std::os::unix::fs::symlink(f.homes.codex.join("real.md"), f.codex()).unwrap();
        f.weekly(&store, sunday(12, 6));
        f.weekly(&store, sunday(12, 13));
        assert_eq!(
            by_id(&store, at(2026, 12, 13, 19))["no-effect"].state,
            ReviewSubjectState::Applied
        );
        assert_eq!(
            read(&f.claude()),
            "- Answer in French.\n- Merge when green.\n"
        );
        std::fs::remove_file(f.codex()).unwrap();
        std::fs::rename(f.homes.codex.join("real.md"), f.codex()).unwrap();
        f.weekly(&store, sunday(12, 20));
        let subjects = by_id(&store, at(2026, 12, 20, 19));
        assert_eq!(subjects["no-effect"].state, ReviewSubjectState::Withdrawn);
        assert_eq!(subjects["effect"].state, ReviewSubjectState::Applied);
        assert_eq!(read(&f.claude()), "- Merge when green.\n");
        assert_eq!(read(&f.codex()), "- Merge when green.\n");
        f.undo(&store, &id).unwrap();
        assert_eq!(read(&f.claude()), "");
        assert_eq!(read(&f.codex()), "");
        let subjects = by_id(&store, at(2026, 12, 20, 19));
        assert_eq!(subjects["no-effect"].state, ReviewSubjectState::Withdrawn);
        assert_eq!(subjects["effect"].state, ReviewSubjectState::Open);
        assert!(
            decision(&store, &id)
                .writes
                .iter()
                .all(|w| w.taken_back_at.is_some() && w.left.is_none())
        );
    }

    #[test]
    fn two_withdrawals_of_one_group_on_one_sunday_are_both_kept() {
        let f = folders();
        let store = store();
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
            typed(&store, at(2026, month, day, 9), "traduis");
        }
        merge(
            &store,
            vec![
                proposed(
                    "a",
                    1,
                    line("Answer in French."),
                    phrases(&["traduis"], false),
                ),
                proposed("b", 1, line("Say done."), phrases(&["traduis"], false)),
                proposed("c", 1, line("Merge when green."), unknown()),
            ],
            at(2026, 11, 29, 18),
        )
        .unwrap();
        let id = f
            .decide(&store, &["a", "b", "c"], ReviewDecisionAction::Apply)
            .unwrap();
        f.weekly(&store, sunday(12, 6));
        f.weekly(&store, sunday(12, 13));
        let subjects = by_id(&store, at(2026, 12, 13, 19));
        assert_eq!(subjects["a"].state, ReviewSubjectState::Withdrawn);
        assert_eq!(subjects["b"].state, ReviewSubjectState::Withdrawn);
        assert_eq!(read(&f.claude()), "- Merge when green.\n");
        let taken: Vec<bool> = decision(&store, &id)
            .writes
            .iter()
            .map(|w| w.taken_back_at.is_some())
            .collect();
        assert_eq!(taken, [true, true, true, true, false, false]);
        f.undo(&store, &id).unwrap();
        assert_eq!(read(&f.claude()), "");
        assert_eq!(read(&f.codex()), "");
    }

    #[test]
    fn undo_leaves_a_file_whose_folder_is_another_profile_now() {
        let f = folders();
        let store = store();
        let now = at(2026, 11, 29, 19);
        merge(
            &store,
            vec![proposed("french", 1, line("Answer in French."), unknown())],
            now,
        )
        .unwrap();
        let id = f
            .decide(&store, &["french"], ReviewDecisionAction::Apply)
            .unwrap();
        let other = f.homes.codex.with_file_name("codex-a");
        std::fs::rename(&f.homes.codex, &other).unwrap();
        std::fs::create_dir(&f.homes.codex).unwrap();
        std::fs::write(f.codex(), "- Answer in French.\n").unwrap();
        f.undo(&store, &id).unwrap();
        assert_eq!(
            read(&f.codex()),
            "- Answer in French.\n",
            "the other profile's own"
        );
        assert_eq!(read(&f.claude()), "");
        let left = decision(&store, &id).writes[1].left.clone().unwrap();
        assert!(left.contains("another one now"), "{left}");
    }

    #[test]
    fn an_instruction_is_taken_back_without_the_blanks_the_user_had() {
        let f = folders();
        for before in [
            " \t\r\n",
            "\r\n",
            "Intro.\n\n",
            "Intro.\n\n  \n",
            "- a\n",
            "Intro.\n",
        ] {
            std::fs::write(f.claude(), before).unwrap();
            std::fs::write(f.codex(), before).unwrap();
            let store = store();
            merge(
                &store,
                vec![proposed("french", 1, line("Answer in French."), unknown())],
                at(2026, 11, 29, 19),
            )
            .unwrap();
            let id = f
                .decide(&store, &["french"], ReviewDecisionAction::Apply)
                .unwrap();
            assert_ne!(read(&f.claude()), before);
            f.undo(&store, &id).unwrap();
            assert_eq!(read(&f.claude()), before);
            assert_eq!(read(&f.codex()), before);
        }
    }

    #[test]
    fn an_instruction_its_undo_could_not_take_back_is_not_applied() {
        let f = folders();
        let store = store();
        let now = at(2026, 11, 29, 19);
        merge(
            &store,
            vec![proposed(
                "notes",
                1,
                line("<em>Keep notes.</em>"),
                unknown(),
            )],
            now,
        )
        .unwrap();
        assert!(matches!(
            f.decide(&store, &["notes"], ReviewDecisionAction::Apply),
            Err(Error::BadRequest(m)) if m.contains("plain instruction")
        ));
        assert!(!f.claude().exists() && !f.codex().exists());
        assert_eq!(by_id(&store, now)["notes"].state, ReviewSubjectState::Open);
    }

    #[test]
    fn nothing_is_written_when_the_decision_cannot_be_recorded_first() {
        let f = folders();
        let store = store();
        merge(
            &store,
            vec![
                proposed("french", 1, line("Answer in French."), unknown()),
                proposed(
                    "tests",
                    1,
                    permission("Bash(npm test:*)", AgentKind::Claude),
                    unknown(),
                ),
            ],
            at(2026, 11, 29, 19),
        )
        .unwrap();
        let subjects: HashMap<String, Stored> = stored(&store)
            .unwrap()
            .into_iter()
            .map(|s| (s.id.clone(), s))
            .collect();
        for id in ["french", "tests"] {
            let refused = fixes::apply(&f.homes, &[&subjects[id]], &mut |_| {
                Err(Error::Unavailable("the store is gone".into()))
            });
            assert!(matches!(refused, Err(Error::Unavailable(_))), "{id}");
        }
        assert!(!f.claude().exists() && !f.codex().exists() && !f.settings().exists());
    }

    #[test]
    fn undo_leaves_an_instruction_whose_list_mark_the_user_changed() {
        let f = folders();
        let store = store();
        merge(
            &store,
            vec![proposed("notes", 1, line("Keep notes."), unknown())],
            at(2026, 11, 29, 19),
        )
        .unwrap();
        let id = f
            .decide(&store, &["notes"], ReviewDecisionAction::Apply)
            .unwrap();
        assert_eq!(decision(&store, &id).writes[0].inserted, "- Keep notes.\n");
        std::fs::write(f.claude(), "* Keep notes.\n").unwrap();
        f.undo(&store, &id).unwrap();
        assert_eq!(read(&f.claude()), "* Keep notes.\n");
        assert_eq!(read(&f.codex()), "");
    }

    #[test]
    fn a_write_never_confirmed_or_a_take_back_cut_short_is_left_and_said() {
        let f = folders();
        let store = store();
        merge(
            &store,
            vec![
                proposed("a", 1, line("Answer in French."), unknown()),
                proposed("b", 1, line("Be brief."), unknown()),
            ],
            at(2026, 11, 29, 19),
        )
        .unwrap();
        let first = f
            .decide(&store, &["a"], ReviewDecisionAction::Apply)
            .unwrap();
        let mut d = decision(&store, &first);
        assert!(d.writes.iter().all(|w| w.confirmed));
        // Stopped before the writes were confirmed: what the files hold may be the user's.
        for w in &mut d.writes {
            w.confirmed = false;
        }
        put(&store, &d).unwrap();
        f.undo(&store, &first).unwrap();
        assert_eq!(read(&f.claude()), "- Answer in French.\n");
        assert!(
            decision(&store, &first).writes[0]
                .left
                .as_deref()
                .is_some_and(|l| l.contains("never saw it written"))
        );
        // Stopped after the take-back was saved, before the files were written.
        let second = f
            .decide(&store, &["b"], ReviewDecisionAction::Apply)
            .unwrap();
        let mut d = decision(&store, &second);
        for w in &mut d.writes {
            w.taken_back_at = Some(now());
        }
        put(&store, &d).unwrap();
        f.undo(&store, &second).unwrap();
        assert_eq!(
            read(&f.claude()),
            "- Answer in French.\n- Be brief.\n",
            "never removed on a guess: the user may have put it back"
        );
        let d = decision(&store, &second);
        assert!(d.undone_at.is_some());
        assert!(d.writes.iter().all(|w| {
            !w.confirmed && w.left.as_deref().is_some_and(|l| l.contains("cut short"))
        }));
    }

    #[test]
    fn undo_takes_back_the_bytes_it_inserted_and_nothing_the_user_typed_around_them() {
        let f = folders();
        // (file before, the user's edit after Apply as (from, to), the file expected after undo)
        let cases = [
            (
                "- Mine.\n",
                ("- Keep notes.", "\n- Keep notes."),
                "- Mine.\n\n",
            ),
            ("- Mine.", ("", ""), "- Mine."),
            ("- Mine.\r\n", ("", ""), "- Mine.\r\n"),
            (
                "- Mine.\n",
                ("Keep notes.", "Keep notes.  "),
                "- Mine.\n- Keep notes.  \n",
            ),
            (
                "- Mine.\n",
                ("Keep notes.\n", "Keep notes.\r\n"),
                "- Mine.\n- Keep notes.\r\n",
            ),
        ];
        for (before, (from, to), after) in cases {
            std::fs::write(f.claude(), before).unwrap();
            std::fs::write(f.codex(), "").unwrap();
            let store = store();
            merge(
                &store,
                vec![proposed("notes", 1, line("Keep notes."), unknown())],
                at(2026, 11, 29, 19),
            )
            .unwrap();
            let id = f
                .decide(&store, &["notes"], ReviewDecisionAction::Apply)
                .unwrap();
            if !from.is_empty() {
                let edited = read(&f.claude()).replacen(from, to, 1);
                std::fs::write(f.claude(), edited).unwrap();
            }
            f.undo(&store, &id).unwrap();
            assert_eq!(read(&f.claude()), after, "{before:?} edited {to:?}");
        }
    }

    #[test]
    fn instructions_applied_together_are_each_taken_back_whole_alone_or_together() {
        let f = folders();
        for before in ["Intro.\n\n", "Intro.", "- a\n\n\n"] {
            for withdraw_first in [false, true] {
                std::fs::write(f.claude(), before).unwrap();
                std::fs::write(f.codex(), before).unwrap();
                let store = store();
                merge(
                    &store,
                    vec![
                        proposed("a", 1, line("A."), unknown()),
                        proposed("b", 1, line("B."), unknown()),
                    ],
                    at(2026, 11, 29, 19),
                )
                .unwrap();
                let id = f
                    .decide(&store, &["a", "b"], ReviewDecisionAction::Apply)
                    .unwrap();
                let mut d = decision(&store, &id);
                if withdraw_first {
                    // As a withdrawal of A does, then the group's undo.
                    take_back(
                        &store,
                        &|| Ok(f.homes.clone()),
                        &mut d,
                        &now(),
                        |w| w.subject_id == "a",
                        |_| {},
                    )
                    .unwrap();
                    assert!(!read(&f.claude()).contains("A."), "{before:?}");
                    assert!(read(&f.claude()).contains("- B."), "{before:?}");
                }
                f.undo(&store, &id).unwrap();
                // The line break that ended "Intro." went to B once A was taken back alone.
                let after = if before == "Intro." && withdraw_first {
                    "Intro.\n"
                } else {
                    before
                };
                assert_eq!(read(&f.claude()), after, "{before:?} {withdraw_first}");
                assert_eq!(read(&f.codex()), after, "{before:?} {withdraw_first}");
            }
        }
    }
}
