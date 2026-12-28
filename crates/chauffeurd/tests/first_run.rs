//! The first launch (docs/adr/first-launch-in-three-steps.md) in a home folder of its own: who sees
//! it, what is found there, and a first workspace from what was chosen.

use std::collections::BTreeMap;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use chauffeur_protocol::client::{
    ClientCall, CreateWorkspaceResult, ReposListResult, ReposPageResult,
};
use chauffeur_protocol::first_run::{
    CodeFolder, FirstRunFolderResult, FirstRunFound, FirstRunPhase, FirstRunState, FirstRunStep,
};
use chauffeur_protocol::model::{AccountStatus, AgentKind, WorkspaceState};
use chauffeurd::store::EventFilter;
use chauffeurd::{Daemon, Result, paths::Paths, rpc};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

struct Fixture {
    _dir: tempfile::TempDir,
    /// The user's home folder.
    home: PathBuf,
    daemon: Arc<Daemon>,
}

fn paths(home: &Path) -> Paths {
    Paths::new(
        home.join(".chauffeur"),
        home.join("chauffeur/workspaces"),
        home.join("chauffeur/repos"),
    )
}

/// A daemon whose settings end with `settings`, in a home folder with no `gh` signed in.
fn fixture(settings: &str) -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().canonicalize().unwrap();
    std::fs::create_dir_all(home.join(".chauffeur")).unwrap();
    let common = "linear_enabled = false\nbranch_prefix = \"test\"\n";
    std::fs::write(
        home.join(".chauffeur/settings.toml"),
        format!("{common}{settings}"),
    )
    .unwrap();
    let f = Fixture {
        _dir: dir,
        daemon: Daemon::open(paths(&home)).unwrap(),
        home,
    };
    f.program("gh", "exit 1");
    let bin = f.home.join("bin");
    f.daemon.shell_env.set_vars(BTreeMap::from([
        ("HOME".into(), f.home.to_string_lossy().into()),
        ("PATH".into(), format!("{}:/usr/bin:/bin", bin.display())),
        ("GIT_CONFIG_GLOBAL".into(), "/dev/null".into()),
    ]));
    f
}

impl Fixture {
    /// A program first on the user's PATH.
    fn program(&self, name: &str, script: &str) {
        let file = self.home.join("bin").join(name);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, format!("#!/bin/sh\n{script}\n")).unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    async fn ask<T: DeserializeOwned>(&self, method: &str, params: Value) -> Result<T> {
        let call: ClientCall =
            serde_json::from_value(json!({ "method": method, "params": params })).unwrap();
        let result = rpc::handle(&self.daemon, call).await?;
        Ok(serde_json::from_value(result).unwrap())
    }

    async fn call<T: DeserializeOwned>(&self, method: &str, params: Value) -> T {
        self.ask(method, params).await.unwrap()
    }

    async fn state(&self) -> (FirstRunPhase, FirstRunStep) {
        let state: FirstRunState = self.call("first_run.get", json!({})).await;
        (state.phase, state.step)
    }

    async fn code_step(&self) {
        self.call::<FirstRunState>("first_run.set", json!({ "step": "code" }))
            .await;
    }

    async fn look(&self) -> FirstRunFound {
        self.call("first_run.look", json!({})).await
    }

    /// A repo at `path` of the home folder with a commit on `branch`, `origin` its remote.
    fn repo(&self, path: &str, branch: &str, origin: Option<&str>) -> PathBuf {
        let repo = self.home.join(path);
        std::fs::create_dir_all(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", branch]);
        std::fs::write(repo.join("README.md"), format!("{path}\n")).unwrap();
        git(&repo, &["add", "-A"]);
        git(&repo, &["commit", "-q", "-m", "initial"]);
        if let Some(origin) = origin {
            git(&repo, &["remote", "add", "origin", origin]);
        }
        worked(&repo.join(".git/logs/HEAD"), 30);
        repo
    }

    /// A conversation of Claude Code held in `folder`, `days` ago, started by `entrypoint`.
    fn conversation(&self, id: &str, project: &str, folder: &Path, days: u64, entrypoint: &str) {
        let file = self.home.join(".claude/projects").join(project);
        std::fs::create_dir_all(&file).unwrap();
        let file = file.join(format!("{id}.jsonl"));
        let message = json!({
            "type": "user", "cwd": folder, "entrypoint": entrypoint,
            "timestamp": "2026-12-20T10:00:00.000Z", "message": { "content": "Why?" },
        });
        let text = format!("{{\"type\":\"summary\"}}\n{message}\n");
        std::fs::write(&file, text).unwrap();
        worked(&file, days);
    }
}

fn worked(file: &Path, days: u64) {
    let at = SystemTime::now() - Duration::from_secs(days * 24 * 60 * 60);
    let file = std::fs::File::options().append(true).open(file).unwrap();
    file.set_modified(at).unwrap();
}

fn git(dir: &Path, args: &[&str]) {
    let output = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(["-c", "user.name=t", "-c", "user.email=t@t"])
        .args(["-c", "commit.gpgsign=false"])
        .args(args)
        .output()
        .unwrap();
    let error = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "git {args:?}: {error}");
}

fn names(folders: &[CodeFolder]) -> Vec<&str> {
    folders.iter().map(|folder| folder.name.as_str()).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_window_cannot_choose_repos_after_another_put_off_the_code_step() {
    let f = fixture("");
    f.code_step().await;
    f.call::<FirstRunState>("first_run.set", json!({ "later": true }))
        .await;
    let chosen = json!({ "repos": [{ "repo": "acme/web" }] });
    let refused = f.ask::<FirstRunState>("first_run.repos", chosen).await;
    assert!(
        matches!(refused, Err(chauffeurd::Error::Conflict(_))),
        "{refused:?}"
    );
    assert!(f.daemon.settings.get().default_repos.is_empty());
    assert_eq!(f.state().await, (FirstRunPhase::Later, FirstRunStep::Code));
}

#[tokio::test(flavor = "multi_thread")]
async fn only_one_window_can_choose_repos_at_the_code_step() {
    let f = fixture("");
    f.code_step().await;
    let choose = |repo: &str| {
        f.ask::<FirstRunState>("first_run.repos", json!({ "repos": [{ "repo": repo }] }))
    };
    let (a, b) = tokio::join!(choose("acme/web"), choose("acme/api"));
    assert_ne!(a.is_ok(), b.is_ok(), "{a:?} {b:?}");
    assert_eq!(
        f.daemon.settings.get().default_repos,
        [if a.is_ok() { "web" } else { "api" }]
    );
    assert_eq!(f.state().await.1, FirstRunStep::Start);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_empty_chauffeur_starts_with_the_steps_and_takes_them_up_where_they_were_left() {
    let f = fixture("");
    assert_eq!(f.state().await, (FirstRunPhase::Steps, FirstRunStep::Agent));
    let put_off = json!({ "step": "code", "later": true });
    f.call::<FirstRunState>("first_run.set", put_off).await;
    let later = (FirstRunPhase::Later, FirstRunStep::Code);
    assert_eq!(f.state().await, later);
    // Another daemon on the same home: a restart, an update.
    let next = Daemon::open(paths(&f.home)).unwrap();
    let state = chauffeurd::first_run::get(&next).unwrap();
    assert_eq!((state.phase, state.step), later);
    f.call::<FirstRunState>("first_run.set", json!({ "later": false }))
        .await;
    assert_eq!(f.state().await, (FirstRunPhase::Steps, FirstRunStep::Code));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_chauffeur_already_in_use_never_shows_them_even_once_emptied() {
    let f = fixture("default_repos = [\"web\"]\n");
    assert_eq!(f.state().await.0, FirstRunPhase::Over);
    let forget_repos = |f: &Fixture| {
        let emptied = f.daemon.settings.update(|doc| {
            doc.remove("default_repos");
        });
        emptied.unwrap();
    };
    forget_repos(&f);
    assert_eq!(f.state().await.0, FirstRunPhase::Over);

    // A workspace alone tells it too, archived or not.
    let f = fixture("");
    let repo = f.repo("code/notes", "main", None);
    f.code_step().await;
    f.call::<FirstRunState>("first_run.repos", json!({ "repos": [{ "path": repo }] }))
        .await;
    let made: CreateWorkspaceResult = f
        .call(
            "workspace.create",
            json!({ "name": "first", "repos": ["notes"] }),
        )
        .await;
    let archive = json!({ "workspace": made.workspace.id, "force": true });
    f.call::<Value>("workspace.archive", archive).await;
    // As if it was never asked before.
    f.daemon.store.kv_set("first_run", "{}").unwrap();
    forget_repos(&f);
    assert_eq!(f.state().await.0, FirstRunPhase::Over);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_chauffeur_from_before_the_first_launch_never_has_it() {
    let f = fixture("github_org = \"acme\"\n");
    // Its database was made by a version that kept nothing of a first launch.
    f.daemon.store.kv_delete("first_run").unwrap();
    let updated = Daemon::open(paths(&f.home)).unwrap();
    let state = chauffeurd::first_run::get(&updated).unwrap();
    assert_eq!(state.phase, FirstRunPhase::Over);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_first_workspace_from_a_folder_no_forge_knows_ends_the_steps() {
    let f = fixture("");
    let repo = f.repo("code/prototype", "trunk", None);
    let chosen = json!({ "repos": [{ "path": repo }] });
    f.code_step().await;
    let state: FirstRunState = f.call("first_run.repos", chosen).await;
    assert_eq!(
        (state.phase, state.step),
        (FirstRunPhase::Steps, FirstRunStep::Start)
    );
    let listed: ReposListResult = f.call("repos.cached", json!({})).await;
    let listed = listed.repos.iter().find(|r| r.key == "prototype").unwrap();
    assert!(listed.is_default && listed.local, "{listed:?}");
    assert_eq!(listed.owner, "");

    let made: CreateWorkspaceResult = f.call("workspace.create", json!({ "name": "first" })).await;
    let workspace = made.workspace;
    assert_eq!(workspace.state, WorkspaceState::Ready, "{workspace:?}");
    assert_eq!(workspace.worktrees[0].base_branch, "trunk");
    let readme = Path::new(&workspace.worktrees[0].path).join("README.md");
    assert_eq!(std::fs::read_to_string(readme).unwrap(), "code/prototype\n");
    let question = json!({ "name": "question", "repos": ["prototype"], "explore": true });
    let asked: CreateWorkspaceResult = f.call("workspace.create", question).await;
    assert_eq!(asked.workspace.state, WorkspaceState::Ready);
    assert_eq!(asked.workspace.worktrees[0].base_branch, "trunk");
    // It has nothing to fetch from: that is no news.
    let everything = EventFilter {
        all: true,
        ..EventFilter::default()
    };
    let events = f.daemon.store.events_after(0, &everything).unwrap();
    let events = serde_json::to_string(&events).unwrap();
    assert!(!events.contains("could not fetch"), "{events}");

    assert_eq!(f.state().await.0, FirstRunPhase::Tips);
    f.call::<FirstRunState>("first_run.set", json!({ "tips_closed": true }))
        .await;
    assert_eq!(f.state().await.0, FirstRunPhase::Over);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_code_on_this_computer_is_found_the_last_worked_in_first() {
    let f = fixture("");
    let web = f.repo("code/web", "main", Some("git@github.com:acme/shop-web.git"));
    worked(&web.join(".git/logs/HEAD"), 2);
    let api = "go/src/github.com/acme/api";
    f.repo(api, "main", Some("https://github.com/acme/api"));
    f.repo("prototype", "main", None);
    // Another clone of a repo, less recent: one of each is offered.
    f.repo("old/web", "main", Some("https://github.com/Acme/Shop-Web"));
    // A worktree of the user's is in its clone; a repo with nothing committed holds no code yet.
    let tree = f.home.join("code/web-fix");
    git(&web, &["worktree", "add", "-q", tree.to_str().unwrap()]);
    let empty = f.home.join("code/empty");
    std::fs::create_dir_all(&empty).unwrap();
    git(&empty, &["init", "-q"]);
    // Chauffeur's own, one inside a package, one too deep.
    f.repo("chauffeur/repos/tool", "main", None);
    f.repo("code/node_modules/dep", "main", None);
    f.repo("a/b/c/d/e/deep", "main", None);
    // macOS asks before an app opens those: only a conversation held there leads to one.
    f.repo("Documents/private", "main", None);
    let talked = f.repo("Documents/talked", "main", None);
    f.conversation("one", "-talked", &talked.join("src"), 1, "cli");

    let found = f.look().await;
    assert_eq!(names(&found.folders)[..2], ["talked", "shop-web"]);
    let mut rest = names(&found.folders)[2..].to_vec();
    rest.sort_unstable();
    assert_eq!(rest, ["api", "prototype"]);
    let repos: Vec<_> = found.folders.iter().map(|f| f.repo.as_deref()).collect();
    assert_eq!(repos[..2], [None, Some("acme/shop-web")]);
    assert_eq!(found.folders[1].path, web.to_string_lossy());
    let days = |folder: &CodeFolder| {
        let at = chrono::DateTime::parse_from_rfc3339(folder.worked_at.as_ref().unwrap()).unwrap();
        (chrono::Utc::now() - at.to_utc()).num_hours() / 24
    };
    assert_eq!(days(&found.folders[0]), 1);
    assert_eq!(days(&found.folders[1]), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_conversations_counted_are_those_an_import_would_read() {
    let f = fixture("");
    assert_eq!(f.look().await.conversations, 0);
    let web = f.repo("code/web", "main", Some("https://github.com/acme/web"));
    let notes = f.repo("notes", "main", None);
    f.conversation("in-web", "-web", &web, 3, "cli");
    // Its worktree is gone since: the clone is still there.
    let gone = web.join(".claude/worktrees/fix");
    f.conversation("in-a-worktree", "-web-fix", &gone, 5, "claude-vscode");
    // Resumed from a folder renamed since: once.
    f.conversation("in-web", "-web-before", &web, 4, "cli");
    f.conversation("another-app", "-web", &web, 3, "sdk-ts");
    f.conversation("old", "-web", &web, 90, "cli");
    f.conversation("no-remote", "-notes", &notes, 3, "cli");
    f.conversation("no-repo", "-tmp", &f.home.join("elsewhere"), 3, "cli");
    let own = f.home.join("chauffeur/workspaces/first/web");
    f.conversation("own", "-own", &own, 3, "cli");
    assert_eq!(f.look().await.conversations, 2);
    let imported: chauffeur_protocol::claudecode::ClaudeCodeImportResult = f
        .call("claudecode.import", json!({ "dry_run": true, "all": true }))
        .await;
    let mut read: Vec<_> = imported.sessions.iter().map(|s| s.id.as_str()).collect();
    read.sort_unstable();
    // `last_active` is the message's own time, so the old one comes with `all`; those outside a
    // repo of the forge are shown as skipped.
    assert_eq!(
        read,
        ["in-a-worktree", "in-web", "no-remote", "no-repo", "old"]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_folder_is_chosen_in_the_systems_window_or_by_its_path() {
    let f = fixture("");
    let repo = f.repo(
        "Documents/site",
        "main",
        Some("https://github.com/acme/site"),
    );
    std::fs::create_dir_all(repo.join("src/pages")).unwrap();
    let inside = repo.join("src/pages").to_string_lossy().into_owned();
    let named: FirstRunFolderResult = f.call("first_run.folder", json!({ "path": inside })).await;
    let site = named.folder.unwrap();
    assert_eq!(
        (site.path.as_str(), site.repo.as_deref()),
        (&*repo.to_string_lossy(), Some("acme/site"))
    );

    // macOS writes a folder with its last `/`.
    let window = |script: &str| f.program("osascript", script);
    window(&format!("echo '{}/'", repo.display()));
    let chosen: FirstRunFolderResult = f.call("first_run.folder", json!({})).await;
    assert_eq!(chosen.folder, Some(site));
    window("echo 'execution error: User canceled. (-128)' >&2; exit 1");
    let closed: FirstRunFolderResult = f.call("first_run.folder", json!({})).await;
    assert_eq!(closed.folder, None);

    let refused = async |path: PathBuf| {
        let asked = json!({ "path": path });
        let asked = f.ask::<FirstRunFolderResult>("first_run.folder", asked);
        asked.await.unwrap_err().to_string()
    };
    let plain = f.home.join("Documents");
    assert!(refused(plain).await.contains("is not a git repo"));
    let missing = f.home.join("nowhere");
    assert!(refused(missing).await.contains("There is no folder"));
    let empty = f.home.join("empty");
    std::fs::create_dir_all(&empty).unwrap();
    git(&empty, &["init", "-q"]);
    assert!(refused(empty).await.contains("has no commit yet"));
}

#[tokio::test(flavor = "multi_thread")]
async fn the_repos_chosen_become_the_default_ones_and_their_clones_are_used() {
    let f = fixture("");
    let web = f.repo("code/web", "main", Some("https://github.com/acme/shop-web"));
    let notes = f.repo("My notes", "main", None);
    let theirs = f.repo(
        "code/my-tool",
        "dev",
        Some("https://github.com/Friend/tool"),
    );
    let chosen = json!({ "repos": [
        { "repo": "acme/shop-web", "path": web },
        { "repo": "acme/help-center" },
        { "path": notes },
        { "repo": "friend/tool", "path": theirs },
    ] });
    f.code_step().await;
    f.call::<FirstRunState>("first_run.repos", chosen).await;
    let settings = f.daemon.settings.get();
    // The owner most of them share names its repos short.
    assert_eq!(settings.github_org, "acme");
    assert_eq!(
        settings.default_repos,
        ["shop-web", "help-center", "My-notes", "friend/tool"]
    );
    let clone = |repo: &str| f.daemon.repos.existing_clone(repo);
    assert_eq!(clone("shop-web"), Some(web.clone()));
    assert_eq!(clone("My-notes"), Some(notes));
    assert_eq!(clone("friend/tool"), Some(theirs));
    assert_eq!(clone("help-center"), None);
    let listed: ReposListResult = f.call("repos.cached", json!({})).await;
    let rows: Vec<_> = listed
        .repos
        .iter()
        .filter(|repo| repo.is_default)
        .map(|repo| {
            (
                repo.key.as_str(),
                repo.owner.as_str(),
                repo.clone_path.is_some(),
            )
        })
        .collect();
    assert_eq!(rows.len(), listed.repos.len(), "{:?}", listed.repos);
    assert!(rows.contains(&("friend/tool", "friend", true)), "{rows:?}");

    // What the settings say of another owner's repo is followed too.
    let branch = |doc: &mut toml_edit::DocumentMut| {
        doc["repos"]["friend/tool"]["default_branch"] = toml_edit::value("next");
    };
    f.daemon.settings.update(branch).unwrap();
    let env = &f.daemon.shell_env;
    let git = chauffeurd::git::Git::new(env.clone());
    let resolved = f.daemon.repos.resolve("friend/tool", &git, env).await;
    assert_eq!(resolved.unwrap().default_branch, "next");
    let listed: ReposListResult = f.call("repos.cached", json!({})).await;
    let row = listed.repos.iter().find(|repo| repo.key == "friend/tool");
    assert_eq!(row.unwrap().default_branch.as_deref(), Some("next"));

    // A workspace holds one repo of a name: nothing is written of a choice that has two.
    let namesake = f.repo("other/shop-web", "main", None);
    let asked =
        json!({ "repos": [{ "repo": "acme/shop-web", "path": web }, { "path": namesake }] });
    f.code_step().await;
    let asked = f.ask::<FirstRunState>("first_run.repos", asked).await;
    let refused = asked.unwrap_err().to_string();
    assert!(refused.contains("same name"), "{refused}");
    assert_eq!(f.daemon.settings.get().default_repos.len(), 4);
}

#[tokio::test(flavor = "multi_thread")]
async fn another_owners_clone_is_not_taken_for_the_repo_of_that_name() {
    let f = fixture("");
    let tool = f.repo("code/tool", "main", Some("https://github.com/friend/tool"));
    f.repo("code/api", "main", Some("git@github.com:friend/api.git"));
    let chosen = json!({ "repos": [
        { "repo": "acme/api" },
        { "repo": "friend/tool", "path": tool },
    ] });
    f.code_step().await;
    f.call::<FirstRunState>("first_run.repos", chosen).await;
    assert_eq!(f.daemon.settings.get().github_org, "acme");
    let clone = |repo: &str| f.daemon.repos.existing_clone(repo);
    assert_eq!(clone("api"), None);
    assert_eq!(clone("friend/tool"), Some(tool));
}

/// GitHub answers in part when an organization keeps what it holds from GitHub CLI, which then
/// fails: the other repos are listed all the same, and the organization is named.
#[tokio::test(flavor = "multi_thread")]
async fn an_organization_that_blocks_chauffeur_is_named_beside_the_other_repos() {
    let f = fixture("");
    let restricted = "Although you appear to have the correct authorization credentials, the `acme` organization has enabled OAuth App access restrictions, meaning that data access to third-parties is limited.";
    let sso = "Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization.";
    let refusal = |message| json!({ "type": "FORBIDDEN", "message": message });
    let repo = json!({
        "name": "notes", "full_name": "tester/notes", "private": false,
        "owner": { "type": "User" }, "default_branch": { "name": "main" },
        "description": null, "pushed_at": "2026-12-01T00:00:00Z",
    });
    let repos = json!({
        "data": { "viewer": { "repositories": {
            "nodes": [null, repo], "pageInfo": { "hasNextPage": false, "endCursor": null },
        } } },
        "errors": [refusal(restricted), refusal(restricted)],
    });
    let organizations = json!({
        "data": { "viewer": { "organizations": { "nodes": [null, null, { "login": "open" }] } } },
        "errors": [refusal(restricted), refusal(sso)],
    });
    std::fs::write(f.home.join("repos.json"), repos.to_string()).unwrap();
    std::fs::write(f.home.join("orgs.json"), organizations.to_string()).unwrap();
    f.program(
        "gh",
        &format!(
            "case \"$*\" in\n*organizations*) cat '{0}/orgs.json' ;;\n*repositories*) cat '{0}/repos.json' ;;\nesac\necho 'gh: refused' >&2; exit 1",
            f.home.display()
        ),
    );
    let page: ReposPageResult = f.call("repos.page", json!({ "blocked": true })).await;
    assert_eq!(page.github_error, None);
    let listed: Vec<_> = page.repos.iter().map(|r| r.full_name.as_str()).collect();
    assert_eq!(listed, ["tester/notes"]);
    let blocked: Vec<_> = page
        .blocked
        .iter()
        .map(|one| (one.organization.as_deref(), one.sso))
        .collect();
    assert_eq!(blocked, [(Some("acme"), false), (None, true)]);
    assert_eq!(page.blocked[0].detail, restricted);

    // Any other failure stays one.
    let timeout = json!({ "data": { "viewer": null }, "errors": [{ "message": "timed out" }] });
    std::fs::write(f.home.join("repos.json"), timeout.to_string()).unwrap();
    let page: ReposPageResult = f.call("repos.page", json!({ "refresh": true })).await;
    assert!(page.github_error.unwrap().contains("gh: refused"));
}

#[tokio::test(flavor = "multi_thread")]
async fn an_agent_to_sign_in_again_is_told_from_one_never_connected_and_one_not_installed() {
    let f = fixture("");
    let script = r#"while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *agent.usage*claude*) more='"signed_out":"401: its token was refused","expired":true' ;;
    *agent.usage*codex*) more='"signed_out":"Codex is not logged in"' ;;
    *) more='"not_installed":"Vibe is not installed"' ;;
  esac
  printf '{"jsonrpc":"2.0","id":%s,"result":{"plan":null,"windows":[],"extra_usage":null,%s}}\n' "$id" "$more"
done"#;
    f.program("sidecar", script);
    f.daemon
        .chats
        .sidecar
        .use_binary(f.home.join("bin/sidecar"));
    let read = f.daemon.usage.get(&f.daemon, true).await;
    let said: Vec<_> = read
        .iter()
        .map(|u| (u.agent, u.account, u.expired, u.not_installed.is_some()))
        .collect();
    assert_eq!(
        said,
        [
            (AgentKind::Claude, AccountStatus::SignedOut, true, false),
            (AgentKind::Codex, AccountStatus::SignedOut, false, false),
            (AgentKind::Vibe, AccountStatus::Unknown, false, true),
        ]
    );
    // Only an agent in use is worth a warning, and none is before the first chat.
    let used = async || {
        let read = f.daemon.usage.get(&f.daemon, false).await;
        read.iter().map(|u| u.used).collect::<Vec<_>>()
    };
    assert_eq!(used().await, [false, false, false]);
    let repo = f.repo("code/notes", "main", None);
    f.code_step().await;
    f.call::<FirstRunState>("first_run.repos", json!({ "repos": [{ "path": repo }] }))
        .await;
    let made: CreateWorkspaceResult = f.call("workspace.create", json!({ "name": "first" })).await;
    let chat = json!({ "workspace": made.workspace.id, "agent": "vibe" });
    f.call::<Value>("chat.create", chat).await;
    // The one it ran on, and the one the next starts on.
    assert_eq!(used().await, [true, false, true]);
    let codex = json!({ "chat_default": { "agent": "codex", "model": "astra", "fast": false } });
    f.call::<Value>("settings.set", codex).await;
    assert_eq!(used().await, [false, true, true]);
}
