//! A chat that was sent screens of a design chat (story 47) hears with its next message which of them
//! changed since (`user_changes`): its agent read them once, and would build on what it read. Nothing
//! is sent for it alone.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use chauffeur_protocol::events::{ChatEvent, Event};
use chauffeur_protocol::model::{ChatInfo, ChatKind};

use crate::canvas::{MANIFEST, content_type};
use crate::paths::{DESIGNS_DIR, NOTES_DIR};
use crate::share::Listing;
use crate::user_changes::{self, About};
use crate::{Daemon, Result};

/// The most files named to a chat: more read as their folder.
const NAMED: usize = 12;

/// What the turn of a design chat that just ended changed is told to the open chats that were sent it.
pub(crate) fn after_turn(daemon: &Arc<Daemon>, design: &ChatInfo) {
    // Read before the next turn starts.
    let began = last(daemon, &design.id, "turn_started");
    let (daemon, design) = (daemon.clone(), design.clone());
    tokio::task::spawn_blocking(move || {
        let tell = || -> Result<()> {
            let (Some(began), Some(folder)) = (began?, Folder::of(&daemon, &design)?) else {
                return Ok(());
            };
            if folder.files.values().all(|changed| *changed < began) {
                return Ok(());
            }
            for chat in daemon.store.chats_of(&design.workspace_id)? {
                if chat.kind == ChatKind::Chat && !chat.closed {
                    folder.tell(&daemon, &chat.id, began)?;
                }
            }
            Ok(())
        };
        if let Err(error) = tell() {
            tracing::warn!(%error, design = design.id, "could not tell the chats sent a design what changed in it");
        }
    });
}

/// A fork from an earlier turn read the screens as they were then: it is told what changed since, which
/// the chat it comes from may have heard already.
pub(crate) fn of_fork(daemon: &Daemon, fork: &ChatInfo) {
    let tell = || -> Result<()> {
        user_changes::forget(&fork.id, About::Designs);
        let Some(read) = last(daemon, &fork.id, "user_message")? else {
            return Ok(());
        };
        for design in daemon.store.chats_of(&fork.workspace_id)? {
            if design.kind == ChatKind::Design
                && let Some(folder) = Folder::of(daemon, &design)?
            {
                folder.tell(daemon, &fork.id, read)?;
            }
        }
        Ok(())
    };
    if let Err(error) = tell() {
        tracing::warn!(%error, chat = fork.id, "could not tell a fork which screens changed since its turn");
    }
}

/// When a chat's last event of a type came, in milliseconds.
fn last(daemon: &Daemon, chat: &str, kind: &str) -> Result<Option<u64>> {
    let last = daemon.store.last_events_of_type(chat, kind, 1)?;
    Ok(last.first().and_then(|event| {
        let at = chrono::DateTime::parse_from_rfc3339(&event.ts).ok()?;
        u64::try_from(at.timestamp_millis()).ok()
    }))
}

/// A design chat's folder.
struct Folder {
    dir: PathBuf,
    /// As messages name it: its path in the workspace.
    name: String,
    /// Its files, but the layout of its canvas, each with when it last changed.
    files: Listing,
}

impl Folder {
    /// None when it is not in the workspace: a brand's design has a folder of its own, which no chat
    /// is sent.
    fn of(daemon: &Daemon, design: &ChatInfo) -> Result<Option<Folder>> {
        if design.brand.is_some()
            || crate::relay::machine_of(daemon, &design.workspace_id).is_some()
        {
            return Ok(None);
        }
        let workspace = daemon.workspaces.row(&design.workspace_id)?;
        let dir = PathBuf::from(crate::design::design_dir(&workspace.path, &design.id)?);
        let mut files = crate::share::scan(&dir);
        files.remove(MANIFEST);
        Ok(Some(Folder {
            dir,
            name: format!("{NOTES_DIR}/{DESIGNS_DIR}/{}", design.id),
            files,
        }))
    }

    /// Tells a chat which of the files it was sent changed since `since`.
    fn tell(&self, daemon: &Daemon, chat: &str, since: u64) -> Result<()> {
        let messages = daemon.store.events_of_type_after(chat, "user_message", 0)?;
        let messages: Vec<String> = messages
            .into_iter()
            .filter_map(|message| match message.event {
                Event::Chat {
                    event: ChatEvent::UserMessage { text, .. },
                    ..
                } => Some(text),
                _ => None,
            })
            .collect();
        let mut changed = self.sent(&messages);
        changed.retain(|file| self.files[*file] >= since);
        let lines: Vec<String> = if changed.len() > NAMED {
            vec![format!("{}/", self.name)]
        } else {
            let line = |file: &&str| format!("{}/{file}", self.name);
            changed.iter().map(line).collect()
        };
        user_changes::tell(chat, About::Designs, &lines);
        Ok(())
    }

    /// The files a chat's messages sent it: those they name, and what these take in (a stylesheet, an
    /// image), which their text names. A screen takes in no other: it links to it.
    fn sent(&self, messages: &[String]) -> BTreeSet<&str> {
        let mut sent: BTreeSet<&str> = messages
            .iter()
            .flat_map(|message| message.split(&self.name).skip(1))
            .flat_map(|rest| self.named(rest.strip_prefix('/').unwrap_or(rest)))
            .collect();
        let is = |file: &str, kind: &str| {
            content_type(Path::new(file)).is_some_and(|content| content.starts_with(kind))
        };
        let mut unread: Vec<&str> = sent.iter().copied().collect();
        while let Some(file) = unread.pop() {
            if !is(file, "text/") {
                continue;
            }
            let text = std::fs::read_to_string(self.dir.join(file)).unwrap_or_default();
            for other in self.files.keys().map(String::as_str) {
                let name = Path::new(other).file_name().and_then(|name| name.to_str());
                if !is(other, "text/html")
                    && name.is_some_and(|name| text.contains(name))
                    && sent.insert(other)
                {
                    unread.push(other);
                }
            }
        }
        sent
    }

    /// The files a message names, by what it says after this folder: a file, or all those of the
    /// folder it stops at (this one, for which its canvas's layout stands, or one inside).
    fn named(&self, rest: &str) -> Vec<&str> {
        let stops_at = |path: &str| rest.strip_prefix(path).is_some_and(stops);
        let files = self.files.keys().map(String::as_str);
        let file = files.clone().filter(|file| stops_at(file));
        if let Some(file) = file.max_by_key(|file| file.len()) {
            return vec![file];
        }
        let whole = stops_at("") || stops_at(MANIFEST);
        files
            .filter(|file| {
                let mut inside = file.match_indices('/');
                whole || inside.any(|(at, _)| stops_at(&file[..at]) || stops_at(&file[..=at]))
            })
            .collect()
    }
}

/// Whether a path stops before `rest`, rather than going on with a name.
fn stops(rest: &str) -> bool {
    !rest.starts_with(|c: char| c.is_alphanumeric() || "-_/[({@+~$%&=".contains(c))
}

#[cfg(test)]
mod tests {
    use super::*;

    const NAME: &str = ".chauffeur/designs/d";

    /// What a chat was sent by a message, of a design whose cart takes in a stylesheet, which takes
    /// in an image.
    fn sent_by(message: &str) -> Vec<String> {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("sign in")).unwrap();
        for (file, text) in [
            (
                "Cart.HTML",
                "<link href=\"shared.css\"> <a href=\"a.html\">",
            ),
            ("a.htm", ""),
            ("a.html", ""),
            ("cart.svg", ""),
            ("shared.css", "background: url(cart.svg)"),
            ("sign in/[error].html", ""),
            ("sign in/empty.html", ""),
            ("sign in/key.svg", ""),
        ] {
            std::fs::write(dir.path().join(file), text).unwrap();
        }
        let folder = Folder {
            files: crate::share::scan(dir.path()),
            dir: dir.path().into(),
            name: NAME.into(),
        };
        let sent = folder.sent(&["Hello".to_string(), message.to_string()]);
        sent.into_iter().map(str::to_string).collect()
    }

    #[test]
    fn a_chat_was_sent_the_files_its_messages_name_and_what_they_take_in() {
        for (file, taken_in) in [
            ("Cart.HTML", &["cart.svg", "shared.css"][..]),
            ("shared.css", &["cart.svg"]),
            ("a.htm", &[]),
            ("a.html", &[]),
            ("sign in/[error].html", &[]),
            ("sign in/empty.html", &[]),
        ] {
            let mut expected = [&[file], taken_in].concat();
            expected.sort();
            for message in [
                format!("- Screen: `{NAME}/{file}`"),
                format!("Build /w/{NAME}/{file}, then stop."),
            ] {
                assert_eq!(sent_by(&message), expected, "{message}");
            }
        }
    }

    #[test]
    fn a_folder_named_alone_stands_for_its_files() {
        for whole in [
            format!("in /w/{NAME}/ (`canvas.json` lists its pages)"),
            format!("Build `{NAME}`."),
            format!("{NAME}/canvas.json"),
            format!("{NAME}/*.html"),
        ] {
            assert_eq!(sent_by(&whole).len(), 8, "{whole}");
        }
        for inside in ["sign in", "sign in/", "sign in/*.html"] {
            let sent = sent_by(&format!("Build `{NAME}/{inside}`"));
            assert_eq!(sent.len(), 3, "{sent:?} for {inside}");
        }
        for nothing in [
            "Build the cart".to_string(),
            ".chauffeur/designs/other/a.html".into(),
            format!("{NAME}/removed.html"),
            format!("{NAME}/sign in/[removed].html"),
        ] {
            assert_eq!(sent_by(&nothing), [""; 0], "{nothing}");
        }
    }
}
