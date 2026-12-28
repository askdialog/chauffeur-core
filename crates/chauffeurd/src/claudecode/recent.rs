//! Claude Code's conversations as the first launch tells of them (docs/adr/first-launch-in-three-steps.md):
//! where each was held, and whether an import would look at it. Only the start of each transcript
//! is read, and git is not run: on a Mac without it, its stub would open Apple's installer.

use std::collections::HashMap;
use std::path::PathBuf;
use std::time::{Duration, SystemTime};

use super::{DEFAULT_DAYS, OwnChats, sessions};
use crate::repos::{clone_holding, origin_repo};
use crate::worker_claude_config::Locations;
use crate::{Daemon, Result};

pub(crate) struct Conversation {
    /// The clone it was held in, or in a worktree of.
    pub clone: PathBuf,
    /// Its transcript's last change.
    pub at: SystemTime,
    /// Its repo is on the installation's forge, which an import needs.
    pub importable: bool,
}

/// Those held in a repo in the window an import reads by default.
pub(crate) fn recent_conversations(d: &Daemon) -> Result<Vec<Conversation>> {
    let Some(locations) = Locations::of(&d.shell_env.vars()) else {
        return Ok(Vec::new());
    };
    let window = Duration::from_secs(u64::from(DEFAULT_DAYS) * 24 * 60 * 60);
    let since = SystemTime::now().checked_sub(window);
    let settings = d.settings.get();
    let own = OwnChats::of(d)?;
    // By session: one is kept in several folders once resumed from a renamed one.
    let mut found: HashMap<String, Conversation> = HashMap::new();
    for (transcript, at) in sessions::transcripts(&locations.config().join("projects"), since) {
        let Some((folder, entrypoint)) = sessions::start(&transcript) else {
            continue;
        };
        let name = |part: Option<&std::ffi::OsStr>| part.map(|p| p.to_string_lossy().into_owned());
        let project = name(transcript.parent().and_then(|p| p.file_name())).unwrap_or_default();
        if own.hold(&folder, &project, entrypoint.as_deref()) {
            continue;
        }
        let Some(clone) = clone_holding(&folder).and_then(|clone| clone.canonicalize().ok()) else {
            continue;
        };
        let id = name(transcript.file_stem()).unwrap_or_default();
        if found.get(&id).is_none_or(|kept| kept.at < at) {
            let importable = origin_repo(&settings, &clone).is_some();
            found.insert(
                id,
                Conversation {
                    clone,
                    at,
                    importable,
                },
            );
        }
    }
    Ok(found.into_values().collect())
}
