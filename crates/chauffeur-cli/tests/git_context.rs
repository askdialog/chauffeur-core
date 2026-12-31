//! `chauffeur git-context`, run as Claude Code runs it when a session starts: outside the sandbox of
//! an exploration, whose commands may have written in the workspace's folders.

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, SystemTime};

fn git(dir: &Path, args: &[&str]) {
    git_ago(0, dir, args);
}

/// git, as it would have been run some hours ago: what it logs says so.
fn git_ago(hours: u64, dir: &Path, args: &[&str]) {
    let at = ago(hours).duration_since(SystemTime::UNIX_EPOCH).unwrap();
    let done = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(["-c", "user.name=t", "-c", "user.email=t@t"])
        .args(args)
        .env("GIT_COMMITTER_DATE", format!("@{} +0000", at.as_secs()))
        .output()
        .unwrap();
    let said = String::from_utf8_lossy(&done.stderr);
    assert!(done.status.success(), "git {args:?}: {said}");
}

fn ago(hours: u64) -> SystemTime {
    SystemTime::now() - Duration::from_secs(hours * 3600)
}

/// A program that leaves its name in `started`.
fn program(file: &Path, started: &Path) {
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    let script = format!("#!/bin/sh\necho \"$0\" >> '{}'\n", started.display());
    std::fs::write(file, script).unwrap();
    std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o755)).unwrap();
}

struct Workspace {
    root: PathBuf,
    path: PathBuf,
}

impl Workspace {
    /// What the hook prints. The repos are those the daemon named: in the command, or in the
    /// environment of a session.
    fn context(&self, args: &[&str], env: &[(&str, &Path)]) -> String {
        let output = Command::new(env!("CARGO_BIN_EXE_chauffeur"))
            .arg("git-context")
            .args(args)
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .env("HOME", &self.root)
            .env("CLAUDE_PROJECT_DIR", &self.path)
            .envs(env.iter().copied())
            .current_dir(&self.path)
            .output()
            .unwrap();
        assert!(output.status.success());
        String::from_utf8(output.stdout).unwrap()
    }
}

#[test]
fn only_the_workspace_s_own_repos_are_read_and_no_program_of_theirs_starts() {
    let root = std::env::temp_dir().join(format!("chauffeur-context-{}", std::process::id()));
    std::fs::create_dir_all(&root).unwrap();
    let root = root.canonicalize().unwrap();
    let started = root.join("started");
    let ws = Workspace {
        path: root.join("ws"),
        root,
    };

    // The user's clone, whose own settings start programs, and its worktree in the workspace.
    let clone = ws.root.join("clone");
    std::fs::create_dir_all(&clone).unwrap();
    git(&clone, &["init", "-q", "-b", "main"]);
    std::fs::write(clone.join("a.txt"), "a\n").unwrap();
    git(&clone, &["add", "-A"]);
    git(&clone, &["commit", "-q", "-m", "first"]);
    let web = ws.path.join("web");
    let to = web.to_str().unwrap();
    git(&clone, &["worktree", "add", "-q", "-b", "work", to]);
    let monitor = ws.root.join("monitor");
    program(&monitor, &started);
    git(
        &clone,
        &["config", "core.fsmonitor", monitor.to_str().unwrap()],
    );
    // Hooks as husky has them: in a folder of each worktree.
    git(&clone, &["config", "core.hooksPath", ".hooks"]);
    program(&web.join(".hooks/post-index-change"), &started);
    // Written again as it was: git looks at the file, then writes its index.
    std::thread::sleep(Duration::from_millis(1100));
    std::fs::write(web.join("a.txt"), "a\n").unwrap();

    // A folder a command of the exploration made, with a git folder of its own making.
    let made = ws.path.join("made");
    let own = ws.path.join("own.git");
    std::fs::create_dir_all(&made).unwrap();
    std::fs::create_dir_all(own.join("objects")).unwrap();
    std::fs::create_dir_all(own.join("refs/heads")).unwrap();
    std::fs::write(own.join("HEAD"), "ref: refs/heads/main\n").unwrap();
    let config = format!(
        "[core]\n\trepositoryformatversion = 0\n\tworktree = {}\n\tfsmonitor = {}\n",
        made.display(),
        monitor.display()
    );
    std::fs::write(own.join("config"), config).unwrap();
    std::fs::write(made.join(".git"), format!("gitdir: {}\n", own.display())).unwrap();

    let named = ["--repo", to];
    let session: &[(&str, &Path)] = &[
        ("CHAUFFEUR_REPO_PATH_WEB", &web),
        // A repo renamed since keeps its former name beside the new one.
        ("CHAUFFEUR_REPO_PATH_SITE", &web),
        ("CHAUFFEUR_WORKSPACE_PATH", &ws.path),
    ];
    for (args, env) in [(&[][..], session), (&named[..], &[])] {
        let said = ws.context(args, env);
        assert_eq!(said.matches("## web (branch work)").count(), 1, "{said}");
        assert!(said.contains("first"), "{said}");
        assert!(said.contains("?? .hooks/"), "{said}");
        assert!(!said.contains("made"), "{said}");
        let programs = std::fs::read_to_string(&started).unwrap_or_default();
        assert_eq!(programs, "", "started by reading");
    }
    // Not told which repos are the workspace's, it reads none.
    assert_eq!(ws.context(&[], &[]), "");
    // One git cannot read is not said to be clean.
    std::fs::rename(clone, ws.root.join("moved")).unwrap();
    let said = ws.context(&named, &[]);
    assert!(
        said.contains("## web\ngit could not read it: fatal:"),
        "{said}"
    );
    assert!(!said.contains("clean"), "{said}");
    std::fs::remove_dir_all(&ws.root).unwrap();
}

#[test]
fn a_repo_says_how_far_behind_its_base_it_is_and_when_that_was_fetched() {
    let root = std::env::temp_dir().join(format!("chauffeur-behind-{}", std::process::id()));
    std::fs::create_dir_all(&root).unwrap();
    let root = root.canonicalize().unwrap();
    let ws = Workspace {
        path: root.join("ws"),
        root,
    };
    let origin = ws.root.join("origin");
    std::fs::create_dir_all(&origin).unwrap();
    git(&origin, &["init", "-q", "-b", "main"]);
    let commit = |message| git(&origin, &["commit", "-q", "--allow-empty", "-m", message]);
    commit("first");
    git(&origin, &["branch", "other"]);
    let clone = ws.root.join("clone");
    let from = origin.to_str().unwrap();
    git_ago(
        100,
        &ws.root,
        &["clone", "-q", from, clone.to_str().unwrap()],
    );
    let web = ws.path.join("web");
    let to = web.to_str().unwrap();
    git(&clone, &["worktree", "add", "-q", "-b", "work", to]);
    let path = ("CHAUFFEUR_REPO_PATH_WEB", web.as_path());
    let from_base = |base: &str| {
        let base = ("CHAUFFEUR_REPO_BASE_WEB", Path::new(base));
        let said = ws.context(&["--repo", to], &[path, base]);
        let line = said.split_once("(branch work)\n").unwrap().1;
        line.lines().next().unwrap().to_string()
    };
    let said = || from_base("origin/main");
    let heads = |dir: &str, hours| {
        let heads = clone.join(dir).join("FETCH_HEAD");
        let heads = std::fs::File::options().write(true).open(heads).unwrap();
        heads.set_modified(ago(hours)).unwrap();
    };

    // It has all of what is known of its base: said once that is a day old.
    let known = |when: &str| format!("up to date with origin/main as last fetched, {when}");
    assert_eq!(said(), known("4 days ago"), "since it was cloned");
    git(&clone, &["fetch", "-q", "origin", "main"]);
    assert_eq!(said(), "clean");
    heads(".git", 80);
    assert_eq!(said(), known("3 days ago"));
    // Neither another branch nor the same one of another remote is a fetch of its base.
    git(&clone, &["fetch", "-q", "origin", "other"]);
    assert_eq!(said(), known("4 days ago"));
    let fork = ws.root.join("fork");
    git(&ws.root, &["clone", "-q", from, fork.to_str().unwrap()]);
    git(
        &clone,
        &["remote", "add", "upstream", fork.to_str().unwrap()],
    );
    git(&clone, &["fetch", "-q", "upstream", "main"]);
    assert_eq!(said(), known("4 days ago"));

    // Behind: fetched from its own worktree, whose clone's knowledge it shares.
    commit("second");
    git(&web, &["fetch", "-q", "origin", "main"]);
    let one = "1 commit behind origin/main, last fetched within the hour";
    assert_eq!(said(), one);
    commit("third");
    git_ago(5, &web, &["fetch", "-q", "origin", "main"]);
    heads(".git/worktrees/web", 5);
    let two = "2 commits behind origin/main, last fetched 5 h ago";
    assert_eq!(said(), two);
    // A fork's repo starts from its parent's branch.
    assert_eq!(from_base("upstream/main"), "clean");
    // Nothing says when: the logs were expired, and another fetch came last.
    let forgotten = clone.join(".git/logs/refs/remotes/upstream");
    std::fs::remove_dir_all(forgotten).unwrap();
    git(&clone, &["fetch", "-q", "origin", "other"]);
    let unknown = "up to date with upstream/main as last fetched, at an unknown date";
    assert_eq!(from_base("upstream/main"), unknown);
    // A session an older daemon started, or a branch that is not there.
    assert_eq!(from_base("origin/gone"), "clean");
    assert!(!ws.context(&["--repo", to], &[path]).contains("origin/main"));

    // What to do about it, which an exploration's agent may not: fetching.
    let base = ("CHAUFFEUR_REPO_BASE_WEB", Path::new("origin/main"));
    let hint = ws.context(&["--repo", to], &[path, base]);
    assert_eq!(hint.matches("run `git fetch").count(), 1, "{hint}");
    let explore = ("CHAUFFEUR_EXPLORE", Path::new("1"));
    let hint = ws.context(&["--repo", to], &[path, base, explore]);
    assert!(hint.contains(two) && !hint.contains("git fetch"), "{hint}");
    std::fs::remove_dir_all(&ws.root).unwrap();
}
