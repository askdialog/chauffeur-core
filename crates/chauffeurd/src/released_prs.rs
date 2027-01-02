//! Tells a workspace's agent, and its parent workspace's, that a release which holds one of the
//! workspace's pull requests is out, so that neither waits for the user to announce it. It is told
//! once what the release started has ended, a deployment usually: before, the agent would look at a
//! production that does not have its work yet.
//!
//! Each workspace to tell keeps the pull requests it waits for, its own and its children's, from the
//! merge that Chauffeur saw (`merged_prs`), whoever made it, until a release that holds them ends
//! well. It is told before it is forgotten: a daemon stopped in between tells it twice rather than
//! never. An agent is not told of the release it published (`publishes`).
//!
//! The releases are looked at while the app shows, as merges are, so one published while it was
//! closed is told once it opens again; the end of what one started is waited for, hidden or not.
//! GitHub only.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use chauffeur_protocol::client::{Forge, PrInfo};
use chauffeur_protocol::events::{
    ChatEvent, Event, MergedPr, NoticeLevel, PublishedRelease, ReleaseOutcome, ReleasedPrs,
};
use chauffeur_protocol::model::WorkspaceState;
use chrono::{DateTime, TimeDelta, Utc};
use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::chats::Sender;
use crate::merged_prs::{AT_ONCE, LONGEST, did, recipient, tell_chat, waits};
use crate::prs::releases::{self, Asked, Release, Run, Said};
use crate::store::WorkspaceRow;
use crate::{Daemon, Result};

/// Per workspace to tell, the merged pull requests that wait for a release, by `repo#number`.
const KEY: &str = "released_prs.waiting.";

/// Between two looks at the releases while the app shows, and while what one started goes on.
const PACE: Duration = Duration::from_secs(120);
const FOLLOW_PACE: Duration = Duration::from_secs(60);
/// What a release starts is there by then.
const STARTS: TimeDelta = TimeDelta::minutes(2);
/// How long after its publication the end of a release is waited for with the app hidden, and what
/// GitHub does not say with the app shown.
const FOLLOWED: TimeDelta = TimeDelta::hours(3);
/// A pull request that no release held by then is no longer followed.
const KEPT: TimeDelta = TimeDelta::days(30);
/// The pull requests, and the runs, a message names at most.
const NAMED: usize = 10;

type Waiting = BTreeMap<String, Merged>;

/// What is kept of a pull request that waits.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
struct Merged {
    /// The workspace whose pull request it is: the one told, or a child of it.
    workspace: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    url: Option<String>,
    /// When it was seen merged.
    since: DateTime<Utc>,
    /// The last release it was looked for in that does not hold it, by tag.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    not_in: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    held_by: Option<Holder>,
}

/// The release that holds a pull request, until it ends well.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
struct Holder {
    tag: String,
    published_at: DateTime<Utc>,
    /// It did not end well, which was told.
    failed: bool,
}

impl Merged {
    /// The release it is to be looked for in, if any: the latest, unless it was already, or another
    /// that holds it goes on.
    fn sought<'a>(&self, said: &'a Said) -> Option<&'a Release> {
        let latest = said.latest.as_ref()?;
        let held = self.held_by.as_ref().is_some_and(|by| {
            // One that GitHub does not show was withdrawn, or left out of its answer this time.
            let goes_on = said.releases.contains_key(&by.tag) || is_recent(by.published_at);
            by.tag == *latest || !by.failed && goes_on
        });
        let looked = held || self.not_in.as_ref() == Some(latest);
        said.releases.get(latest).filter(|_| !looked)
    }
}

/// When the releases were last looked at; held while they are.
#[derive(Default)]
pub struct Looks(tokio::sync::Mutex<Option<Instant>>);

/// Follows pull requests of a workspace just merged, for it and for its parent, until their release.
pub fn follow<'a>(
    d: &Daemon,
    workspace: &str,
    prs: impl Iterator<Item = &'a PrInfo>,
) -> Result<()> {
    if d.settings.get().forge != Forge::Github {
        return Ok(());
    }
    let merged = prs.filter_map(|pr| {
        let merged = Merged {
            workspace: workspace.to_string(),
            url: pr.url.clone(),
            since: Utc::now(),
            not_in: None,
            held_by: None,
        };
        Some((format!("{}#{}", pr.repo, pr.number?), merged))
    });
    let merged: Waiting = merged.collect();
    if merged.is_empty() {
        return Ok(());
    }
    let parent = d.workspaces.row(workspace)?.parent_id;
    for to in [Some(workspace.to_string()), parent].into_iter().flatten() {
        change(d, &to, |waiting| waiting.extend(merged.clone()))?;
    }
    Ok(())
}

/// Changes what a workspace waits for, one change at a time.
fn change(d: &Daemon, workspace: &str, change: impl FnOnce(&mut Waiting)) -> Result<()> {
    static CHANGES: Mutex<()> = Mutex::new(());
    let _one = CHANGES.lock().unwrap();
    let key = format!("{KEY}{workspace}");
    let kept = d.store.kv_get(&key)?;
    let kept: Waiting = kept
        .and_then(|kept| serde_json::from_str(&kept).ok())
        .unwrap_or_default();
    let mut waiting = kept.clone();
    change(&mut waiting);
    if waiting == kept {
        return Ok(());
    }
    if waiting.is_empty() {
        return d.store.kv_delete(&key);
    }
    let value = serde_json::to_string(&waiting).expect("what is kept serializes");
    d.store.kv_set(&key, &value)
}

/// A pull request that a workspace waits for.
struct Followed {
    /// Its key in what is kept.
    id: String,
    clone: String,
    repo: String,
    number: u64,
    merged: Merged,
}

/// The workspaces to tell, with what each waits for. One that was archived waits for nothing more,
/// nor for a pull request merged too long ago.
fn followed(d: &Daemon) -> Result<Vec<(WorkspaceRow, Vec<Followed>)>> {
    let kept: Vec<(String, String)> = d.store.with(|c| {
        c.prepare("SELECT key, value FROM kv WHERE key GLOB ?1")?
            .query_map([format!("{KEY}*")], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect()
    })?;
    let mut followed = Vec::new();
    for (key, waiting) in kept {
        let id = &key[KEY.len()..];
        let workspace = d.store.find_workspace(id)?;
        let Some(workspace) = workspace.filter(|row| row.state == WorkspaceState::Ready) else {
            d.store.kv_delete(&key)?;
            continue;
        };
        if crate::cloud_transfer_driver::moved_to(d, id).is_some() {
            continue;
        }
        let waiting: Waiting = serde_json::from_str(&waiting).unwrap_or_default();
        let mut prs = Vec::new();
        for (id, merged) in waiting {
            // Its clone is known from its workspace's worktrees, removed ones included.
            let named = id.rsplit_once('#');
            let named = named.and_then(|(repo, number)| Some((repo, number.parse().ok()?)));
            let trees = d.store.worktrees_of(&merged.workspace)?;
            let tree = named.and_then(|(repo, _)| trees.into_iter().find(|w| w.repo == repo));
            match (named, tree) {
                (Some((_, number)), Some(tree)) if Utc::now() - merged.since < KEPT => {
                    prs.push(Followed {
                        clone: tree.clone_path,
                        repo: tree.repo,
                        number,
                        merged,
                        id,
                    })
                }
                _ => change(d, &workspace.id, |waiting| drop(waiting.remove(&id)))?,
            }
        }
        followed.push((workspace, prs));
    }
    Ok(followed)
}

/// Looks at the releases in the background, unless it was done lately or is under way: for what the
/// app asks while it shows, and when the daemon starts. Goes on until what a release started has
/// ended.
pub fn look_soon(d: &Arc<Daemon>) {
    let d = d.clone();
    tokio::spawn(async move {
        let Ok(mut last) = d.releases.0.try_lock() else {
            return;
        };
        if last.is_some_and(|last| last.elapsed() < PACE) {
            return;
        }
        loop {
            let goes_on = look(&d).await.unwrap_or_else(|error| {
                tracing::warn!(%error, "could not look for the releases of merged pull requests");
                false
            });
            *last = Some(Instant::now());
            if !goes_on {
                return;
            }
            tokio::time::sleep(FOLLOW_PACE).await;
        }
    });
}

/// Looks at the releases of the repos whose merged pull requests wait for one, and tells of those
/// that ended. Whether one that holds some goes on, to be looked at again soon.
pub async fn look(d: &Arc<Daemon>) -> Result<bool> {
    let followed = followed(d)?;
    let mut asked: BTreeMap<String, Asked> = BTreeMap::new();
    for pr in followed.iter().flat_map(|(_, prs)| prs) {
        let asked = asked.entry(pr.clone.clone()).or_default();
        asked.prs.insert(pr.number);
        asked
            .tags
            .extend(pr.merged.held_by.as_ref().map(|by| by.tag.clone()));
    }
    let said = releases::read(d, &asked).await;
    let mut sought: HashMap<String, (String, HashMap<u64, String>)> = HashMap::new();
    for pr in followed.iter().flat_map(|(_, prs)| prs) {
        if let Some(said) = said.get(&pr.clone)
            && let Some(latest) = pr.merged.sought(said)
            && let Some(commit) = said.merged_as.get(&pr.number)
        {
            let its = sought.entry(pr.clone.clone());
            let (_, commits) = its.or_insert_with(|| (latest.tag.clone(), HashMap::new()));
            commits.insert(pr.number, commit.clone());
        }
    }
    let held = releases::held(d, &sought).await;
    let holds = |pr: &Followed| held.get(&pr.clone)?.get(&pr.number).copied();
    let mut goes_on = false;
    for (workspace, prs) in followed {
        goes_on |= take_in(d, &workspace, prs, &said, holds).await?;
    }
    Ok(goes_on)
}

/// Takes in what GitHub says of what a workspace waits for, `holds` being whether the release a pull
/// request was looked for in holds it, and tells its chat of the releases that ended. Whether one
/// goes on.
async fn take_in(
    d: &Arc<Daemon>,
    to: &WorkspaceRow,
    mut prs: Vec<Followed>,
    said: &HashMap<String, Said>,
    holds: impl Fn(&Followed) -> Option<bool>,
) -> Result<bool> {
    // The releases that may hold more of them than is known.
    let mut unsure = HashSet::new();
    for pr in &mut prs {
        let sought = said.get(&pr.clone);
        let Some(latest) = sought.and_then(|said| pr.merged.sought(said)) else {
            continue;
        };
        match holds(pr) {
            Some(true) => {
                pr.merged.held_by = Some(Holder {
                    tag: latest.tag.clone(),
                    published_at: latest.published_at,
                    failed: false,
                })
            }
            Some(false) => pr.merged.not_in = Some(latest.tag.clone()),
            None => drop(unsure.insert((pr.clone.clone(), latest.tag.clone()))),
        }
    }
    change(d, &to.id, |waiting| {
        for pr in &prs {
            if let Some(merged) = waiting.get_mut(&pr.id) {
                *merged = pr.merged.clone();
            }
        }
    })?;
    let mut by_release: BTreeMap<(String, String), Vec<(Followed, Holder)>> = BTreeMap::new();
    for pr in prs {
        if let Some(by) = pr.merged.held_by.clone() {
            let its = by_release.entry((pr.clone.clone(), by.tag.clone()));
            its.or_default().push((pr, by));
        }
    }
    let mut goes_on = false;
    for (release, mut prs) in by_release {
        let (clone, tag) = &release;
        let Some(read) = said.get(clone).and_then(|said| said.releases.get(tag)) else {
            // GitHub did not say: it goes on, as far as is known.
            goes_on |= prs.iter().any(|(_, by)| is_recent(by.published_at));
            continue;
        };
        let recent = is_recent(read.published_at);
        let sure = !recent || !unsure.contains(&release);
        let Some(outcome) = outcome(read, Utc::now()) else {
            // During the startup grace period even an empty list has no outcome yet.
            let running = read
                .runs
                .as_ref()
                .is_some_and(|runs| runs.iter().any(|run| run.conclusion.is_none()));
            if running
                && !prs.iter().any(|(_, by)| by.failed)
                && let Err(error) = note_publication(d, to, read, &prs)
            {
                tracing::warn!(%error, workspace = to.id, "could not record a release in progress");
            }
            goes_on |= recent;
            continue;
        };
        if !sure {
            goes_on |= recent;
            continue;
        };
        if outcome != ReleaseOutcome::Passed {
            prs.retain(|(_, by)| !by.failed);
        }
        if prs.is_empty() {
            continue;
        }
        let prs: Vec<Followed> = prs.into_iter().map(|(pr, _)| pr).collect();
        if !tell(d, to, read, outcome, &prs).await {
            goes_on |= recent;
            continue;
        }
        change(d, &to.id, |waiting| {
            for pr in &prs {
                let by = waiting.get_mut(&pr.id).and_then(|m| m.held_by.as_mut());
                match by {
                    // Started again, it may end well, or the next release may: it waits on.
                    Some(by) if outcome == ReleaseOutcome::Failed => by.failed = true,
                    _ => drop(waiting.remove(&pr.id)),
                }
            }
        })?;
    }
    Ok(goes_on)
}

/// Whether the end of a release published then is still waited for, whatever GitHub leaves unsaid.
fn is_recent(published: DateTime<Utc>) -> bool {
    Utc::now() - published < FOLLOWED
}

/// How a release ended, what it started included; none while it goes on.
fn outcome(release: &Release, now: DateTime<Utc>) -> Option<ReleaseOutcome> {
    let age = now - release.published_at;
    if age < STARTS {
        return None;
    }
    let Some(runs) = &release.runs else {
        // A token without the right to read them, say: told late rather than never.
        return (age >= FOLLOWED).then_some(ReleaseOutcome::Published);
    };
    let ends = runs.iter().map(|run| run.conclusion.as_deref());
    let ends: Vec<&str> = ends.collect::<Option<_>>()?;
    Some(match ends.iter().all(|end| went_well(end)) {
        _ if ends.is_empty() => ReleaseOutcome::Published,
        true => ReleaseOutcome::Passed,
        false => ReleaseOutcome::Failed,
    })
}

fn went_well(conclusion: &str) -> bool {
    matches!(conclusion, "SUCCESS" | "NEUTRAL")
}

/// Tells the chat of a workspace, in one message, of the pull requests that a release holds. Whether
/// it has nothing left to be told, as `tell_chat` says it.
async fn tell(
    d: &Arc<Daemon>,
    to: &WorkspaceRow,
    release: &Release,
    outcome: ReleaseOutcome,
    prs: &[Followed],
) -> bool {
    let named = |pr: &Followed| {
        let own = match &pr.merged.url {
            Some(url) => format!("#{} ({url})", pr.number),
            None => format!("#{}", pr.number),
        };
        match d.workspaces.row(&pr.merged.workspace) {
            Ok(child) if child.id != to.id => {
                let name = child.title.as_deref().unwrap_or(&child.slug);
                format!("{own} of the child workspace {name} ({})", child.id)
            }
            _ => own,
        }
    };
    let repo = &prs[0].repo;
    let text = text(repo, release, outcome, prs.iter().map(named).collect());
    let merged = prs.iter().map(|pr| MergedPr {
        workspace: pr.merged.workspace.clone(),
        repo: pr.repo.clone(),
        number: pr.number,
        url: pr.merged.url.clone(),
    });
    let notice = Box::new(ReleasedPrs {
        repo: repo.clone(),
        tag: release.tag.clone(),
        url: release.url.clone(),
        outcome,
        prs: merged.collect(),
    });
    tell_chat(d, to, &text, Sender::ReleasedPrs(notice), |chat| {
        published_by(d, release, chat)
    })
    .await
}

fn published_by(d: &Daemon, release: &Release, chat: &str) -> Result<bool> {
    did(d, chat, "release", release.published_at, |_, input| {
        publishes(release, input["command"].as_str()?)
    })
}

/// The log is also the receipt across restarts. Release checks run one at a time.
fn note_publication(
    d: &Daemon,
    to: &WorkspaceRow,
    release: &Release,
    prs: &[(Followed, Holder)],
) -> Result<()> {
    let Some(chat) = recipient(d, to, |chat| published_by(d, release, chat))? else {
        return Ok(());
    };
    let notices = d.store.events_of_type_after(&chat.id, "notice", 0)?;
    if notices.iter().any(|e| {
        matches!(&e.event, Event::Chat {
        event: ChatEvent::Notice { publication: Some(p), .. }, ..
    } if p.url == release.url)
    }) {
        return Ok(());
    }
    let publication = PublishedRelease {
        repo: prs[0].0.repo.clone(),
        tag: release.tag.clone(),
        url: release.url.clone(),
        published_at: release.published_at.to_rfc3339(),
        numbers: prs
            .iter()
            .map(|(pr, _)| format!("#{}", pr.number))
            .collect(),
    };
    let message = format!(
        "Release {} of {} is published, with {}. Its deployment is under way.",
        publication.tag,
        publication.repo,
        publication.numbers.join(", ")
    );
    d.events.chat(
        &to.id,
        &chat.id,
        ChatEvent::Notice {
            level: NoticeLevel::Info,
            message,
            publication: Some(Box::new(publication)),
            badge: None,
            remedy: None,
        },
    );
    Ok(())
}

/// How long after its start a command may publish this release, none if it does not: by `gh`, or by
/// GitHub's API. Not as a draft, which someone publishes later. What a command leaves unsaid (the
/// repo, a variable's value) is taken for this release's: it was running when it was published.
fn publishes(release: &Release, command: &str) -> Option<TimeDelta> {
    static GH: OnceLock<Regex> = OnceLock::new();
    let gh = GH.get_or_init(|| {
        let pattern = r"\bgh (release create|release edit|api)\b([^\n;|&]*)";
        Regex::new(pattern).expect("a valid pattern")
    });
    // `https://<host>/<owner>/<name>/releases/tag/<tag>`
    let repo: Vec<&str> = release.url.split('/').skip(3).take(2).collect();
    let repo = repo.join("/");
    let is_repo = |name: &str| {
        let its = name.strip_suffix(&repo);
        its.is_some_and(|host| host.is_empty() || host.ends_with('/')) || name.contains(['$', '{'])
    };
    let is_tag = |name: &str| name == release.tag || name.starts_with('$');
    // On one line, as the shell reads it.
    let command = command.replace("\\\n", " ");
    let reach = |found: regex::Captures| {
        let words = found[2].split_whitespace();
        let words: Vec<String> = words.map(|word| word.replace(['"', '\''], "")).collect();
        let has = |word: &str| words.iter().any(|given| given == word);
        let at_once = match waits(&command[..found.get(0)?.start()]) {
            true => LONGEST,
            false => AT_ONCE,
        };
        if &found[1] == "api" {
            let route = words.iter().find(|word| word.contains("/releases"))?;
            let (of, which) = route.split_once("/releases")?;
            let changes = ["PATCH", "-XPATCH", "--method=PATCH"].into_iter().any(has);
            let publishes = match which.strip_prefix('/') {
                None => {
                    which.is_empty()
                        && has(&format!("tag_name={}", release.tag))
                        && !has("draft=true")
                }
                Some(id) => {
                    (id.starts_with('$') || id.parse::<u64>().is_ok())
                        && changes
                        && has("draft=false")
                }
            };
            return (is_repo(of) && publishes).then_some(at_once);
        }
        let mut given = words.iter();
        let mut named = None;
        while let Some(word) = given.next() {
            let of = match &**word {
                "-R" | "--repo" => given.next().map(|of| &**of),
                // Their value is no tag.
                "-t" | "--title" | "-n" | "--notes" | "-F" | "--notes-file" | "--target" => {
                    given.next();
                    continue;
                }
                word => word.strip_prefix("--repo="),
            };
            if of.is_some_and(|of| !is_repo(of)) {
                return None;
            }
            if of.is_none() && !word.starts_with('-') {
                named = named.or(Some(word));
            }
        }
        if !is_tag(named?) {
            return None;
        }
        match found[1].ends_with("create") {
            // It is published once its files are there.
            true => (!["-d", "--draft", "--draft=true"].into_iter().any(has)).then_some(LONGEST),
            false => has("--draft=false").then_some(at_once),
        }
    };
    gh.captures_iter(&command).filter_map(reach).max()
}

/// What a chat is told: the pull requests the release holds, and how what it started ended.
fn text(repo: &str, release: &Release, outcome: ReleaseOutcome, prs: Vec<String>) -> String {
    let runs = release.runs.iter().flatten();
    let (ended, next) = match outcome {
        ReleaseOutcome::Published => (String::new(), GO_ON),
        ReleaseOutcome::Passed => {
            let runs = list(runs.map(run_text).collect());
            (format!(" What it started ended well: {runs}."), GO_ON)
        }
        ReleaseOutcome::Failed => {
            let failed = runs.filter(|run| !run.conclusion.as_deref().is_some_and(went_well));
            let failed = list(failed.map(run_text).collect());
            let ended = format!(" What it started did not end well: {failed}.");
            (
                ended,
                "Look whether these changes are the cause and tell the user; run nothing again and publish nothing without their word.",
            )
        }
    };
    let requests = match prs.len() {
        1 => "pull request",
        _ => "pull requests",
    };
    format!(
        "Chauffeur: release {} of {repo} ({}) was published, with {requests} {}.{ended} {next}",
        release.tag,
        release.url,
        list(prs),
    )
}

const GO_ON: &str = "Go on with what was waiting for this release, if anything.";

/// A run as a chat is told of it: its workflow's name, which people write, on one line, and how it
/// ended when it did not end well.
fn run_text(run: &Run) -> String {
    let name = run.workflow.chars().filter(|c| !c.is_control());
    let name: String = name.take(80).collect();
    let end = run.conclusion.as_deref().filter(|end| !went_well(end));
    let end = end.map(|end| format!(": {}", end.to_lowercase().replace('_', " ")));
    format!("{name}{} ({})", end.unwrap_or_default(), run.url)
}

/// The first of them, and how many others there are.
fn list(mut named: Vec<String>) -> String {
    let others = named.len().saturating_sub(NAMED);
    named.truncate(NAMED);
    let list = named.join(", ");
    match others {
        0 => list,
        others => format!("{list} and {others} more"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A release published that many minutes ago, with the ends of what it started.
    fn release(ago: i64, ends: &[Option<&str>]) -> Release {
        let run = |(i, end): (usize, &Option<&str>)| Run {
            workflow: format!("Deploy {i}"),
            url: format!("https://example.com/runs/{i}"),
            conclusion: end.map(String::from),
        };
        Release {
            tag: "1.2.0".into(),
            url: "https://github.com/acme/api/releases/tag/1.2.0".into(),
            published_at: Utc::now() - TimeDelta::minutes(ago),
            runs: Some(ends.iter().enumerate().map(run).collect()),
        }
    }

    #[test]
    fn a_release_ends_once_all_that_it_started_has() {
        let ended = |ago, ends: &[Option<&str>]| outcome(&release(ago, ends), Utc::now());
        assert_eq!(ended(10, &[Some("SUCCESS"), None]), None, "one goes on");
        assert_eq!(ended(10, &[Some("FAILURE"), None]), None, "one goes on");
        let passed = [Some("SUCCESS"), Some("NEUTRAL")];
        assert_eq!(ended(10, &passed), Some(ReleaseOutcome::Passed));
        for end in ["FAILURE", "CANCELLED", "TIMED_OUT", "STARTUP_FAILURE"] {
            let ends = [Some("SUCCESS"), Some(end)];
            assert_eq!(ended(10, &ends), Some(ReleaseOutcome::Failed), "{end}");
        }
        assert_eq!(ended(10, &[]), Some(ReleaseOutcome::Published));
        // GitHub may have more to start, or anything at all.
        assert_eq!(ended(1, &[Some("SUCCESS")]), None);
        assert_eq!(ended(1, &[]), None);
        // It does not say what was started: told late, rather than too early or never.
        let unsaid = |ago| {
            let release = Release {
                runs: None,
                ..release(ago, &[])
            };
            outcome(&release, Utc::now())
        };
        assert_eq!(unsaid(10), None);
        assert_eq!(unsaid(200), Some(ReleaseOutcome::Published));
    }

    #[test]
    fn a_release_that_holds_a_pull_request_is_followed_to_its_end_before_another() {
        let shown = |tags: &[&str]| Said {
            latest: Some("1.2.0".into()),
            releases: tags
                .iter()
                .map(|tag| (tag.to_string(), release(10, &[])))
                .collect(),
            merged_as: HashMap::new(),
        };
        let both = ["1.1.0", "1.2.0"];
        let sought = |held: Option<(&str, i64, bool)>, not_in: Option<&str>, shown: &Said| {
            let merged = Merged {
                workspace: "w".into(),
                url: None,
                since: Utc::now(),
                not_in: not_in.map(String::from),
                held_by: held.map(|(tag, hours, failed)| Holder {
                    tag: tag.into(),
                    published_at: Utc::now() - TimeDelta::hours(hours),
                    failed,
                }),
            };
            merged.sought(shown).is_some()
        };
        assert!(sought(None, None, &shown(&both)));
        assert!(sought(None, Some("1.1.0"), &shown(&both)));
        assert!(!sought(None, Some("1.2.0"), &shown(&both)), "it was");
        assert!(
            !sought(Some(("1.1.0", 9, false)), None, &shown(&both)),
            "it goes on"
        );
        assert!(
            sought(Some(("1.1.0", 1, true)), None, &shown(&both)),
            "it failed"
        );
        assert!(
            !sought(Some(("1.2.0", 1, true)), None, &shown(&both)),
            "it holds it"
        );
        // GitHub leaves it out: of this answer, or for good.
        let alone = shown(&["1.2.0"]);
        assert!(!sought(Some(("1.1.0", 1, false)), None, &alone));
        assert!(sought(Some(("1.1.0", 9, false)), None, &alone));
    }

    #[test]
    fn a_command_that_publishes_a_release_is_known_from_one_that_does_not() {
        let release = release(10, &[]);
        for (command, within) in [
            ("gh release edit 1.2.0 --draft=false", AT_ONCE),
            (
                "gh release edit \"1.2.0\" --repo acme/api --draft=false --latest",
                AT_ONCE,
            ),
            (
                "gh release edit -R github.com/acme/api --draft=false 1.2.0",
                AT_ONCE,
            ),
            (
                "TAG=$(cat tag); gh release edit \"$TAG\" -R \"$REPO\" --draft=false",
                AT_ONCE,
            ),
            (
                "until green; do sleep 9; done; gh release edit 1.2.0 --draft=false",
                LONGEST,
            ),
            ("gh release create 1.2.0 --generate-notes dist/*", LONGEST),
            (
                "gh release create --target main 1.2.0 --generate-notes",
                LONGEST,
            ),
            (
                "gh release create 1.2.0 \\\n  --title 1.2.0 \\\n  --notes-file notes.md",
                LONGEST,
            ),
            (
                "gh api -X PATCH repos/acme/api/releases/42 -F draft=false",
                AT_ONCE,
            ),
            (
                "gh api --method PATCH -F draft=false \"repos/{owner}/{repo}/releases/$ID\"",
                AT_ONCE,
            ),
            (
                "gh api repos/acme/api/releases -f tag_name=1.2.0 -f name=1.2.0",
                AT_ONCE,
            ),
        ] {
            assert_eq!(publishes(&release, command), Some(within), "{command}");
        }
        for command in [
            "gh release create 1.2.0 --draft --generate-notes",
            "gh release create 1.2.0 \\\n  --generate-notes \\\n  --draft",
            "gh release edit 1.2.0 --notes-file notes.md",
            "gh release view 1.2.0 --json isDraft",
            "gh release list --limit 3",
            "gh api repos/acme/api/releases -f tag_name=1.2.0 -F draft=true",
            "gh api repos/acme/api/releases --jq '.[0].tag_name'",
            "gh api repos/acme/api/releases/generate-notes -f tag_name=1.2.0",
            "git log 1.1.0..1.2.0 --oneline",
            // Another release, or another repo's.
            "gh release create 1.3.0 --generate-notes",
            "gh release create 1.3.0 --notes \"$NOTES for 1.2.0\"",
            "gh release create --notes \"$NOTES\" 1.3.0",
            "gh release edit 1.3.0 --draft=false",
            "gh release edit 1.2.0 -R acme/web --draft=false",
            "gh release edit 1.2.0 --repo=mega-acme/api --draft=false",
            "gh api -X PATCH repos/acme/web/releases/42 -F draft=false",
            "gh api -X GET repos/acme/api/releases/42 -F draft=false",
            // It leaves a draft, or publishes later: someone, or something, else does.
            "gh workflow run prepare_release.yml",
            "bash scripts/release.sh 1.2.0",
        ] {
            assert_eq!(publishes(&release, command), None, "{command}");
        }
    }

    #[test]
    fn a_chat_is_told_what_the_release_holds_and_how_what_it_started_ended() {
        let told = |ends: &[Option<&str>], outcome, prs: usize| {
            let prs = (1..=prs).map(|n| format!("#{n}")).collect();
            text("api", &release(10, ends), outcome, prs)
        };
        assert_eq!(
            told(&[Some("SUCCESS")], ReleaseOutcome::Passed, 1),
            "Chauffeur: release 1.2.0 of api (https://github.com/acme/api/releases/tag/1.2.0) was published, with pull request #1. \
             What it started ended well: Deploy 0 (https://example.com/runs/0). Go on with what was waiting for this release, if anything."
        );
        let failed = told(
            &[Some("SUCCESS"), Some("TIMED_OUT")],
            ReleaseOutcome::Failed,
            2,
        );
        assert!(failed.contains("with pull requests #1, #2."), "{failed}");
        let run = "did not end well: Deploy 1: timed out (https://example.com/runs/1). Look";
        assert!(failed.contains(run), "{failed}");
        let alone = told(&[], ReleaseOutcome::Published, 12);
        assert!(alone.contains("#9, #10 and 2 more. Go on"), "{alone}");
    }
}
