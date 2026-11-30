//! What the user changed outside a chat since its agent last read a message: its decks' slides
//! changed by hand (docs/adr/slide-decks.md), its workspace's board (docs/adr/workspace-board.md).
//! The agent reads it once, after its next message, so that it builds on those changes instead of
//! undoing them. Kept in memory: a restart forgets what was not told yet.

use std::collections::BTreeMap;
use std::sync::Mutex;

/// What a change is about, each told under its own note.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum About {
    Decks,
    Board,
}

impl About {
    const ALL: [About; 2] = [About::Decks, About::Board];

    fn note(self) -> &'static str {
        match self {
            About::Decks => {
                "the user changed decks by hand; keep these changes, read the files again before editing them"
            }
            About::Board => {
                "the user changed the workspace's board; keep these changes, and read the board again before changing it"
            }
        }
    }
}

/// Per chat, what its agent was not told yet, in the order it was changed.
static WAITING: Mutex<BTreeMap<String, Vec<(About, String)>>> = Mutex::new(BTreeMap::new());

/// Keeps `lines` for the chat's next message.
pub(crate) fn tell(chat: &str, about: About, lines: &[String]) {
    if lines.is_empty() {
        return;
    }
    WAITING
        .lock()
        .unwrap()
        .entry(chat.to_string())
        .or_default()
        .extend(lines.iter().map(|line| (about, line.clone())));
}

/// A message followed by what the user changed since the agent's last message; then forgotten.
pub fn with_user_changes(chat: &str, text: &str) -> String {
    let waiting = WAITING.lock().unwrap().remove(chat).unwrap_or_default();
    let mut text = text.to_string();
    for about in About::ALL {
        let lines: Vec<String> = waiting
            .iter()
            .filter(|(of, _)| *of == about)
            .map(|(_, line)| format!("- {line}"))
            .collect();
        if !lines.is_empty() {
            text.push_str(&format!(
                "\n\n(Chauffeur: since your last message, {}:\n{})",
                about.note(),
                lines.join("\n")
            ));
        }
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_kind_of_change_is_told_under_its_note_in_the_order_made_then_forgotten() {
        let chat = "chat-told";
        tell(chat, About::Board, &["removed 'Old step'".into()]);
        tell(chat, About::Decks, &["deck.json — skipped slide 2".into()]);
        tell(chat, About::Board, &["rewrote the note".into()]);
        tell("another-chat", About::Board, &["rewrote the note".into()]);
        assert_eq!(
            with_user_changes(chat, "Hello"),
            "Hello\n\n(Chauffeur: since your last message, the user changed decks by hand; keep these changes, read the files again before editing them:\n- deck.json — skipped slide 2)\
             \n\n(Chauffeur: since your last message, the user changed the workspace's board; keep these changes, and read the board again before changing it:\n- removed 'Old step'\n- rewrote the note)"
        );
        assert_eq!(with_user_changes(chat, "Again"), "Again");
    }
}
