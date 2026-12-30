//! `chauffeur git-context`, run as Claude Code runs it when a session starts: outside the sandbox of
//! an exploration, whose commands may have written in the workspace's folders.

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;

fn git(dir: &Path, args: &[&str]) {
    let done = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(["-c", "user.name=t", "-c", "user.email=t@t"])
        .args(args)
        .output()
        .unwrap();
    let said = String::from_utf8_lossy(&done.stderr);
    assert!(done.status.success(), "git {args:?}: {said}");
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
    std::thread::sleep(std::time::Duration::from_millis(1100));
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
    std::fs::remove_dir_all(&ws.root).unwrap();
}
