//! The open pull requests of the workspaces, asked of GitHub together: one query, whatever the number
//! of repos. Listing each repo's every few seconds used up the quota of the user's account within
//! the hour, and their terminal and their agents have no other. What comes back only tells that a
//! pull request appeared, changed or left: its workspace is then read in full (`super::status`).

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::Path;
use std::time::Duration;

use chauffeur_protocol::client::Forge;
use futures_util::StreamExt;
use futures_util::future::join_all;
use serde_json::Value;

use super::{LocalBranch, cli_answer, merge_rights, parse_branches, pushed_name_in};
use crate::Daemon;
use crate::git::Git;
use crate::shellenv::ShellEnv;
use crate::store::{Store, WorktreeRow};

/// Branches and pull requests asked for in one query at most: GitHub takes two seconds for sixty.
const PER_QUERY: usize = 100;
/// Clones read at once, each with two short git commands.
const CLONES_AT_ONCE: usize = 4;
/// How long GitHub is left alone once the quota is used up, when it does not say until when.
const REST: Duration = Duration::from_secs(300);
/// The quota is one of an hour: it is never away for longer, whatever this machine's clock says.
const LONGEST_REST: Duration = Duration::from_secs(3600);
/// What tells that a pull request changed, and what `pr_conflicts::on_list` reads. GitHub gives the
/// state of all its checks as the header folds them: `FAILURE` as soon as one failed.
const FIELDS: &str = "fragment pr on PullRequest { number url title state isDraft baseRefName headRefName headRefOid isCrossRepository mergeable reviewDecision commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } }";

/// What is asked of a clone's repo.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct Wanted {
    /// The branches whose open pull requests are wanted, as GitHub names them.
    pub heads: BTreeSet<String>,
    /// Pull requests followed by their number, for as long as they are open.
    pub numbers: BTreeSet<u64>,
}

/// What the forge says of a clone's repo.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct Listing {
    /// The open pull requests wanted, in `pr_list`'s shape.
    pub open: Vec<Value>,
    /// What was wanted and it says nothing of: there may be one, open or not.
    pub unanswered: Wanted,
}

impl Wanted {
    fn keys(&self) -> impl Iterator<Item = Key<'_>> {
        let heads = self.heads.iter().map(|head| Key::Head(head));
        heads.chain(self.numbers.iter().map(|number| Key::Number(*number)))
    }
}

/// The names GitHub may have a pull request of each worktree's branch under, by the worktree's id:
/// its own once pushed, and the other one it was pushed under (`super::pushed_name`). None for a
/// branch that was never pushed, as far as git tells.
pub(super) async fn pushed_names(
    daemon: &Daemon,
    worktrees: &[&WorktreeRow],
) -> HashMap<String, Vec<String>> {
    let git = &Git::new(daemon.shell_env.clone());
    let clones: BTreeSet<String> = worktrees.iter().map(|w| w.clone_path.clone()).collect();
    let pushes: HashMap<String, Option<Pushes>> = futures_util::stream::iter(clones)
        .map(|clone| async move {
            let pushes = Pushes::read(git, Path::new(&clone)).await;
            (clone, pushes)
        })
        .buffer_unordered(CLONES_AT_ONCE)
        .collect()
        .await;
    let names = |worktree: &WorktreeRow| match &pushes[&worktree.clone_path] {
        Some(pushes) => pushes.names(&daemon.store, worktree),
        // Nothing says that it was not.
        None => vec![worktree.branch.clone()],
    };
    let names = worktrees.iter().map(|w| (w.id.clone(), names(w)));
    names.collect()
}

/// What git alone says of what was pushed from a clone.
struct Pushes {
    branches: Vec<LocalBranch>,
    /// The refs it keeps of its remotes' branches.
    refs: HashSet<String>,
    /// Where it keeps each remote's (`refs/remotes/origin/*`); see [`kept`].
    kept: Option<Vec<String>>,
    /// Origin's default branch.
    default: Option<String>,
}

impl Pushes {
    /// None when git cannot read the clone.
    async fn read(git: &Git, clone: &Path) -> Option<Pushes> {
        const FORMAT: &str = "--format=%(refname)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(symref:lstrip=3)";
        let args = ["for-each-ref", FORMAT, "refs/heads/", "refs/remotes/"];
        let listing = git.run(clone, &args).await.ok()?;
        let refs = || listing.lines().filter_map(|line| line.split_once('\0'));
        let default = refs().find(|(name, _)| *name == "refs/remotes/origin/HEAD");
        Some(Pushes {
            branches: parse_branches(&listing),
            refs: refs().map(|(name, _)| name.to_string()).collect(),
            kept: kept(&remotes(git, clone).await),
            default: default
                .and_then(|(_, fields)| fields.rsplit('\0').next())
                .map(String::from),
        })
    }

    fn names(&self, store: &Store, worktree: &WorktreeRow) -> Vec<String> {
        let branch = &worktree.branch;
        let pushed = |name: &String| match &self.kept {
            None => true,
            Some(kept) => (kept.iter()).any(|at| self.refs.contains(&at.replacen('*', name, 1))),
        };
        // Few branches track one of another name: the store is asked about those only.
        let elsewhere = |b: &LocalBranch| {
            b.name == *branch && b.upstream.as_ref().is_some_and(|(_, name)| name != branch)
        };
        let other = (self.branches.iter().any(elsewhere))
            .then(|| pushed_name_in(store, &self.branches, self.default.as_deref(), worktree))
            .flatten();
        let names = [Some(branch.clone()), other].into_iter().flatten();
        names.filter(pushed).collect()
    }
}

/// The URLs, the branches fetched and the choice of `gh` for each remote of a clone, as
/// `git config --get-regexp` lists them; nothing when it has no remote.
async fn remotes(git: &Git, clone: &Path) -> String {
    let settings = r"^remote\..*\.(url|fetch|gh-resolved)$";
    git.run(clone, &["config", "--get-regexp", settings])
        .await
        .unwrap_or_default()
}

/// The values of a setting (`.url`) in what [`remotes`] lists, each with its remote.
fn of_remotes<'a>(
    listing: &'a str,
    setting: &'a str,
) -> impl Iterator<Item = (&'a str, &'a str)> + 'a {
    listing.lines().filter_map(move |line| {
        let (key, value) = line.split_once(' ')?;
        Some((key.strip_suffix(setting)?, value))
    })
}

/// Where a clone keeps the branches of each of its remotes, `*` standing for the branch. None when
/// it does not keep all those of one: a shallow clone fetches one branch, and keeps no trace of the
/// others it pushes.
fn kept(remotes: &str) -> Option<Vec<String>> {
    of_remotes(remotes, ".url")
        .map(|(remote, _)| {
            let mut fetched = of_remotes(remotes, ".fetch").filter(|(name, _)| *name == remote);
            fetched.find_map(|(_, refs)| {
                let (_, at) = refs.split_once("refs/heads/*:")?;
                at.starts_with("refs/remotes/").then(|| at.to_string())
            })
        })
        .collect()
}

/// A repo on GitHub.
#[derive(Debug, PartialEq)]
pub(super) struct Repo {
    pub(super) host: String,
    pub(super) owner: String,
    pub(super) name: String,
}

/// The repo `gh` takes a clone's pull requests from; none for a clone that is not on GitHub. git
/// says which when it leaves no doubt ([`named_by_git`]); else `gh` does, at most once an hour: an
/// SSH alias, several remotes, a GitHub Enterprise.
pub(super) async fn repo_of(env: &ShellEnv, clone: &Path) -> Result<Option<Repo>, Refusal> {
    let git = Git::new(env.clone());
    if let Some(repo) = named_by_git(&remotes(&git, clone).await) {
        return Ok(Some(repo));
    }
    let told = merge_rights(Forge::Github, env, clone).await;
    let told = told.map_err(|why| Refusal::new(why, ""))?;
    Ok(told.url.as_deref().and_then(at_url))
}

/// The repo of a clone's only remote, or of the one `gh` marked, on github.com.
fn named_by_git(remotes: &str) -> Option<Repo> {
    let mut urls = of_remotes(remotes, ".url");
    let url = match of_remotes(remotes, ".gh-resolved").next() {
        Some((marked, "base")) => urls.find(|(remote, _)| *remote == marked)?.1,
        // Another repo than that remote's.
        Some(_) => return None,
        None => {
            let (only, url) = urls.next()?;
            if urls.any(|(remote, _)| remote != only) {
                return None;
            }
            url
        }
    };
    let (owner, name) = crate::github::github_repo(url)?;
    let host = "github.com".to_string();
    Some(Repo { host, owner, name })
}

/// The repo at an address as `gh repo view` gives it, `https://<host>/<owner>/<name>`.
fn at_url(url: &str) -> Option<Repo> {
    let mut parts = url.strip_prefix("https://")?.splitn(3, '/');
    let mut part = || parts.next().map(String::from);
    Some(Repo {
        host: part()?,
        owner: part()?,
        name: part()?,
    })
}

/// One thing asked of a repo, for a clone of it.
struct Ask<'a> {
    clone: &'a str,
    repo: &'a Repo,
    key: Key<'a>,
}

enum Key<'a> {
    Head(&'a str),
    Number(u64),
}

/// The open pull requests `wanted` of each clone's repo; none for a clone GitHub says nothing of. A
/// used up quota is not asked for more until it is back (`Reads::rest`).
pub(super) async fn read(
    daemon: &Daemon,
    wanted: &BTreeMap<String, Wanted>,
) -> HashMap<String, Option<Listing>> {
    if daemon.pr_reads.rests() {
        return wanted.keys().map(|clone| (clone.clone(), None)).collect();
    }
    let env = &daemon.shell_env;
    let repos = wanted
        .iter()
        .filter(|(_, wanted)| wanted.keys().next().is_some())
        .map(
            |(clone, wanted)| async move { (clone, wanted, repo_of(env, Path::new(clone)).await) },
        );
    let repos = join_all(repos).await;

    let mut listings: HashMap<String, Option<Listing>> = HashMap::new();
    let (mut answered, mut refused) = (false, false);
    let mut refuse = |refusal: &Refusal| {
        refused = true;
        refusal.heed(daemon);
    };
    // By host: a GitHub Enterprise answers for its own repos.
    let mut asks: BTreeMap<&str, Vec<Ask>> = BTreeMap::new();
    for (clone, wanted, repo) in &repos {
        match repo {
            Ok(Some(repo)) => {
                let its = wanted.keys().map(|key| Ask { clone, repo, key });
                asks.entry(&repo.host).or_default().extend(its);
            }
            Ok(None) => {
                listings.insert(clone.to_string(), Some(Listing::default()));
            }
            Err(refusal) => {
                refuse(refusal);
                listings.insert(clone.to_string(), None);
            }
        }
    }
    let queries = asks.iter().flat_map(|(host, asks)| {
        let queries = asks.chunks(PER_QUERY);
        queries.map(move |asks| async move { (asks, ask(env, host, asks).await) })
    });
    for (asks, answer) in join_all(queries).await {
        match &answer {
            Ok(_) => answered = true,
            Err(refusal) => refuse(refusal),
        }
        let data = answer.unwrap_or_default();
        for (i, Ask { clone, key, .. }) in asks.iter().enumerate() {
            let listing = listings.entry(clone.to_string()).or_default();
            let Listing { open, unanswered } = listing.get_or_insert_default();
            match (open_among(&data[format!("q{i}")]), key) {
                // One asked for by its branch and by its number is there twice.
                (Some(found), _) => open.extend(found),
                (None, Key::Head(head)) => {
                    unanswered.heads.insert(head.to_string());
                }
                (None, Key::Number(number)) => {
                    unanswered.numbers.insert(*number);
                }
            }
        }
    }
    // A clone nothing is asked for has none open; unless GitHub does not answer at all.
    let silent = refused && !answered;
    for (clone, wanted) in wanted {
        let listing = listings.entry(clone.clone());
        let listing = listing.or_insert_with(|| (!silent).then(Listing::default));
        let nothing_said =
            |its: &Listing| its.unanswered == *wanted && *wanted != Wanted::default();
        if listing.as_ref().is_some_and(nothing_said) {
            *listing = None;
        }
    }
    listings
}

/// Leaves GitHub alone for a while when `error`, why a pull request could not be read, says that
/// the quota is used up.
pub(super) fn heed(daemon: &Daemon, error: &str) {
    Refusal::new(error.to_string(), "").heed(daemon);
}

/// Why GitHub did not answer, and for how long to leave it alone when its quota is used up.
pub(super) struct Refusal {
    why: String,
    rest: Option<Duration>,
}

impl Refusal {
    /// `headers` are GitHub's, as far as `gh` gave them.
    fn new(why: String, headers: &str) -> Refusal {
        // "API rate limit already exceeded", "You have exceeded a secondary rate limit".
        let used_up = why.to_lowercase().contains("rate limit");
        let rest = used_up.then(|| rest(headers, chrono::Utc::now().timestamp()));
        Refusal { why, rest }
    }

    pub(super) fn heed(&self, daemon: &Daemon) {
        let Refusal { why, rest } = self;
        match rest {
            Some(wait) => {
                if daemon.pr_reads.rest(*wait, why.clone()) {
                    tracing::warn!(error = %why, seconds = wait.as_secs(), "the github quota is used up: the open pull requests are not asked for meanwhile");
                }
            }
            None => {
                tracing::debug!(error = %why, "could not ask github for the open pull requests")
            }
        }
    }
}

/// What GitHub says of `asks`, each under its place among them (`q0`, `q1`…): null for one it says
/// nothing of.
async fn ask(env: &ShellEnv, host: &str, asks: &[Ask<'_>]) -> Result<Value, Refusal> {
    graphql(env, host, &fields(asks)).await
}

/// The data of GitHub's answer to a query, `fields` being those of `gh api graphql`: null for a repo
/// it says nothing of.
pub(super) async fn graphql(
    env: &ShellEnv,
    host: &str,
    fields: &[String],
) -> Result<Value, Refusal> {
    let mut gh = tokio::process::Command::new("gh");
    gh.args(["api", "graphql", "--include", "--hostname", host])
        .args(fields.iter().flat_map(|field| ["-f", field]));
    let output = crate::github::cli_output(gh.env_clear().envs(env.vars())).await;
    let printed = match &output {
        Ok(output) => String::from_utf8_lossy(&output.stdout).into_owned(),
        Err(_) => String::new(),
    };
    // GitHub's headers, then its answer.
    let (headers, answer) = printed.split_once("\r\n\r\n").unwrap_or(("", &printed));
    // `gh` fails as soon as one repo cannot be read, what GitHub says of the others printed whole.
    let answer: Value = serde_json::from_str(answer).unwrap_or_default();
    if answer["data"].is_object() {
        return Ok(answer["data"].clone());
    }
    let why = match cli_answer(Forge::Github, output) {
        Err(why) => why.trim_start_matches("gh: ").to_string(),
        Ok(_) => "GitHub CLI answered something else than what it was asked".into(),
    };
    Err(Refusal::new(why, headers))
}

/// The fields of `gh api graphql` for `asks`. The names are variables: a branch's may hold quotes.
fn fields(asks: &[Ask]) -> Vec<String> {
    let (mut declared, mut asked, mut values) = (String::new(), String::new(), Vec::new());
    let mut variable = |name: String, value: &str| {
        declared.push_str(&format!("${name}: String! "));
        values.push(format!("{name}={value}"));
    };
    for (i, Ask { repo, key, .. }) in asks.iter().enumerate() {
        variable(format!("o{i}"), &repo.owner);
        variable(format!("n{i}"), &repo.name);
        let wanted = match key {
            // The newest: others from forks may have a branch of that name.
            Key::Head(head) => {
                variable(format!("h{i}"), head);
                format!(
                    "pullRequests(headRefName: $h{i}, states: OPEN, first: 2, orderBy: {{field: CREATED_AT, direction: DESC}}) {{ nodes {{ ...pr }} }}"
                )
            }
            Key::Number(number) => format!("pullRequest(number: {number}) {{ ...pr }}"),
        };
        asked.push_str(&format!(
            "q{i}: repository(owner: $o{i}, name: $n{i}) {{ {wanted} }}\n"
        ));
    }
    let query = format!("query=query({declared}) {{\n{asked}}}\n{FIELDS}");
    std::iter::once(query).chain(values).collect()
}

/// The open ones among the pull requests GitHub gives for one [`Ask`]; none when it says nothing of
/// it, or not of all.
fn open_among(repo: &Value) -> Option<Vec<Value>> {
    let found = match repo["pullRequests"]["nodes"].as_array() {
        Some(found) => &found[..],
        None => std::slice::from_ref(&repo["pullRequest"]),
    };
    let told = found.iter().all(Value::is_object);
    let open = || found.iter().filter(|pr| pr["state"] == "OPEN").cloned();
    told.then(|| open().collect())
}

/// How long GitHub asks to be left alone, from its headers, `now` in Unix seconds.
fn rest(headers: &str, now: i64) -> Duration {
    let header = |name: &str| {
        let mut headers = headers.lines().filter_map(|line| line.split_once(':'));
        let (_, value) = headers.find(|(key, _)| key.eq_ignore_ascii_case(name))?;
        value.trim().parse::<i64>().ok()
    };
    // The end of the hour's quota is on every answer: it matters once nothing is left of it.
    let renewed = || {
        header("x-ratelimit-reset")
            .filter(|_| header("x-ratelimit-remaining") == Some(0))
            .map(|at| at - now)
    };
    header("retry-after")
        .or_else(renewed)
        .and_then(|seconds| u64::try_from(seconds).ok())
        .filter(|seconds| *seconds > 0)
        .map_or(REST, Duration::from_secs)
        .min(LONGEST_REST)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const EVERY_BRANCH: &str = "+refs/heads/*:refs/remotes/origin/*";

    /// What `git config` lists of remotes, given as `<remote> <url> <what it fetches>`.
    fn listing(remotes: &[(&str, &str, &str)]) -> String {
        let lines = remotes.iter().map(|(remote, url, fetch)| {
            format!("remote.{remote}.url {url}\nremote.{remote}.fetch {fetch}\n")
        });
        lines.collect()
    }

    #[test]
    fn a_clone_that_does_not_fetch_every_branch_keeps_no_trace_of_its_pushes() {
        let kept = |remotes: &[(&str, &str, &str)]| kept(&listing(remotes));
        let origin = ("origin", "u", EVERY_BRANCH);
        let at = |remote: &str| format!("refs/remotes/{remote}/*");
        assert_eq!(kept(&[origin]), Some(vec![at("origin")]));
        let team = ("team/fork", "u", "+refs/heads/*:refs/remotes/team/fork/*");
        assert_eq!(
            kept(&[origin, team]),
            Some(vec![at("origin"), at("team/fork")])
        );
        // `git clone --depth 1`.
        let shallow = ("fork", "u", "+refs/heads/main:refs/remotes/fork/main");
        assert_eq!(kept(&[origin, shallow]), None);
        assert_eq!(kept(&[]), Some(Vec::new()), "nowhere to push to");
    }

    #[tokio::test]
    async fn the_names_a_branch_was_pushed_under_are_those_its_remote_still_has() {
        let dir = tempfile::tempdir().unwrap();
        let git = Git::new(ShellEnv::new());
        let run = async |args: &[&str]| git.run(dir.path(), args).await.unwrap();
        run(&["init", "-q", "-b", "main"]).await;
        let user = ["-c", "user.name=t", "-c", "user.email=t@t"];
        run(&[&user[..], &["commit", "-q", "--allow-empty", "-m", "one"]].concat()).await;
        run(&["remote", "add", "origin", "u"]).await;
        for branch in ["jc/own", "jc/ws--menu", "jc/ws--gone", "jc/local"] {
            run(&["branch", branch]).await;
        }
        for (branch, name) in [
            ("jc/own", "jc/own"),
            ("jc/ws--menu", "jc/menu"),
            ("jc/ws--gone", "jc/gone"),
        ] {
            let remote = format!("refs/remotes/origin/{name}");
            run(&["update-ref", &remote, "HEAD"]).await;
            let upstream = format!("--set-upstream-to=origin/{name}");
            run(&["branch", "-q", &upstream, branch]).await;
        }
        // Merged, deleted there, then `git fetch --prune`.
        run(&["update-ref", "-d", "refs/remotes/origin/jc/gone"]).await;

        let store = Store::open_in_memory().unwrap();
        let names = async |branch: &str| {
            let worktree = WorktreeRow {
                branch: branch.into(),
                ..crate::prs::tests::worktree("web", branch)
            };
            let pushes = Pushes::read(&git, dir.path()).await.unwrap();
            pushes.names(&store, &worktree)
        };
        assert_eq!(names("jc/own").await, ["jc/own"]);
        assert_eq!(names("jc/ws--menu").await, ["jc/menu"]);
        assert!(names("jc/ws--gone").await.is_empty());
        assert!(names("jc/local").await.is_empty());
        // In a shallow clone each may have been pushed.
        let main_only = "+refs/heads/main:refs/remotes/origin/main";
        run(&["config", "remote.origin.fetch", main_only]).await;
        assert_eq!(names("jc/local").await, ["jc/local"]);
        assert_eq!(names("jc/ws--menu").await, ["jc/ws--menu"]);
    }

    #[test]
    fn git_names_the_repo_of_a_clone_only_when_there_is_no_doubt() {
        let named = |remotes: &[(&str, &str, &str)], marked: &str| {
            let repo = named_by_git(&format!("{}{marked}", listing(remotes)))?;
            Some(format!("{}/{}/{}", repo.host, repo.owner, repo.name))
        };
        let origin = ("origin", "git@github.com:stan/web.git", EVERY_BRANCH);
        let parent = ("upstream", "https://github.com/acme/web", EVERY_BRANCH);
        let stan = Some("github.com/stan/web".to_string());
        assert_eq!(named(&[origin], ""), stan);
        // A fork's clone reads its parent's pull requests, once `gh` marked it.
        let marked = "remote.upstream.gh-resolved base\n";
        let acme = Some("github.com/acme/web".to_string());
        assert_eq!(named(&[origin, parent], marked), acme);
        assert_eq!(named(&[origin, parent], ""), None);
        assert_eq!(
            named(&[origin], "remote.origin.gh-resolved acme/web\n"),
            None
        );
        // An SSH alias, a GitHub Enterprise, another forge, no remote.
        for url in [
            "git@work:acme/web",
            "https://github.example.com/acme/web",
            "/srv/web.git",
        ] {
            assert_eq!(named(&[("origin", url, EVERY_BRANCH)], ""), None, "{url}");
        }
        assert_eq!(named(&[], ""), None);
    }

    #[test]
    fn github_is_left_alone_for_as_long_as_it_says_or_five_minutes() {
        let now = 1_798_700_000;
        let waited = |headers: &str| rest(&headers.replace('\n', "\r\n"), now).as_secs();
        let used_up = |at: i64| format!("X-Ratelimit-Remaining: 0\nX-Ratelimit-Reset: {at}");
        assert_eq!(waited(&used_up(now + 1200)), 1200);
        assert_eq!(waited("Retry-After: 60\nX-Ratelimit-Remaining: 4000"), 60);
        // Said of another quota than the one used up, or not at all.
        let hourly = format!(
            "X-Ratelimit-Remaining: 4000\nX-Ratelimit-Reset: {}",
            now + 1200
        );
        assert_eq!((waited(&hourly), waited("")), (300, 300));
        // A clock that is wrong here.
        assert_eq!(waited(&used_up(now - 5)), 300);
        assert_eq!(waited(&used_up(now + 90_000)), 3600);
    }

    #[test]
    fn a_pull_request_github_could_not_give_whole_tells_nothing_of_the_others() {
        let open = |repo: Value| open_among(&repo).map(|open| open.len());
        let (ours, merged) = (json!({ "state": "OPEN" }), json!({ "state": "MERGED" }));
        let listed = |nodes: Value| json!({ "pullRequests": { "nodes": nodes } });
        assert_eq!(open(listed(json!([ours]))), Some(1));
        assert_eq!(open(listed(json!([]))), Some(0));
        assert_eq!(open(listed(json!([ours, null]))), None);
        assert_eq!(open(json!({ "pullRequest": ours })), Some(1));
        assert_eq!(open(json!({ "pullRequest": merged })), Some(0));
        for nothing in [
            json!({ "pullRequest": null }),
            json!({ "pullRequests": null }),
            Value::Null,
        ] {
            assert_eq!(open(nothing), None);
        }
    }
}
