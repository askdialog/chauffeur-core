//! Chauffeur's browser for agents (docs/adr/shared-browser-for-agents.md): which chats get it, and
//! the folder of each chat's own under `~/.chauffeur/browser/<workspace>/<chat>`, made here and
//! given to the sidecar's browser host, which keeps the chat's downloads and saved logins in it.
//! A workspace's folder goes when it is archived, a chat's when it is deleted: logins are never
//! shared between workspaces, and outlive neither.

use std::io;
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};

use chauffeur_protocol::model::ChatKind;
use chauffeur_protocol::sidecar::AgentBrowser;

use crate::Daemon;
use crate::settings::UserSettings;

fn workspace_dir(home: &Path, workspace_id: &str) -> PathBuf {
    home.join("browser").join(workspace_id)
}

/// The chat's folder, made when missing, the user's alone at every level.
pub fn ensure(home: &Path, workspace_id: &str, chat_id: &str) -> io::Result<PathBuf> {
    let dir = workspace_dir(home, workspace_id).join(chat_id);
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&dir)?;
    Ok(dir)
}

/// Removes a workspace's folder, every chat's downloads and logins with it; none is fine.
pub fn remove_workspace(home: &Path, workspace_id: &str) -> io::Result<()> {
    gone(std::fs::remove_dir_all(workspace_dir(home, workspace_id)))
}

/// Removes a chat's folder; none is fine.
pub fn remove_chat(home: &Path, workspace_id: &str, chat_id: &str) -> io::Result<()> {
    gone(std::fs::remove_dir_all(
        workspace_dir(home, workspace_id).join(chat_id),
    ))
}

fn gone(result: io::Result<()>) -> io::Result<()> {
    match result {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

/// Chauffeur's browser for a chat's agent, whatever the agent, when a Chrome is found: for a design
/// chat, which looks at its screens with it and opens no file but them, and for another once the
/// user turned it on, but an exploration's, whose network stays GitHub's. Without one the chat keeps
/// the user's own browser tools, and a design chat its own `headless-browser` server.
pub fn for_chat(
    d: &Daemon,
    settings: &UserSettings,
    kind: ChatKind,
    explore: bool,
    workspace_id: &str,
    chat_id: &str,
) -> Option<AgentBrowser> {
    if kind != ChatKind::Design && (explore || !settings.agent_browser) {
        return None;
    }
    let path = d.shell_env.vars().get("PATH").cloned();
    let Some(chrome) = crate::design_export::find_windowed_chrome(path.as_deref()) else {
        tracing::warn!(
            "no chrome found for chauffeur's browser: the chat keeps its own browser tools"
        );
        return None;
    };
    let dir = match ensure(&d.paths.home, workspace_id, chat_id) {
        Ok(dir) => dir,
        Err(error) => {
            tracing::warn!(%error, "could not make a chat's browser folder: the chat keeps its own browser tools");
            return None;
        }
    };
    Some(AgentBrowser {
        chrome: chrome.to_string_lossy().into_owned(),
        dir: dir.to_string_lossy().into_owned(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn a_chats_folder_is_private_and_goes_with_its_chat_or_its_workspace() {
        let home = tempfile::tempdir().unwrap();
        let one = ensure(home.path(), "w1", "c1").unwrap();
        let two = ensure(home.path(), "w1", "c2").unwrap();
        let other = ensure(home.path(), "w2", "c3").unwrap();
        assert_eq!(
            std::fs::metadata(&one).unwrap().permissions().mode() & 0o777,
            0o700
        );
        remove_chat(home.path(), "w1", "c1").unwrap();
        assert!(!one.exists() && two.exists());
        remove_workspace(home.path(), "w1").unwrap();
        assert!(!two.exists() && other.exists());
        remove_workspace(home.path(), "w1").unwrap();
        remove_chat(home.path(), "w9", "c9").unwrap();
    }
}
