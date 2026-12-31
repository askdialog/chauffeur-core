//! What changed outside a chat since its agent last read a message: its decks' slides, changed by
//! hand (docs/adr/slide-decks.md), its workspace's board (docs/adr/workspace-board.md), the screens it
//! was sent from a design chat. The agent reads it once, after its next message, so that it builds on
//! those changes instead of undoing or missing them. Kept in memory: a restart forgets what was not
//! told yet.

use std::collections::BTreeMap;
use std::sync::Mutex;

/// What a change is about, each told under its own note.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum About {
    Decks,
    Board,
    Designs,
}

impl About {
    const ALL: [About; 3] = [About::Decks, About::Board, About::Designs];

    fn note(self) -> &'static str {
        match self {
            About::Decks => {
                "the user changed decks by hand; keep these changes, read the files again before editing them"
            }
            About::Board => {
                "the user changed the workspace's board; keep these changes, and read the board again before changing it"
            }
            About::Designs => {
                "a design chat changed the screens you were sent; read these files again before building on them"
            }
        }
    }
}

#[derive(Clone)]
struct Change {
    /// Numbered in the order changes come, across chats: what a message said is forgotten up to
    /// its number once the agent has it.
    seq: u64,
    about: About,
    line: String,
}

#[derive(Default)]
struct Waiting {
    last_seq: u64,
    /// Per chat, what its agent was not told yet, in the order it was changed.
    chats: BTreeMap<String, Vec<Change>>,
}

static WAITING: Mutex<Waiting> = Mutex::new(Waiting {
    last_seq: 0,
    chats: BTreeMap::new(),
});

/// Keeps `lines` for the chat's next message.
pub(crate) fn tell(chat: &str, about: About, lines: &[String]) {
    if lines.is_empty() {
        return;
    }
    let Waiting { last_seq, chats } = &mut *WAITING.lock().unwrap();
    let changes = chats.entry(chat.to_string()).or_default();
    for line in lines {
        *last_seq += 1;
        // A screen changed several times reads once.
        if about == About::Designs {
            changes.retain(|change| change.about != about || change.line != *line);
        }
        changes.push(Change {
            seq: *last_seq,
            about,
            line: line.clone(),
        });
    }
}

/// A message followed by what the user changed since the agent's last message, with how far it
/// said, to forget (`told`) once the agent has the message.
pub(crate) fn with_user_changes(chat: &str, text: &str) -> (String, Option<u64>) {
    let waiting = WAITING
        .lock()
        .unwrap()
        .chats
        .get(chat)
        .cloned()
        .unwrap_or_default();
    let mut text = text.to_string();
    for about in About::ALL {
        let lines: Vec<String> = waiting
            .iter()
            .filter(|change| change.about == about)
            .map(|change| format!("- {}", change.line))
            .collect();
        if !lines.is_empty() {
            text.push_str(&format!(
                "\n\n(Chauffeur: since your last message, {}:\n{})",
                about.note(),
                lines.join("\n")
            ));
        }
    }
    (text, waiting.last().map(|change| change.seq))
}

/// The agent read a message saying the changes up to `said`: they are not told again.
pub(crate) fn told(chat: &str, said: Option<u64>) {
    if let Some(said) = said {
        keep(chat, |change| change.seq > said);
    }
}

/// Drops what the chat was not told yet `about`: a closed chat is told no change of the board, and
/// those from before it closed would read, once it is reopened, as all that changed.
pub(crate) fn forget(chat: &str, about: About) {
    keep(chat, |change| change.about != about);
}

/// Keeps, of what the chat was not told yet, the changes `kept`; the chat goes once none is left.
fn keep(chat: &str, kept: impl Fn(&Change) -> bool) {
    let mut waiting = WAITING.lock().unwrap();
    if let Some(changes) = waiting.chats.get_mut(chat) {
        changes.retain(kept);
        if changes.is_empty() {
            waiting.chats.remove(chat);
        }
    }
}

/// A fork of `from` goes on from its conversation: it is told what `from` was not told yet.
pub(crate) fn copy(from: &str, to: &str) {
    let mut waiting = WAITING.lock().unwrap();
    if let Some(changes) = waiting.chats.get(from).cloned() {
        waiting.chats.insert(to.to_string(), changes);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_kind_of_change_is_told_under_its_note_until_the_agent_has_it() {
        let chat = "chat-told";
        tell(chat, About::Board, &["removed 'Old step'".into()]);
        tell(chat, About::Decks, &["deck.json — skipped slide 2".into()]);
        tell("another-chat", About::Board, &["rewrote the note".into()]);
        let (text, said) = with_user_changes(chat, "Hello");
        tell(chat, About::Board, &["rewrote the note".into()]);
        assert_eq!(
            text,
            "Hello\n\n(Chauffeur: since your last message, the user changed decks by hand; keep these changes, read the files again before editing them:\n- deck.json — skipped slide 2)\
             \n\n(Chauffeur: since your last message, the user changed the workspace's board; keep these changes, and read the board again before changing it:\n- removed 'Old step')"
        );
        // Not handed to the agent: said again with the next message, with what came meanwhile.
        assert_eq!(
            with_user_changes(chat, "Hello").0,
            text.replace("'Old step')", "'Old step'\n- rewrote the note)")
        );
        // Handed: what came meanwhile is told next, and only that.
        told(chat, said);
        let (text, said) = with_user_changes(chat, "Again");
        assert_eq!(
            text,
            "Again\n\n(Chauffeur: since your last message, the user changed the workspace's board; keep these changes, and read the board again before changing it:\n- rewrote the note)"
        );
        told(chat, said);
        assert_eq!(with_user_changes(chat, "Then"), ("Then".to_string(), None));
    }

    #[test]
    fn a_screen_changed_again_while_a_message_says_so_is_told_again_once() {
        let chat = "chat-design";
        let cart = [".chauffeur/designs/d/cart.html".to_string()];
        tell(chat, About::Designs, &cart);
        tell(chat, About::Designs, &cart);
        let (text, said) = with_user_changes(chat, "Hello");
        assert_eq!(text.matches("cart.html").count(), 1, "{text}");
        tell(chat, About::Designs, &cart);
        told(chat, said);
        let (text, said) = with_user_changes(chat, "Again");
        assert_eq!(text.matches("cart.html").count(), 1, "{text}");
        told(chat, said);
        assert_eq!(with_user_changes(chat, "Then").1, None);
    }

    #[test]
    fn a_closed_chat_forgets_the_board_and_a_fork_is_told_what_its_source_was_not() {
        tell(
            "source",
            About::Decks,
            &["deck.json — skipped slide 2".into()],
        );
        tell("source", About::Board, &["rewrote the note".into()]);
        copy("source", "fork");
        forget("source", About::Board);
        let (text, _) = with_user_changes("source", "Hello");
        assert!(
            text.contains("skipped slide 2") && !text.contains("note"),
            "{text}"
        );
        let (text, _) = with_user_changes("fork", "Hello");
        assert!(
            text.contains("skipped slide 2") && text.contains("rewrote the note"),
            "{text}"
        );
    }
}
