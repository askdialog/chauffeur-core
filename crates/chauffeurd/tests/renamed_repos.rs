//! A repository renamed on GitHub is followed under its new name when nothing here is ambiguous
//! (docs/adr/renamed-repositories.md), over a fake `gh` that renames `shop-api` to `shop-data`.

use std::collections::BTreeMap;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;

use chauffeur_protocol::client::ClientCall;
use chauffeurd::{Daemon, paths::Paths, rpc};
use serde_json::{Value, json};

struct Fixture {
    root: PathBuf,
    daemon: Arc<Daemon>,
    _dir: tempfile::TempDir,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.daemon.shutdown.cancel();
    }
}

fn git(dir: &Path, args: &[&str]) -> String {
    let mut git = Command::new("git");
    git.args(["-c", "user.name=t", "-c", "user.email=t@t", "-C"]);
    let output = git.arg(dir).args(args).output().unwrap();
    assert!(output.status.success(), "git {args:?}: {output:?}");
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

const SETTINGS: &str = r#"
github_org = "acme"
github_sources = false
default_repos = ["shop-api", "shop-web"]
branch_prefix = "test"
linear_enabled = false
codex_auto_update = false
[repos.shop-api.env]
SHOP_SETTING = "of-the-api"
"#;

/// The user's clones of `acme/shop-api` and `acme/shop-web`.
fn fixture() -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    for folder in ["seed", "code", "home", "bin"] {
        std::fs::create_dir_all(root.join(folder)).unwrap();
    }
    git(&root.join("seed"), &["init", "-q", "-b", "main"]);
    std::fs::write(root.join("seed/CLAUDE.md"), "Rules\n").unwrap();
    git(&root.join("seed"), &["add", "-A"]);
    git(&root.join("seed"), &["commit", "-qm", "initial"]);
    git(&root, &["clone", "-q", "--bare", "seed", "origin.git"]);
    let gh = root.join("bin/gh");
    std::fs::write(&gh, include_str!("fixtures/renamed-repos-gh.py")).unwrap();
    std::fs::set_permissions(&gh, std::fs::Permissions::from_mode(0o755)).unwrap();
    let settings = format!("clone_roots = [{:?}]{SETTINGS}", root.join("code"));
    std::fs::write(root.join("home/settings.toml"), settings).unwrap();
    let f = Fixture {
        daemon: open(&root),
        root,
        _dir: dir,
    };
    f.clone_of("acme/shop-api", "code/shop-api");
    f.clone_of("acme/shop-web", "code/shop-web");
    f.github(&["acme/shop-api", "acme/shop-docs", "acme/shop-web"], &[]);
    f
}

fn open(root: &Path) -> Arc<Daemon> {
    let at = |folder: &str| root.join(folder);
    let daemon = Daemon::open(Paths::new(at("home"), at("workspaces"), at("repos"))).unwrap();
    let vars = [
        ("PATH", format!("{}:/usr/bin:/bin", at("bin").display())),
        ("RENAMED_REPOS_FIXTURE", root.display().to_string()),
        ("HOME", at("home").display().to_string()),
    ];
    let vars = vars.map(|(name, value)| (name.to_string(), value));
    daemon.shell_env.set_vars(BTreeMap::from(vars));
    daemon
}

impl Fixture {
    /// A clone of a GitHub repo: nothing is fetched from its address.
    fn clone_of(&self, full_name: &str, at: &str) -> PathBuf {
        let clone = self.root.join(at);
        std::fs::create_dir_all(clone.parent().unwrap()).unwrap();
        git(&self.root, &["clone", "-q", "origin.git", at]);
        self.set_origin(&clone, full_name);
        clone
    }

    fn set_origin(&self, clone: &Path, full_name: &str) {
        let url = format!("https://github.com/{full_name}.git");
        git(clone, &["remote", "set-url", "origin", &url]);
    }

    /// What GitHub lists, and the names it answers for by another one.
    fn github(&self, listed: &[&str], renamed: &[(&str, &str)]) {
        let renamed: BTreeMap<_, _> = renamed.iter().copied().collect();
        let state = json!({ "listed": listed, "renamed": renamed }).to_string();
        std::fs::write(self.root.join("github.json"), state).unwrap();
    }

    fn renamed_on_github(&self) {
        let renamed = ("acme/shop-api", "acme/shop-data");
        self.github(&["acme/shop-data", "acme/shop-web"], &[renamed]);
    }

    /// Another daemon on the same folders.
    fn restarted(mut self) -> Fixture {
        self.daemon.shutdown.cancel();
        self.daemon = open(&self.root);
        self
    }

    /// The same, the settings declaring a repo's clone.
    fn declaring(self, repo: &str, clone: &Path) -> Fixture {
        let settings = self.root.join("home/settings.toml");
        let written = std::fs::read_to_string(&settings).unwrap();
        let table = format!("[repos.{repo}]\npath = {clone:?}\n");
        std::fs::write(&settings, written + &table).unwrap();
        self.restarted()
    }

    async fn try_call(&self, method: &str, params: Value) -> chauffeurd::Result<Value> {
        let call = json!({ "method": method, "params": params });
        let call: ClientCall = serde_json::from_value(call).unwrap();
        // Boxed: by far larger than a test's frame.
        Box::pin(rpc::handle(&self.daemon, call)).await
    }

    async fn call(&self, method: &str, params: Value) -> Value {
        self.try_call(method, params).await.unwrap()
    }

    /// The rows of the picker, by key: `repos.list` lists GitHub again, `repos.page` is what
    /// opening it reads.
    async fn rows(&self, method: &str) -> BTreeMap<String, Value> {
        let params = json!({ "refresh": method == "repos.list" });
        let mut listed = self.call(method, params).await;
        let rows = listed["repos"].as_array_mut().unwrap().drain(..);
        rows.map(|repo| (repo["key"].as_str().unwrap().to_string(), repo))
            .collect()
    }

    /// A workspace of `repos` (the default ones without any).
    async fn workspace(&self, name: &str, repos: &[&str]) -> Vec<String> {
        let asked = json!({ "name": name, "repos": repos });
        self.call("workspace.create", asked).await;
        self.repos_of(name).await
    }

    /// Each repo of a workspace, with the folder it is in.
    async fn repos_of(&self, workspace: &str) -> Vec<String> {
        let asked = json!({ "workspace": workspace });
        let shown = self.call("workspace.get", asked).await;
        let trees = shown["worktrees"].as_array().unwrap().iter();
        let trees = trees.map(|tree| {
            let path = Path::new(tree["path"].as_str().unwrap());
            assert!(path.is_dir(), "{tree}");
            let folder = path.file_name().unwrap().to_str().unwrap();
            format!("{} in {folder}", tree["repo"].as_str().unwrap())
        });
        trees.collect()
    }

    /// The clone a workspace's folder is a worktree of.
    fn clone_behind(&self, workspace: &str, folder: &str) -> PathBuf {
        let tree = self.root.join("workspaces").join(workspace).join(folder);
        let shared = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
        let shared = PathBuf::from(git(&tree, &shared));
        shared.parent().unwrap().into()
    }

    /// What agents are given: the paths of `shop-api` and `shop-data`, and the setting of the first.
    fn env(&self, workspace: &str) -> (BTreeMap<String, String>, Option<String>) {
        let workspaces = &self.daemon.workspaces;
        let row = workspaces.row(workspace).unwrap();
        let mut env = workspaces.agent_env(&row, false).unwrap();
        let setting = env.remove("SHOP_SETTING");
        env.retain(|name, _| name.contains("PATH_SHOP_API") || name.contains("PATH_SHOP_DATA"));
        (env, setting)
    }

    /// What `gh` was called for, of one kind.
    fn logged(&self, kind: &str) -> Vec<Value> {
        let log = std::fs::read_to_string(self.root.join("gh.jsonl")).unwrap_or_default();
        let calls = log.lines().map(|line| serde_json::from_str(line).unwrap());
        let its = calls.filter_map(|call: Value| call.get(kind).cloned());
        its.collect()
    }

    fn sql(&self) -> rusqlite::Connection {
        rusqlite::Connection::open(self.daemon.paths.db.clone()).unwrap()
    }
}

/// The variables that a workspace's repo, in its folder, is found by.
fn both_names(folder: &Path) -> BTreeMap<String, String> {
    let names = ["SHOP_API", "SHOP_DATA"].map(|name| format!("CHAUFFEUR_REPO_PATH_{name}"));
    BTreeMap::from(names.map(|name| (name, folder.display().to_string())))
}

#[tokio::test]
async fn a_renamed_repo_is_one_row_with_its_clone_and_answers_to_both_names() {
    let f = fixture();
    f.rows("repos.list").await;
    assert_eq!(f.logged("asked"), Vec::<Value>::new(), "all are listed");
    f.renamed_on_github();
    let rows = f.rows("repos.list").await;
    assert_eq!(f.logged("asked"), [json!(["acme/shop-api"])]);

    let f = f.restarted();
    let written = std::fs::read_to_string(f.root.join("home/settings.toml")).unwrap();
    let clone = f.root.join("code/shop-api");
    for rows in [rows, f.rows("repos.cached").await] {
        assert_eq!(rows.keys().collect::<Vec<_>>(), ["shop-data", "shop-web"]);
        let row = &rows["shop-data"];
        assert_eq!(row["clone_path"], json!(clone));
        assert_eq!(row["former_names"], json!(["shop-api"]));
        assert_eq!(row["is_default"], true);
    }
    let both = ["shop-data in shop-data", "shop-web in shop-web"];
    assert_eq!(f.workspace("defaults", &[]).await, both);
    for (name, asked) in [
        ("old", vec!["shop-api"]),
        ("new", vec!["shop-data"]),
        ("full", vec!["acme/shop-api"]),
        ("twice", vec!["shop-api", "shop-data"]),
    ] {
        assert_eq!(f.workspace(name, &asked).await, both[..1], "{name}");
        assert_eq!(f.clone_behind(name, "shop-data"), clone);
        let tree = f.root.join("workspaces").join(name).join("shop-data");
        let given = (both_names(&tree), Some("of-the-api".to_string()));
        assert_eq!(f.env(name), given, "{name}");
    }
    assert_eq!(f.logged("clone"), Vec::<Value>::new());
    assert_eq!(f.logged("asked").len(), 1, "never at the start");
    // What is the user's is as it was.
    let settings = std::fs::read_to_string(f.root.join("home/settings.toml"));
    assert_eq!(settings.unwrap(), written);
    let shown = f.call("settings.get", json!({})).await;
    let tables = shown["workspaces"]["repos"].as_array().unwrap();
    let names = tables.iter().map(|table| &table["name"]);
    assert_eq!(
        names.collect::<Vec<_>>(),
        ["shop-api"],
        "as the file has it"
    );
    let origin = git(&clone, &["config", "remote.origin.url"]);
    assert_eq!(origin, "https://github.com/acme/shop-api.git");
    // Listed no more, as in a list cut short, it is a row by its clone.
    f.github(&["acme/shop-web"], &[]);
    let rows = f.rows("repos.list").await;
    assert_eq!(rows.keys().collect::<Vec<_>>(), ["shop-data", "shop-web"]);
    assert_eq!(rows["shop-data"]["former_names"], json!(["shop-api"]));
}

#[tokio::test]
async fn an_existing_workspace_keeps_its_folder_and_shows_the_new_name() {
    let f = fixture();
    let section = json!({ "name": "shop-api", "repos": ["shop-api"] });
    f.call("section.create", section).await;
    f.workspace("before", &["shop-api"]).await;
    f.renamed_on_github();
    let mut live = f.daemon.events.subscribe();
    f.rows("repos.list").await;
    let told = std::iter::from_fn(|| live.try_recv().ok());
    let told = told.map(|event| serde_json::to_string(&event.event).unwrap());
    let told: Vec<_> = told.filter(|event| event.contains("shop-data")).collect();
    for what in ["worktrees", "sections"] {
        assert!(told.iter().any(|event| event.contains(what)), "{what}");
    }

    assert_eq!(f.repos_of("before").await, ["shop-data in shop-api"]);
    let sections = f.call("section.list", json!({})).await["sections"].take();
    assert_eq!(sections[0]["repos"], json!(["shop-data"]));
    assert_eq!(sections[0]["name"], "shop-data", "it had the repo's name");
    let folder = f.root.join("workspaces/before");
    assert_eq!(f.env("before").0, both_names(&folder.join("shop-api")));
    for repo in ["shop-api", "shop-data"] {
        let asked = json!({ "workspace": "before", "repo": repo, "stat_only": true });
        let diff = f.call("diff.get", asked).await["repos"].take();
        assert_eq!(diff[0]["repo"], "shop-data");
        let again = json!({ "workspace": "before", "repo": repo });
        let added = f.try_call("workspace.add_repo", again).await;
        assert!(added.is_err(), "it is there");
    }
    let chat = f
        .call("chat.create", json!({ "workspace": "before" }))
        .await;
    let chat = chat["id"].as_str().unwrap();
    let listed = f.daemon.chats.tool_list_repos(chat).await.unwrap();
    let told = listed.repos.iter().find(|repo| repo.name == "shop-data");
    let told = told.unwrap().description.as_deref();
    assert_eq!(told, Some("formerly shop-api"), "for agents that read it");
    // What gives a path gives the real one.
    let files = f.call("files.list", json!({ "workspace": "before" })).await;
    assert_eq!(files["roots"][0]["name"], "shop-api", "{files}");
    let web = json!({ "workspace": "before", "repo": "shop-web" });
    f.call("workspace.add_repo", web).await;
    let text = std::fs::read_to_string(folder.join("CLAUDE.md")).unwrap();
    for line in [
        "| shop-data | `shop-api/` | `main` |",
        "@shop-api/CLAUDE.md",
    ] {
        assert!(text.contains(line), "{text}");
    }
}

#[tokio::test]
async fn renamed_since_the_day_s_listing_it_is_one_row_and_never_cloned_twice() {
    // Asked for by its address, or seen in the picker, whose page is GitHub's of now.
    for picked in [false, true] {
        let f = fixture();
        f.rows("repos.list").await;
        f.renamed_on_github();
        // About what is here and what is wanted, not about all it listed this morning.
        let mut asked = json!(["acme/shop-api", "acme/shop-data", "acme/shop-web"]);
        if picked {
            let rows = f.rows("repos.page").await;
            assert_eq!(rows.keys().collect::<Vec<_>>(), ["shop-data", "shop-web"]);
            assert_eq!(rows["shop-data"]["former_names"], json!(["shop-api"]));
            asked = json!(["acme/shop-api"]);
        }
        f.workspace("data", &["acme/shop-data"]).await;
        let clone = f.clone_behind("data", "shop-data");
        assert_eq!(clone, f.root.join("code/shop-api"));
        assert_eq!(f.logged("asked"), [asked]);
        assert_eq!(f.logged("clone"), Vec::<Value>::new());
    }
}

#[tokio::test]
async fn asked_for_by_its_old_name_without_a_clone_it_is_cloned_under_the_new_one() {
    // The settings name `shop-api`; nothing here knows `old-site`.
    for (way, was, now) in [
        ("created", "acme/old-site", "acme/new-site"),
        ("added", "acme/shop-api", "acme/shop-data"),
        ("added by an agent", "acme/shop-api", "acme/shop-data"),
    ] {
        let f = fixture();
        f.rows("repos.list").await;
        std::fs::remove_dir_all(f.root.join("code/shop-api")).unwrap();
        f.github(&[now, "acme/shop-web"], &[(was, now)]);
        let first = if way == "created" { was } else { "shop-web" };
        f.workspace("w", &[first]).await;
        if way == "added" {
            let added = json!({ "workspace": "w", "repo": was });
            f.call("workspace.add_repo", added).await;
        } else if way == "added by an agent" {
            let chat = f.call("chat.create", json!({ "workspace": "w" })).await;
            let chat = chat["id"].as_str().unwrap();
            f.daemon.chats.tool_add_repo(chat, was).await.unwrap();
        }
        let last = f.repos_of("w").await.pop().unwrap();
        assert!(format!("acme/{last}").starts_with(now), "{way}: {last}");
        assert_eq!(f.logged("clone"), [json!(now)], "{way}");
    }
}

#[tokio::test]
async fn another_owner_s_repo_is_followed_too() {
    // Its clone made by Chauffeur, whose origin follows, or the user's.
    for (at, name) in [("repos/bob/old-site", "new"), ("code/old-site", "old")] {
        let f = fixture();
        let clone = f.clone_of("bob/old-site", at);
        f.workspace("before", &["bob/old-site"]).await;
        let listed = ["acme/shop-api", "acme/shop-web", "bob/new-site"];
        f.github(&listed, &[("bob/old-site", "bob/new-site")]);
        f.rows("repos.list").await;
        assert_eq!(f.repos_of("before").await, ["new-site in old-site"]);
        let origin = git(&clone, &["config", "remote.origin.url"]);
        assert_eq!(origin, format!("https://github.com/bob/{name}-site.git"));
        for (workspace, asked) in [("old", "bob/old-site"), ("new", "bob/new-site")] {
            let made = f.workspace(workspace, &[asked]).await;
            assert_eq!(made, ["new-site in new-site"]);
            assert_eq!(f.clone_behind(workspace, "new-site"), clone);
        }
    }
}

#[tokio::test]
async fn an_owner_written_in_another_case_is_the_same_owner() {
    let f = fixture();
    f.clone_of("Bob/old-site", "repos/bob/old-site");
    f.workspace("before", &["Bob/old-site"]).await;
    let listed = ["acme/shop-api", "acme/shop-web", "bob/new-site"];
    f.github(&listed, &[("Bob/old-site", "bob/new-site")]);
    f.rows("repos.list").await;
    assert_eq!(f.repos_of("before").await, ["new-site in old-site"]);
}

#[tokio::test]
async fn several_repos_to_clone_are_asked_about_once() {
    let f = fixture();
    let six: Vec<String> = (1..=6).map(|n| format!("acme/shop-{n}")).collect();
    let six: Vec<&str> = six.iter().map(String::as_str).collect();
    f.github(&six, &[]);
    assert_eq!(f.workspace("six", &six).await.len(), 6);
    assert_eq!(f.logged("clone").len(), 6);
    assert_eq!(f.logged("asked").len(), 1, "{:?}", f.logged("asked"));
}

#[tokio::test]
async fn without_an_answer_everything_stays_as_it_was() {
    let f = fixture();
    f.renamed_on_github();
    std::fs::write(f.root.join("offline"), "").unwrap();
    let rows = f.rows("repos.list").await;
    assert_eq!(rows.keys().collect::<Vec<_>>(), ["shop-api", "shop-web"]);
    let made = f.workspace("offline", &["shop-api"]).await;
    assert_eq!(made, ["shop-api in shop-api"]);
    // GitHub's silence is waited for once.
    for name in ["shop-one", "shop-two"] {
        let absent = json!({ "name": name, "repos": [name, "acme/shop-three"] });
        assert!(f.try_call("workspace.create", absent).await.is_err());
    }
    assert_eq!(f.logged("asked").len(), 1);
}

#[tokio::test]
async fn a_repo_renamed_again_then_back_has_the_name_it_has_now() {
    let f = fixture();
    f.workspace("before", &["shop-api"]).await;
    let mut was = "shop-api";
    for (now, former) in [
        ("shop-data", json!(["shop-api"])),
        ("shop-lake", json!(["shop-api", "shop-data"])),
        ("shop-api", json!(["shop-data", "shop-lake"])),
    ] {
        let [before, after] = [was, now].map(|name| format!("acme/{name}"));
        f.github(&[&after, "acme/shop-web"], &[(&before, &after)]);
        let rows = f.rows("repos.list").await;
        assert_eq!(rows.keys().collect::<Vec<_>>(), [now, "shop-web"]);
        assert_eq!(rows[now]["former_names"], former);
        let here = format!("{now} in shop-api");
        assert_eq!(f.repos_of("before").await, [here]);
        was = now;
    }
}

#[tokio::test]
async fn the_origin_of_chauffeur_s_own_clone_follows_and_the_old_name_can_be_another_repo_s() {
    let f = fixture();
    std::fs::remove_dir_all(f.root.join("code/shop-api")).unwrap();
    let own = f.clone_of("acme/shop-api", "repos/shop-api");
    f.workspace("before", &["shop-api"]).await;
    f.renamed_on_github();
    f.rows("repos.list").await;
    let origin = git(&own, &["config", "remote.origin.url"]);
    assert_eq!(origin, "https://github.com/acme/shop-data.git");

    f.github(&["acme/shop-api", "acme/shop-data", "acme/shop-web"], &[]);
    let rows = f.rows("repos.list").await;
    assert_eq!(rows["shop-data"]["clone_path"], json!(own));
    assert_eq!(rows["shop-api"]["clone_path"], Value::Null);
    assert_eq!(rows["shop-api"]["is_default"], true, "the file names it");
    assert!(rows["shop-data"].get("former_names").is_none());
    let f = f.restarted();
    // Its place is taken: it is not cloned over, nor is the other's clone taken for it.
    let new = json!({ "name": "new", "repos": ["shop-api"] });
    let why = f.try_call("workspace.create", new).await.unwrap_err();
    let why = why.to_string();
    assert!(why.contains("repos/shop-api is the clone of"), "{why}");
    let theirs = f.clone_of("acme/shop-api", "code/shop-api");
    for (repo, clone) in [("shop-api", theirs), ("shop-data", own)] {
        f.workspace(repo, &[repo]).await;
        assert_eq!(f.clone_behind(repo, repo), clone);
    }
}

#[tokio::test]
async fn a_clone_of_the_user_s_is_whose_its_origin_says_once_the_old_name_is_back() {
    // In a clone folder, or elsewhere and declared under the old name.
    for at in ["code/shop-api", "elsewhere"] {
        let mut f = fixture();
        let clone = f.root.join(at);
        if at == "elsewhere" {
            std::fs::rename(f.root.join("code/shop-api"), &clone).unwrap();
            f = f.declaring("shop-api", &clone);
        }
        f.renamed_on_github();
        f.rows("repos.list").await;
        f.github(&["acme/shop-api", "acme/shop-data", "acme/shop-web"], &[]);
        // An origin of the old name leads to the new repo, as Git has it. An address that does not
        // say which repo it is, an SSH alias's, leaves the clone to its own name.
        for (origin, its, others) in [
            ("https://github.com/acme/shop-api", "shop-api", "shop-data"),
            ("https://github.com/acme/shop-data", "shop-data", "shop-api"),
            ("work:acme/shop-api", "shop-api", "shop-data"),
        ] {
            git(&clone, &["remote", "set-url", "origin", origin]);
            let rows = f.rows("repos.list").await;
            assert_eq!(rows[its]["clone_path"], json!(clone), "{at}");
            assert_eq!(rows[others]["clone_path"], Value::Null, "{at}");
        }
    }
}

#[tokio::test]
async fn a_renaming_is_not_followed_when_another_repo_here_has_one_of_its_names() {
    let section = r#"INSERT INTO sections (id, name, position, created_at, repos)
        VALUES ('s', 'S', 0, '', '["bob/shop-data"]')"#;
    // What is here besides: a clone of a repo, in a folder; the origin of the user's own clone.
    for (what, repo, folder) in [
        ("another owner's clone", "bob/shop-data", "code/tool"),
        ("a folder of the user's", "bob/tool", "code/shop-data"),
        (
            "a clone of Chauffeur's",
            "bob/shop-api",
            "repos/bob/shop-api",
        ),
        ("a clone that a table declares", "eve/tool", "elsewhere"),
        ("a fork in its folder", "stan/shop-api", ""),
        ("a clone that does not say", "", ""),
        ("a clone gone since", "bob/shop-data", "repos/bob/shop-data"),
        ("a section", "", "section"),
        ("GitHub's list", "", "list"),
        ("given to another owner", "", "given"),
    ] {
        let mut f = fixture();
        let own = f.root.join("code/shop-api");
        let mut listed = vec!["acme/shop-data", "acme/shop-web"];
        let mut now = "acme/shop-data";
        match folder {
            "" if repo.is_empty() => drop(git(&own, &["remote", "remove", "origin"])),
            "" => f.set_origin(&own, repo),
            "section" => f.sql().execute_batch(section).unwrap(),
            "list" => listed.push("bob/shop-data"),
            "given" => (now, listed[0]) = ("bob/shop-data", "bob/shop-data"),
            _ => drop(f.clone_of(repo, folder)),
        }
        if folder == "elsewhere" {
            let clone = f.root.join(folder);
            f = f.declaring("shop-data", &clone);
        }
        if what == "a clone gone since" {
            f.workspace("gone", &[repo]).await;
            std::fs::remove_dir_all(f.root.join(folder)).unwrap();
        }
        f.workspace("before", &["shop-api"]).await;
        f.github(&listed, &[("acme/shop-api", now)]);
        let rows = f.rows("repos.list").await;
        let mut rows = rows.values();
        assert!(rows.all(|r| r.get("former_names").is_none()), "{what}");
        for repos in [
            f.repos_of("before").await,
            f.workspace("after", &["shop-api"]).await,
        ] {
            assert_eq!(repos, ["shop-api in shop-api"], "{what}");
        }
    }
}

#[tokio::test]
async fn another_repo_of_the_old_name_added_since_is_never_taken_for_the_renamed_one() {
    let f = fixture();
    f.workspace("ours", &["shop-api"]).await;
    f.renamed_on_github();
    f.rows("repos.list").await;
    f.workspace("both", &["bob/shop-api", "shop-data"]).await;
    let theirs = f.root.join("workspaces/both/shop-api");
    for _ in 0..2 {
        let mut repos = f.repos_of("both").await;
        repos.sort();
        assert_eq!(repos, ["shop-api in shop-api", "shop-data in shop-data"]);
        let clone = f.clone_behind("both", "shop-api");
        assert_eq!(clone, f.root.join("repos/bob/shop-api"));
        let asked = json!({ "workspace": "both", "repo": "shop-api", "stat_only": true });
        let diff = f.call("diff.get", asked).await["repos"].take();
        assert_eq!(diff[0]["path"], json!(theirs));
        let paths = f.env("both").0;
        assert_eq!(json!(paths["CHAUFFEUR_REPO_PATH_SHOP_API"]), json!(theirs));
        f.rows("repos.list").await;
    }
    assert_eq!(f.repos_of("ours").await, ["shop-data in shop-api"]);
}

#[tokio::test]
async fn what_the_daemon_keeps_by_a_repo_s_name_follows_it() {
    let f = fixture();
    f.workspace("before", &["shop-api"]).await;
    let file = "name = \"Nightly\"\nprompt = \"Look.\"\nrepos = [\"shop-api\"]\n\n[schedule]\ntimes = [\"08:00\"]\n";
    // A field, a title and a sentence may be called as the repo was: they are not its name.
    let subject = |repo: &str| {
        let pr = json!({ "repo": repo, "number": 7, "url": format!("https://github.com/acme/{repo}/pull/7") });
        let fix =
            json!({ "repos": [repo, "shop-web", format!("acme/{repo}")], "brief": "In shop-api" });
        json!({ "shop-api": 1, "title": "shop-api", "fix": fix, "code_fix": { "pull_requests": [pr] } })
    };
    let kept = format!(
        r#"INSERT INTO memory_pass_reads VALUES ('shop-api', 'c', 9), ('shop-api-v2', 'c', 4);
        INSERT INTO review_subjects VALUES ('s', '{0}', ''), ('broken', '{{"repos":["shop-api"', '');
        INSERT INTO review_fixes (subject_id, json) VALUES ('s', '{0}');
        INSERT INTO routine_suggestions VALUES ('s', '', NULL, '{0}', '');
        INSERT INTO kv (key, value) VALUES ('memory_pass.last.shop-api', '1'), ('extension.x', '["shop-api"]'),
          ('merged_prs.states.w', '{{"shop-api#7":"OPEN"}}'), ('pr_conflicts.clear.w', '["shop-api#7","shop-api-v2#7"]'),
          ('released_prs.waiting.w', '{{"shop-api#7":{{"since":"2026-12-31"}}}}'),
          ('claudecode_branch:shop-api' || char(10) || 'x', '2'), ('claudecode_branch:shop-api-v2' || char(10) || 'x', '3'),
          ('local-settings-notice:w:shop-api', 'shop-api: /c/shop-api/x applies, off with [repos.shop-api]');
        INSERT INTO routines (id, workspace_id, state, version, created_at) SELECT 'r', id, 'draft', 1, '' FROM workspaces;
        INSERT INTO routine_versions VALUES ('r', 1, '{file}', '');"#,
        subject("shop-api")
    );
    let sql = f.sql();
    sql.execute_batch(&kept).unwrap();
    // Search makes its index, a database apart, as it is first asked.
    f.call("search.query", json!({ "query": "orders" })).await;
    let index = rusqlite::Connection::open(f.root.join("home/search.db")).unwrap();
    let pr = "INSERT INTO pull_requests VALUES ('w', 'shop-api', 7, '', '', '')";
    index.execute(pr, []).unwrap();
    f.renamed_on_github();
    f.rows("repos.list").await;
    let now = "SELECT 1 FROM pull_requests WHERE repo = 'shop-data'";
    for wait in (0..100).rev() {
        if index.prepare(now).unwrap().exists([]).unwrap() {
            break;
        }
        assert!(wait > 0, "the index follows");
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let kept = |query: &str| -> Vec<String> {
        let mut query = sql.prepare(query).unwrap();
        let rows = query.query_map([], |row| row.get(0)).unwrap();
        rows.map(Result::unwrap).collect()
    };
    let reads = kept("SELECT repo || seq FROM memory_pass_reads ORDER BY seq");
    assert_eq!(reads, ["shop-api-v24", "shop-data9"]);
    let mut documents = kept("SELECT json FROM review_subjects ORDER BY id");
    assert_eq!(
        documents.remove(0),
        r#"{"repos":["shop-api""#,
        "left as it is"
    );
    documents.extend(kept("SELECT json FROM review_fixes"));
    documents.extend(kept("SELECT json FROM routine_suggestions"));
    let read = documents
        .iter()
        .map(|json| serde_json::from_str(json).unwrap());
    assert_eq!(read.collect::<Vec<Value>>(), vec![subject("shop-data"); 3]);
    let records =
        "SELECT key || '=' || value FROM kv WHERE key || value LIKE '%shop-%' ORDER BY value";
    let renamed = [
        "memory_pass.last.shop-data=1",
        "claudecode_branch:shop-data\nx=2",
        "claudecode_branch:shop-api-v2\nx=3",
        r#"extension.x=["shop-api"]"#,
        r#"pr_conflicts.clear.w=["shop-data#7","shop-api-v2#7"]"#,
        "local-settings-notice:w:shop-data=shop-data: /c/shop-api/x applies, off with [repos.shop-data]",
        r#"merged_prs.states.w={"shop-data#7":"OPEN"}"#,
        r#"released_prs.waiting.w={"shop-data#7":{"since":"2026-12-31"}}"#,
    ];
    assert_eq!(kept(records), renamed);
    // What comes under the old name later follows at the next listing.
    f.sql()
        .execute("UPDATE worktrees SET repo = 'shop-api'", [])
        .unwrap();
    f.rows("repos.list").await;
    assert_eq!(f.repos_of("before").await, ["shop-data in shop-api"]);
    // An automation's file keeps the name the user wrote.
    let routine = f.call("routine.get", json!({ "routine": "r" })).await;
    assert_eq!(routine["spec"]["repos"], json!(["shop-data"]));
    assert_eq!(routine["file"], file);
    let edited = json!({ "routine": "r", "file": file.replace("Look", "Read") });
    f.call("routine.edit", edited).await;
    assert_eq!(f.repos_of("before").await, ["shop-data in shop-api"]);
}

#[tokio::test]
async fn a_ticket_that_knows_the_old_name_brings_the_repo() {
    let f = fixture();
    // Renamed since the day's listing, which is still the one that says what repos there are.
    f.rows("repos.list").await;
    let renamed = ("acme/shop-web", "acme/shop-site");
    f.github(&["acme/shop-api", "acme/shop-site"], &[renamed]);
    f.rows("repos.page").await;
    let ticket = json!({
        "id": "XYZ-1", "identifier": "XYZ-1", "title": "Orders", "url": "https://linear.app/x/issue/XYZ-1",
        "branchName": null, "description": "## Repo\nshop-web\n", "updatedAt": "2026-12-01T10:00:00.000Z",
        "state": { "name": "Todo", "type": "unstarted", "position": 0.0 }, "team": { "key": "XYZ" },
        "assignee": null, "parent": null, "children": { "nodes": [] }, "comments": { "nodes": [] },
    });
    let answer = axum::Json(json!({ "data": { "issue": ticket } }));
    let app = axum::Router::new().route("/", axum::routing::post(async move || answer.clone()));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let linear = format!("http://{}/", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    // Before Linear is turned on: never the real one.
    f.daemon.linear.set_endpoint(&linear);
    let on = json!({ "enabled": true, "start_tickets": false, "api_key": "lin_api_fake" });
    let set = json!({ "linear": on, "workspaces": { "default_repos": ["shop-api"] } });
    f.call("settings.set", set).await;
    let asked = json!({ "identifier": "XYZ-1" });
    let shown = f.call("linear.issue", asked).await;
    assert_eq!(shown["repos"], json!(["shop-site"]));
    let asked = json!({ "name": "ticket", "tickets": ["XYZ-1"] });
    f.call("workspace.create", asked).await;
    let both = ["shop-api in shop-api", "shop-site in shop-site"];
    assert_eq!(f.repos_of("ticket").await, both);
}
