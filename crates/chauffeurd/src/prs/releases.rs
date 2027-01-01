//! The releases of the workspaces' repos, what their publication started and the pull requests they
//! hold, asked of GitHub together as the open pull requests are (`open`): a query for twenty repos.
//! A repo's latest release is the one GitHub shows as such, neither a draft nor a prerelease. Nor
//! that of a tool the repo also ships, as long as it is not published as the latest.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::Path;

use chrono::{DateTime, Utc};
use futures_util::future::join_all;
use serde_json::Value;

use super::is_object_id;
use super::open::{graphql, repo_of};
use crate::Daemon;

/// Repos asked about in one query at most.
const PER_QUERY: usize = 20;
/// The newest check suites of the release's commit are enough: what it started comes after what the
/// pushes of that commit did.
const RELEASE: &str = "fragment release on Release { tagName url publishedAt tagCommit { checkSuites(last: 100) { nodes { status conclusion branch { name prefix } workflowRun { event url workflow { name } } } } } }";

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Release {
    pub tag: String,
    pub url: String,
    pub published_at: DateTime<Utc>,
    /// What its publication started, but what had nothing to do. None when GitHub does not say.
    pub runs: Option<Vec<Run>>,
}

/// A run of a workflow.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Run {
    pub workflow: String,
    pub url: String,
    /// How it ended, in GitHub's word (`SUCCESS`, `FAILURE`, `CANCELLED`…); none while it goes on.
    pub conclusion: Option<String>,
}

/// What is wanted of a clone's repo, besides its latest release.
#[derive(Debug, Default)]
pub(crate) struct Asked {
    /// The pull requests whose merge commit is wanted.
    pub prs: BTreeSet<u64>,
    /// Releases, by tag.
    pub tags: BTreeSet<String>,
}

/// What GitHub says of a clone's repo.
pub(crate) struct Said {
    /// The tag of its latest release.
    pub latest: Option<String>,
    /// The latest release and those asked about that are still published, by tag.
    pub releases: HashMap<String, Release>,
    /// The commit each pull request asked about was merged as, on its base branch.
    pub merged_as: HashMap<u64, String>,
}

/// What GitHub says of each clone's repo; a clone it says nothing of is left out.
pub(crate) async fn read(
    daemon: &Daemon,
    asked: &BTreeMap<String, Asked>,
) -> HashMap<String, Said> {
    let fields = asked.iter().map(|(clone, Asked { prs, tags })| {
        let tags = tags.iter().enumerate().map(|(i, tag)| {
            let tag = literal(tag);
            format!(" t{i}: release(tagName: {tag}) {{ ...release }}")
        });
        let commits = prs
            .iter()
            .map(|n| format!(" p{n}: pullRequest(number: {n}) {{ mergeCommit {{ oid }} }}"));
        let fields: String = tags.chain(commits).collect();
        (
            clone.as_str(),
            format!("latestRelease {{ ...release }}{fields}"),
        )
    });
    let said = ask(daemon, fields.collect(), RELEASE).await.into_iter();
    said.map(|(clone, repo)| {
        let Asked { prs, tags } = &asked[&clone];
        let latest = release(&repo["latestRelease"]);
        let others = (0..tags.len()).filter_map(|i| release(&repo[format!("t{i}")]));
        let commit = |n: &u64| {
            let oid = repo[format!("p{n}")]["mergeCommit"]["oid"].as_str()?;
            is_object_id(oid).then(|| (*n, oid.to_string()))
        };
        let said = Said {
            latest: latest.as_ref().map(|latest| latest.tag.clone()),
            releases: others
                .chain(latest)
                .map(|release| (release.tag.clone(), release))
                .collect(),
            merged_as: prs.iter().filter_map(commit).collect(),
        };
        (clone, said)
    })
    .collect()
}

/// Whether the release of each clone's repo, given by its tag, holds each of these pull requests,
/// given with the commit it was merged as: one of those the tag is made of. What GitHub says nothing
/// of is left out.
pub(crate) async fn held(
    daemon: &Daemon,
    asked: &HashMap<String, (String, HashMap<u64, String>)>,
) -> HashMap<String, HashMap<u64, bool>> {
    let fields = asked.iter().map(|(clone, (tag, commits))| {
        let compared = commits
            .iter()
            .map(|(n, oid)| format!(" c{n}: compare(headRef: {}) {{ status }}", literal(oid)));
        let tag = literal(&format!("refs/tags/{tag}"));
        let compared: String = compared.collect();
        (
            clone.as_str(),
            format!("ref(qualifiedName: {tag}) {{{compared} }}"),
        )
    });
    let said = ask(daemon, fields.collect(), "").await.into_iter();
    said.map(|(clone, repo)| {
        let holds = |n: &u64| {
            let status = repo["ref"][format!("c{n}")]["status"].as_str()?;
            Some((*n, matches!(status, "BEHIND" | "IDENTICAL")))
        };
        let (_, commits) = &asked[&clone];
        let held = commits.keys().filter_map(holds).collect();
        (clone, held)
    })
    .collect()
}

/// What GitHub says of each clone's repo, asked for these fields of it, which may use `fragment`.
/// Nothing of a clone on no GitHub, of a repo it does not show, nor of any while its quota is used
/// up.
async fn ask(
    daemon: &Daemon,
    asked: Vec<(&str, String)>,
    fragment: &str,
) -> HashMap<String, Value> {
    if asked.is_empty() || daemon.pr_reads.rests() {
        return HashMap::new();
    }
    let env = &daemon.shell_env;
    let repos = asked
        .iter()
        .map(|(clone, _)| repo_of(env, Path::new(*clone)));
    let repos = join_all(repos).await;
    // By host: a GitHub Enterprise answers for its own repos.
    let mut by_host: BTreeMap<&str, Vec<(&str, String)>> = BTreeMap::new();
    for ((clone, fields), repo) in asked.iter().zip(&repos) {
        match repo {
            Ok(Some(repo)) => {
                let (owner, name) = (literal(&repo.owner), literal(&repo.name));
                let asked = format!("repository(owner: {owner}, name: {name}) {{ {fields} }}");
                by_host.entry(&repo.host).or_default().push((clone, asked));
            }
            Ok(None) => {}
            Err(refusal) => refusal.heed(daemon),
        }
    }
    let queries = by_host.iter().flat_map(|(host, repos)| {
        repos.chunks(PER_QUERY).map(move |repos| async move {
            let asked = repos.iter().enumerate();
            let asked: String = asked
                .map(|(i, (_, asked))| format!("r{i}: {asked}\n"))
                .collect();
            let query = format!("query={{\n{asked}}}\n{fragment}");
            (repos, graphql(env, host, &[query]).await)
        })
    });
    let mut said = HashMap::new();
    for (repos, answer) in join_all(queries).await {
        match answer {
            Ok(mut data) => {
                for (i, (clone, _)) in repos.iter().enumerate() {
                    let repo = data[format!("r{i}")].take();
                    if repo.is_object() {
                        said.insert(clone.to_string(), repo);
                    }
                }
            }
            Err(refusal) => refusal.heed(daemon),
        }
    }
    said
}

/// A GraphQL string, written as JSON's are.
fn literal(text: &str) -> String {
    Value::from(text).to_string()
}

/// A published release; none for a draft, or when GitHub shows none.
fn release(release: &Value) -> Option<Release> {
    let tag = release["tagName"].as_str()?;
    let published_at = release["publishedAt"].as_str()?;
    let suites = release["tagCommit"]["checkSuites"]["nodes"].as_array();
    let runs = |suites: &Vec<Value>| {
        let runs = suites.iter().filter_map(|suite| started_by(suite, tag));
        runs.collect()
    };
    Some(Release {
        tag: tag.to_string(),
        url: release["url"].as_str()?.to_string(),
        published_at: DateTime::parse_from_rfc3339(published_at).ok()?.to_utc(),
        runs: suites.map(runs),
    })
}

/// The run of a check suite that a release started: for itself, or for its tag, which its
/// publication may create. None for another, or for one that was skipped.
fn started_by(suite: &Value, tag: &str) -> Option<Run> {
    let (branch, run) = (&suite["branch"], &suite["workflowRun"]);
    let its = branch["prefix"] == "refs/tags/"
        && branch["name"] == tag
        && (run["event"] == "release" || run["event"] == "push");
    let ended = suite["status"] == "COMPLETED";
    let conclusion = suite["conclusion"].as_str().filter(|_| ended);
    (its && conclusion != Some("SKIPPED")).then(|| Run {
        workflow: run["workflow"]["name"]
            .as_str()
            .unwrap_or("a workflow")
            .to_string(),
        url: run["url"].as_str().unwrap_or_default().to_string(),
        conclusion: conclusion.map(String::from),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// A check suite of the release's commit, as GitHub gives it.
    fn suite(event: &str, at: &str, status: &str, conclusion: Value) -> Value {
        let (prefix, name) = at.rsplit_once('/').unwrap();
        json!({
            "status": status, "conclusion": conclusion,
            "branch": { "name": name, "prefix": format!("{prefix}/") },
            "workflowRun": {
                "event": event, "url": format!("https://github.com/acme/api/actions/runs/{event}"),
                "workflow": { "name": format!("on {event}") },
            },
        })
    }

    #[test]
    fn a_release_s_runs_are_those_it_started_or_its_tag_did() {
        let no_run =
            json!({ "status": "QUEUED", "conclusion": null, "branch": null, "workflowRun": null });
        let mut latest = json!({
            "tagName": "1.2.0",
            "url": "https://github.com/acme/api/releases/tag/1.2.0",
            "publishedAt": "2026-12-31T11:34:49Z",
            "tagCommit": { "checkSuites": { "nodes": [
                no_run,
                // That commit's own, when it was pushed, and what people did since.
                suite("push", "refs/heads/main", "COMPLETED", json!("SUCCESS")),
                suite("workflow_run", "refs/heads/main", "COMPLETED", json!("FAILURE")),
                suite("workflow_dispatch", "refs/tags/1.2.0", "COMPLETED", json!("FAILURE")),
                suite("push", "refs/tags/cli-1.2.0", "COMPLETED", json!("SUCCESS")),
                suite("release", "refs/tags/1.2.0", "COMPLETED", json!("SKIPPED")),
                suite("release", "refs/tags/1.2.0", "IN_PROGRESS", json!(null)),
                suite("push", "refs/tags/1.2.0", "COMPLETED", json!("SUCCESS")),
            ] } },
        });
        let read = release(&latest).unwrap();
        assert_eq!(read.tag, "1.2.0");
        assert_eq!(read.published_at.to_rfc3339(), "2026-12-31T11:34:49+00:00");
        let runs = read.runs.unwrap();
        let runs = runs
            .iter()
            .map(|run| (&*run.workflow, run.conclusion.as_deref()));
        assert_eq!(
            runs.collect::<Vec<_>>(),
            [("on release", None), ("on push", Some("SUCCESS"))]
        );

        // GitHub answers in part: it is not said that nothing was started.
        latest["tagCommit"]["checkSuites"] = json!(null);
        assert_eq!(release(&latest).unwrap().runs, None);
        latest["publishedAt"] = json!(null);
        assert_eq!(release(&latest), None, "a draft");
        assert_eq!(release(&json!(null)), None, "a repo without releases");
    }
}
