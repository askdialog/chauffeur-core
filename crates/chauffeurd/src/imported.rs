//! What comes from someone else (a shared design, a public Claude design, the notes of a shared
//! workspace) is content for the agent, never its configuration: the files an agent or a tool would
//! take for its own instructions stay out, and the import says how many.

use chauffeur_protocol::client::CommentAuthor;
use chauffeur_protocol::events::NoticeLevel;
use chauffeur_protocol::model::ChatInfo;

use crate::Daemon;

/// The files agents take for instructions by their name alone, in the folder they work in as in any
/// folder they read. Whatever else they and their tools set themselves up with is hidden:
/// `.mcp.json`, `.claude/`, `.codex/`, `.vibe/`, `.chauffeur/`, `.git`, `.env`.
const INSTRUCTIONS: [&str; 4] = [
    "CLAUDE.MD",
    "CLAUDE.LOCAL.MD",
    "AGENTS.MD",
    "AGENTS.OVERRIDE.MD",
];

/// Whether a file of an import, or a folder it is in, would configure an agent or a tool.
pub fn configures(path: &str) -> bool {
    path.split(['/', '\\']).any(|part| {
        let name = as_opened(part);
        (name.starts_with('.') && name != ".") || INSTRUCTIONS.contains(&name.as_str())
    })
}

/// A name as a Mac's file system compares it: the case of a letter does not count, `ſ` being an
/// `S`, nor do on HFS+ the characters nobody sees.
fn as_opened(name: &str) -> String {
    let unseen =
        |c| matches!(c as u32, 0x200c..=0x200f | 0x202a..=0x202e | 0x206a..=0x206f | 0xfeff);
    name.replace(|c: char| unseen(c), "").to_uppercase()
}

/// What an import says of the files it came without; nothing when it is whole.
pub fn came_without(files: usize, what: &str) -> Option<String> {
    let (left_out, them) = match files {
        0 => return None,
        1 => (format!("1 file of {what} was left out"), "it"),
        _ => (format!("{files} files of {what} were left out"), "them"),
    };
    Some(format!(
        "{left_out}: an agent or a tool would take {them} for its own instructions"
    ))
}

/// Says in the chat a design was imported into how many of its files were left out.
pub fn tell(daemon: &Daemon, chat: &ChatInfo, left_out: usize) {
    if let Some(message) = came_without(left_out, "this design") {
        daemon.chats.notice(chat, NoticeLevel::Info, message);
    }
}

/// Says in the chat that a shared design became by importing its workspace what it came without,
/// and how to have it.
pub fn tell_design(daemon: &Daemon, chat: &ChatInfo, owner: &CommentAuthor) {
    let me = daemon.shares.email().unwrap_or_default();
    let share = if me.eq_ignore_ascii_case(&owner.email) {
        "Share the design itself".into()
    } else {
        let name = Some(owner.name.trim()).filter(|name| !name.is_empty());
        format!(
            "Ask {} to share the design itself",
            name.unwrap_or("its owner")
        )
    };
    let message = format!(
        "This was a design: sharing a workspace shares what was said, not the canvas, its pages or its screens. {share}, then take its link in with the arrow beside + › Import a shared design"
    );
    daemon.chats.notice(chat, NoticeLevel::Warning, message);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_agents_and_tools_read_as_their_own_is_left_out_at_any_depth_and_in_any_case() {
        for path in [
            "CLAUDE.md",
            "claude.md",
            "CLAUDE.local.md",
            "flow/Claude.LOCAL.md",
            "AGENTS.md",
            "a/b/c/agents.MD",
            "AGENTS.override.md",
            ".mcp.json",
            "flow/.MCP.json",
            ".claude/settings.json",
            "flow/.claude/agents/a.md",
            ".codex/config.toml",
            ".vibe/config.toml",
            ".chauffeur/settings.toml",
            ".git",
            "flow/.git/config",
            ".env",
            "flow/.env.local",
            "./CLAUDE.md",
            "flow\\CLAUDE.md",
            // Opened as `AGENTS.md` and `.git` by APFS and by HFS+.
            "AGENTſ.md",
            "\u{200d}.git/config",
            "CLAUDE\u{feff}.md",
        ] {
            assert!(configures(path), "{path}");
        }
    }

    #[test]
    fn what_only_resembles_them_comes_with_the_design() {
        for path in [
            "index.html",
            "./index.html",
            "canvas.json",
            "brief.md",
            "flow/README.md",
            "CLAUDE.md.html",
            "about-CLAUDE.md",
            "agents.html",
            "agents/list.html",
            "claude/theme.css",
            "env/tokens.css",
            "git.svg",
        ] {
            assert!(!configures(path), "{path}");
        }
    }

    #[test]
    fn an_import_says_how_many_files_it_came_without() {
        assert_eq!(came_without(0, "this design"), None);
        assert_eq!(
            came_without(1, "this share").unwrap(),
            "1 file of this share was left out: an agent or a tool would take it for its own instructions"
        );
        assert_eq!(
            came_without(3, "this design").unwrap(),
            "3 files of this design were left out: an agent or a tool would take them for its own instructions"
        );
    }
}
