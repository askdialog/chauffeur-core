//! What the service keeps of workspace shares (story 53): the shares and their guests, and the
//! hosted copy their daemons push: the chats' list and stored events, the notes, the suggestions.
//! Stopping a share removes the copy at once; the share's row and guests stay, for the link to
//! say it was stopped.

use chauffeur_protocol::client::CommentAuthor;
use chauffeur_protocol::events::EventEnvelope;
use chauffeur_protocol::workspace_share::{
    Guest, GuestRole, ShareComment, SharedChat, SharedNote, Suggestion, note_weight,
};
use rusqlite::{Connection, OptionalExtension, params};

use super::{Store, in_team};
use crate::Identity;

/// What the notes a reader gets at once weigh, the last one aside. Short, as what happens in the
/// chats waits behind them.
const NOTES_PAGE: u64 = 256 * 1024;

/// The chat a stored suggestion or comment is on.
#[derive(serde::Deserialize)]
struct ChatOf {
    chat: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct WorkspaceShareRow {
    pub id: String,
    pub owner: CommentAuthor,
    pub title: String,
    pub created_at: u64,
    pub stopped_at: Option<u64>,
    pub last_push_at: Option<u64>,
    /// Lowercase, in the order given.
    pub guests: Vec<Guest>,
    /// The team domain it is open to, as viewers unless named with another role: its owner's
    /// Google Workspace domain when they opened it to their team.
    pub team_domain: Option<String>,
}

impl WorkspaceShareRow {
    pub fn stopped(&self) -> bool {
        self.stopped_at.is_some()
    }

    /// What someone may do on the share while it lives; none when they may not look. The owner
    /// reads as a viewer: they send from the app.
    pub fn role_of(&self, who: &Identity) -> Option<GuestRole> {
        if self.stopped() {
            return None;
        }
        if self.owner.email.eq_ignore_ascii_case(&who.email) {
            return Some(GuestRole::Viewer);
        }
        if let Some(guest) = self
            .guests
            .iter()
            .find(|g| g.email.eq_ignore_ascii_case(&who.email))
        {
            return Some(guest.role);
        }
        in_team(self.team_domain.as_deref(), who).then_some(GuestRole::Viewer)
    }
}

pub(super) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS workspace_shares (
    id TEXT PRIMARY KEY,
    owner_email TEXT NOT NULL,
    owner_name TEXT NOT NULL,
    title TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    stopped_at INTEGER,
    last_push_at INTEGER,
    team INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS workspace_guests (
    share_id TEXT NOT NULL REFERENCES workspace_shares(id),
    email TEXT NOT NULL,
    role TEXT NOT NULL,
    position INTEGER NOT NULL,
    PRIMARY KEY (share_id, email)
);
CREATE INDEX IF NOT EXISTS workspace_guests_by_email ON workspace_guests (email);
CREATE TABLE IF NOT EXISTS workspace_chats (
    share_id TEXT PRIMARY KEY REFERENCES workspace_shares(id),
    json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workspace_events (
    share_id TEXT NOT NULL REFERENCES workspace_shares(id),
    chat_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    json TEXT NOT NULL,
    UNIQUE (share_id, chat_id, seq)
);
CREATE TABLE IF NOT EXISTS workspace_notes (
    share_id TEXT NOT NULL REFERENCES workspace_shares(id),
    path TEXT NOT NULL,
    text TEXT NOT NULL,
    modified_ms INTEGER NOT NULL,
    PRIMARY KEY (share_id, path)
);
CREATE TABLE IF NOT EXISTS workspace_suggestions (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    share_id TEXT NOT NULL REFERENCES workspace_shares(id),
    id TEXT NOT NULL,
    json TEXT NOT NULL,
    UNIQUE (share_id, id)
);
CREATE TABLE IF NOT EXISTS workspace_comments (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    share_id TEXT NOT NULL REFERENCES workspace_shares(id),
    id TEXT NOT NULL,
    json TEXT NOT NULL,
    UNIQUE (share_id, id)
);
";

/// What the workspace shares hold, counted whole.
pub(super) const COUNT_BYTES: &str = "
UPDATE workspace_shares SET bytes =
    (SELECT COALESCE(SUM(LENGTH(CAST(json AS BLOB))), 0) FROM workspace_events WHERE share_id = id)
    + (SELECT COALESCE(SUM(LENGTH(CAST(text AS BLOB))), 0) FROM workspace_notes WHERE share_id = id);
";

/// Upgrade existing shares and install the matching counters in one transaction.
pub(super) const SUGGESTION_BYTES: &str = "
BEGIN IMMEDIATE;
UPDATE workspace_shares SET bytes=bytes+(SELECT coalesce(sum(length(cast(json AS BLOB))),0)
    FROM workspace_suggestions WHERE share_id=workspace_shares.id)
    WHERE NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='suggestion_in');
CREATE TRIGGER IF NOT EXISTS suggestion_in AFTER INSERT ON workspace_suggestions BEGIN
    UPDATE workspace_shares SET bytes=bytes+length(cast(NEW.json AS BLOB)) WHERE id=NEW.share_id;
END;
CREATE TRIGGER IF NOT EXISTS suggestion_out AFTER DELETE ON workspace_suggestions BEGIN
    UPDATE workspace_shares SET bytes=bytes-length(cast(OLD.json AS BLOB)) WHERE id=OLD.share_id;
END;
CREATE TRIGGER IF NOT EXISTS suggestion_changed AFTER UPDATE OF json ON workspace_suggestions BEGIN
    UPDATE workspace_shares SET bytes=bytes+length(cast(NEW.json AS BLOB))-length(cast(OLD.json AS BLOB)) WHERE id=NEW.share_id;
END;
COMMIT;";

/// Keeps the events and notes counted as they change.
pub(super) const KEEP_BYTES: &str = "
CREATE TRIGGER IF NOT EXISTS workspace_event_in AFTER INSERT ON workspace_events BEGIN
    UPDATE workspace_shares SET bytes = bytes + LENGTH(CAST(NEW.json AS BLOB)) WHERE id = NEW.share_id;
END;
CREATE TRIGGER IF NOT EXISTS workspace_event_out AFTER DELETE ON workspace_events BEGIN
    UPDATE workspace_shares SET bytes = bytes - LENGTH(CAST(OLD.json AS BLOB)) WHERE id = OLD.share_id;
END;
CREATE TRIGGER IF NOT EXISTS workspace_note_in AFTER INSERT ON workspace_notes BEGIN
    UPDATE workspace_shares SET bytes = bytes + LENGTH(CAST(NEW.text AS BLOB)) WHERE id = NEW.share_id;
END;
CREATE TRIGGER IF NOT EXISTS workspace_note_changed AFTER UPDATE OF text ON workspace_notes BEGIN
    UPDATE workspace_shares SET bytes = bytes + LENGTH(CAST(NEW.text AS BLOB)) - LENGTH(CAST(OLD.text AS BLOB)) WHERE id = NEW.share_id;
END;
CREATE TRIGGER IF NOT EXISTS workspace_note_out AFTER DELETE ON workspace_notes BEGIN
    UPDATE workspace_shares SET bytes = bytes - LENGTH(CAST(OLD.text AS BLOB)) WHERE id = OLD.share_id;
END;
";

const SHARE_COLUMNS: &str =
    "id, owner_email, owner_name, title, created_at, stopped_at, last_push_at, team_domain";

fn role_name(role: GuestRole) -> &'static str {
    match role {
        GuestRole::Viewer => "viewer",
        GuestRole::Suggest => "suggest",
    }
}

fn role_of_name(name: &str) -> GuestRole {
    match name {
        "suggest" => GuestRole::Suggest,
        _ => GuestRole::Viewer,
    }
}

impl Store {
    pub fn create_workspace_share(
        &self,
        id: &str,
        owner: &CommentAuthor,
        title: &str,
        guests: &[Guest],
        team_domain: Option<&str>,
        now: u64,
    ) -> anyhow::Result<WorkspaceShareRow> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        anyhow::ensure!(
            !tx.prepare("SELECT 1 FROM share_accounts WHERE email=?1 AND blocked=1")?
                .exists([owner.email.to_lowercase()])?,
            "This account is blocked"
        );
        tx.execute(
            "INSERT INTO workspace_shares (id, owner_email, owner_name, title, created_at, team, team_domain) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![id, owner.email.to_lowercase(), owner.name, title, now as i64, team_domain.is_some(), team_domain],
        )?;
        set_guests(&tx, id, guests)?;
        tx.commit()?;
        drop(conn);
        Ok(self.workspace_share(id)?.expect("just created"))
    }

    pub fn workspace_share(&self, id: &str) -> anyhow::Result<Option<WorkspaceShareRow>> {
        let conn = self.conn.lock().unwrap();
        let row = conn
            .query_row(
                &format!("SELECT {SHARE_COLUMNS} FROM workspace_shares WHERE id = ?1"),
                params![id],
                |row| {
                    Ok(WorkspaceShareRow {
                        id: row.get(0)?,
                        owner: CommentAuthor {
                            email: row.get(1)?,
                            name: row.get(2)?,
                        },
                        title: row.get(3)?,
                        created_at: row.get::<_, i64>(4)? as u64,
                        stopped_at: row.get::<_, Option<i64>>(5)?.map(|v| v as u64),
                        last_push_at: row.get::<_, Option<i64>>(6)?.map(|v| v as u64),
                        guests: Vec::new(),
                        team_domain: row.get(7)?,
                    })
                },
            )
            .optional()?;
        let Some(mut share) = row else {
            return Ok(None);
        };
        share.guests = guests_of(&conn, id)?;
        Ok(Some(share))
    }

    /// Changes what is given: `team_domain` `Some(None)` closes the share to its team.
    pub fn update_workspace_share(
        &self,
        id: &str,
        title: Option<&str>,
        guests: Option<&[Guest]>,
        team_domain: Option<Option<&str>>,
    ) -> anyhow::Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        if let Some(title) = title {
            tx.execute(
                "UPDATE workspace_shares SET title = ?2 WHERE id = ?1",
                params![id, title],
            )?;
        }
        if let Some(team_domain) = team_domain {
            tx.execute(
                "UPDATE workspace_shares SET team = ?2, team_domain = ?3 WHERE id = ?1",
                params![id, team_domain.is_some(), team_domain],
            )?;
        }
        if let Some(guests) = guests {
            set_guests(&tx, id, guests)?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Stops a share and removes its hosted copy: chats, events, notes, suggestions, comments.
    pub fn stop_workspace_share(&self, id: &str, now: u64) -> anyhow::Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        Self::stop_workspace_in(&tx, id, now)?;
        tx.commit()?;
        Ok(())
    }

    pub(super) fn stop_workspace_in(
        tx: &rusqlite::Transaction,
        id: &str,
        now: u64,
    ) -> anyhow::Result<()> {
        tx.execute(
            "UPDATE workspace_shares SET stopped_at = ?2 WHERE id = ?1 AND stopped_at IS NULL",
            params![id, now as i64],
        )?;
        for table in [
            "workspace_chats",
            "workspace_events",
            "workspace_notes",
            "workspace_suggestions",
            "workspace_comments",
        ] {
            tx.execute(
                &format!("DELETE FROM {table} WHERE share_id = ?1"),
                params![id],
            )?;
        }

        Ok(())
    }

    pub fn touch_workspace_push(&self, id: &str, now: u64) -> anyhow::Result<()> {
        self.conn.lock().unwrap().execute(
            "UPDATE workspace_shares SET last_push_at = ?2 WHERE id = ?1",
            params![id, now as i64],
        )?;
        Ok(())
    }

    pub fn workspace_chats(&self, id: &str) -> anyhow::Result<Vec<SharedChat>> {
        let json: Option<String> = self
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT json FROM workspace_chats WHERE share_id = ?1",
                params![id],
                |row| row.get(0),
            )
            .optional()?;
        Ok(json
            .and_then(|json| serde_json::from_str(&json).ok())
            .unwrap_or_default())
    }

    /// The daemon's list takes the place of the service's; the events, suggestions and comments
    /// of chats it no longer lists go with them. Whether suggestions or comments went.
    pub fn set_workspace_chats(&self, id: &str, chats: &[SharedChat]) -> anyhow::Result<bool> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT INTO workspace_chats (share_id, json) VALUES (?1, ?2) \
             ON CONFLICT (share_id) DO UPDATE SET json = excluded.json",
            params![id, serde_json::to_string(chats)?],
        )?;
        let listed: Vec<&str> = chats.iter().map(|c| c.id.as_str()).collect();
        let stored: Vec<String> = tx
            .prepare("SELECT DISTINCT chat_id FROM workspace_events WHERE share_id = ?1")?
            .query_map(params![id], |row| row.get(0))?
            .collect::<Result<_, _>>()?;
        for chat in stored.iter().filter(|c| !listed.contains(&c.as_str())) {
            tx.execute(
                "DELETE FROM workspace_events WHERE share_id = ?1 AND chat_id = ?2",
                params![id, chat],
            )?;
        }
        let mut dropped = 0;
        for table in ["workspace_suggestions", "workspace_comments"] {
            let unlisted: Vec<String> = tx
                .prepare(&format!("SELECT id, json FROM {table} WHERE share_id = ?1"))?
                .query_map(params![id], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })?
                .filter_map(|row| row.ok())
                .filter(|(_, json)| {
                    serde_json::from_str::<ChatOf>(json)
                        .is_ok_and(|of| !listed.contains(&of.chat.as_str()))
                })
                .map(|(row_id, _)| row_id)
                .collect();
            for row_id in unlisted {
                dropped += tx.execute(
                    &format!("DELETE FROM {table} WHERE share_id = ?1 AND id = ?2"),
                    params![id, row_id],
                )?;
            }
        }
        tx.commit()?;
        Ok(dropped > 0)
    }

    /// A chat's stored events, in their order.
    pub(crate) fn event_page(
        &self,
        id: &str,
        chat: &str,
        after: Option<i64>,
    ) -> anyhow::Result<(Vec<u8>, Option<i64>)> {
        let conn = self.conn.lock().unwrap();
        let mut query=conn.prepare_cached("SELECT seq,json FROM workspace_events WHERE share_id=?1 AND chat_id=?2 AND seq>=?3 ORDER BY seq LIMIT 256")?;
        let mut rows = query.query(params![
            id,
            chat,
            after.map_or(i64::MIN, |s| s.saturating_add(1))
        ])?;
        let mut bytes = Vec::new();
        let mut last = after;
        if after.is_none() {
            bytes.push(b'[');
        }
        while let Some(row) = rows.next()? {
            if last.is_some() {
                bytes.push(b',');
            }
            last = Some(row.get(0)?);
            let json = row.get_ref(1)?.as_str()?;
            if json.len() > crate::workspace_ws::MAX_EVENT {
                serde_json::to_writer(&mut bytes, &crate::workspace_ws::read_event(json, chat)?)?;
            } else {
                bytes.extend_from_slice(json.as_bytes());
            }
            if bytes.len() >= 64 * 1024 && last != Some(i64::MAX) {
                return Ok((bytes, last));
            }
        }
        if last != after && last != Some(i64::MAX) {
            return Ok((bytes, last));
        }
        bytes.push(b']');
        Ok((bytes, None))
    }

    pub fn chat_events(&self, id: &str, chat: &str) -> anyhow::Result<Vec<EventEnvelope>> {
        let conn = self.conn.lock().unwrap();
        let mut statement = conn.prepare(
            "SELECT json FROM workspace_events WHERE share_id = ?1 AND chat_id = ?2 ORDER BY seq",
        )?;
        let events = statement
            .query_map(params![id, chat], |row| row.get::<_, String>(0))?
            .filter_map(|r| r.ok())
            .filter_map(|json| serde_json::from_str(&json).ok())
            .collect();
        Ok(events)
    }

    /// A chat's whole history from the daemon, in place of what was kept.
    pub fn replace_chat_events(
        &self,
        id: &str,
        chat: &str,
        events: &[EventEnvelope],
    ) -> anyhow::Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let before = Self::workspace_size(&tx, id)?;
        // A reconnect sends the history in parts. Keep the matching suffix until its
        // later batches arrive, even when there is no space left for more events.
        if self.allowance.is_some()
            && !events.is_empty()
            && self.workspace_over_limit(&tx, id, 32 * crate::MB)?
        {
            let mut matching=tx.prepare_cached(
                "SELECT 1 FROM workspace_events WHERE share_id=?1 AND chat_id=?2 AND seq=?3 AND json=?4"
            )?;
            let mut same = true;
            for event in events {
                if let Some(seq) = event.seq
                    && !matching.exists(params![id, chat, seq, serde_json::to_string(event)?])?
                {
                    same = false;
                    break;
                }
            }
            if same {
                return Ok(());
            }
        }
        tx.execute(
            "DELETE FROM workspace_events WHERE share_id = ?1 AND chat_id = ?2",
            params![id, chat],
        )?;
        insert_events(&tx, id, chat, events)?;
        self.check_workspace(&tx, id, before)?;
        tx.commit()?;
        Ok(())
    }

    /// Keeps the events that carry a `seq`; an event kept already stays as it was. Returns how
    /// many were kept.
    pub fn add_chat_events(
        &self,
        id: &str,
        chat: &str,
        events: &[EventEnvelope],
    ) -> anyhow::Result<usize> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let before = Self::workspace_size(&tx, id)?;
        let kept = insert_events(&tx, id, chat, events)?;
        self.check_workspace(&tx, id, before)?;
        tx.commit()?;
        Ok(kept)
    }

    /// What a snapshot holds whole: of the notes, their names alone, as they go by pages. A chat's
    /// history travels separately.
    pub(crate) fn snapshot_bytes(&self, id: &str) -> anyhow::Result<u64> {
        Ok(self.conn.lock().unwrap().query_row(
            "SELECT comment_bytes +
             (SELECT coalesce(sum(octet_length(path)),0) FROM workspace_notes WHERE share_id=?1) +
             (SELECT coalesce(sum(octet_length(json)),0) FROM workspace_chats WHERE share_id=?1) +
             (SELECT coalesce(sum(octet_length(json)),0) FROM workspace_suggestions WHERE share_id=?1)
             FROM workspace_shares WHERE id=?1",
            [id],
            |r| r.get::<_, i64>(0),
        )? as u64)
    }

    /// The notes whose path comes after `path`, in order: as many as go to a reader at once, one
    /// at least. None: there are no more.
    pub fn notes_page(&self, id: &str, path: &str) -> anyhow::Result<Vec<SharedNote>> {
        let conn = self.conn.lock().unwrap();
        let mut query = conn.prepare_cached(
            "SELECT path, text, modified_ms FROM workspace_notes
             WHERE share_id = ?1 AND path > ?2 ORDER BY path",
        )?;
        let mut rows = query.query([id, path])?;
        let (mut notes, mut weight) = (Vec::new(), 0);
        while weight < NOTES_PAGE
            && let Some(row) = rows.next()?
        {
            let note = SharedNote {
                path: row.get(0)?,
                text: row.get(1)?,
                modified_ms: row.get::<_, i64>(2)? as u64,
            };
            weight += note_weight(&note.path, note.text.len() as u64);
            notes.push(note);
        }
        Ok(notes)
    }

    /// The paths of the notes after `path`, in order.
    pub(crate) fn note_paths(&self, id: &str, path: &str) -> anyhow::Result<Vec<String>> {
        let conn = self.conn.lock().unwrap();
        let mut query = conn.prepare_cached(
            "SELECT path FROM workspace_notes WHERE share_id = ?1 AND path > ?2 ORDER BY path",
        )?;
        let paths = query.query_map([id, path], |row| row.get(0))?;
        Ok(paths.collect::<Result<_, _>>()?)
    }

    pub fn change_workspace_notes(
        &self,
        id: &str,
        changed: &[SharedNote],
        removed: &[String],
    ) -> anyhow::Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        self.check_notes(&tx, id, changed, removed)?;
        let before = Self::workspace_size(&tx, id)?;
        for note in changed {
            tx.execute(
                "INSERT INTO workspace_notes (share_id, path, text, modified_ms) VALUES (?1, ?2, ?3, ?4) \
                 ON CONFLICT (share_id, path) DO UPDATE SET text = excluded.text, modified_ms = excluded.modified_ms",
                params![id, note.path, note.text, note.modified_ms as i64],
            )?;
        }
        for path in removed {
            tx.execute(
                "DELETE FROM workspace_notes WHERE share_id = ?1 AND path = ?2",
                params![id, path],
            )?;
        }
        self.check_workspace(&tx, id, before)?;
        tx.commit()?;
        Ok(())
    }

    /// The suggestions, in the order they were first kept.
    pub fn workspace_suggestions(&self, id: &str) -> anyhow::Result<Vec<Suggestion>> {
        Self::suggestions_in(&self.conn.lock().unwrap(), id)
    }

    fn suggestions_in(conn: &Connection, id: &str) -> anyhow::Result<Vec<Suggestion>> {
        let mut statement = conn
            .prepare("SELECT json FROM workspace_suggestions WHERE share_id = ?1 ORDER BY seq")?;
        let suggestions = statement
            .query_map(params![id], |row| row.get::<_, String>(0))?
            .filter_map(|r| r.ok())
            .filter_map(|json| serde_json::from_str(&json).ok())
            .collect();
        Ok(suggestions)
    }

    fn finish_suggestions(
        &self,
        tx: rusqlite::Transaction<'_>,
        id: &str,
        before: i64,
        pending_before: u32,
    ) -> anyhow::Result<()> {
        let team=tx.prepare("SELECT 1 FROM workspace_shares s JOIN verified_domains d ON s.owner_email=d.email WHERE s.id=?1 AND d.domain=?2")?.exists(params![id,self.member_domain])?;
        let limit = if team { 1000 } else { 200 };
        let count = || {
            tx.query_row(
                "SELECT count(*) FROM workspace_suggestions WHERE share_id=?1",
                [id],
                |r| r.get::<_, u32>(0),
            )
        };
        let excess = count()?.saturating_sub(limit);
        if excess > 0 {
            tx.execute("DELETE FROM workspace_suggestions WHERE seq IN (
             SELECT seq FROM workspace_suggestions WHERE share_id=?1 AND json_extract(json,'$.state')!='pending'
             ORDER BY json_extract(json,'$.at'),seq LIMIT ?2)",params![id,excess])?;
            // An older share can already exceed today's limit. Let its owner review it.
            anyhow::ensure!(count()? <= limit.max(pending_before), super::PENDING_LIMIT);
        }
        self.check_workspace(&tx, id, before)?;
        tx.commit()?;
        Ok(())
    }

    /// Keeps a suggestion by its id, new or changed.
    pub fn upsert_suggestion(&self, id: &str, suggestion: &Suggestion) -> anyhow::Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let before = Self::workspace_size(&tx, id)?;
        let pending=tx.query_row("SELECT count(*) FROM workspace_suggestions WHERE share_id=?1 AND json_extract(json,'$.state')='pending'",[id],|row|row.get(0))?;
        tx.execute(
            "INSERT INTO workspace_suggestions (share_id, id, json) VALUES (?1, ?2, ?3) \
             ON CONFLICT (share_id, id) DO UPDATE SET json = excluded.json",
            params![id, suggestion.id, serde_json::to_string(suggestion)?],
        )?;
        self.finish_suggestions(tx, id, before, pending)
    }

    /// Merge against the latest copy while holding the writer's lock.
    pub(crate) fn update_suggestions(
        &self,
        id: &str,
        update: impl FnOnce(&[Suggestion]) -> Vec<Suggestion>,
    ) -> anyhow::Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let before = Self::workspace_size(&tx, id)?;
        let held = Self::suggestions_in(&tx, id)?;
        let pending = held
            .iter()
            .filter(|s| s.state == chauffeur_protocol::workspace_share::SuggestionState::Pending)
            .count() as u32;
        let suggestions = update(&held);
        tx.execute(
            "DELETE FROM workspace_suggestions WHERE share_id = ?1",
            params![id],
        )?;
        for suggestion in &suggestions {
            tx.execute(
                "INSERT OR IGNORE INTO workspace_suggestions (share_id, id, json) VALUES (?1, ?2, ?3)",
                params![id, suggestion.id, serde_json::to_string(suggestion)?],
            )?;
        }
        self.finish_suggestions(tx, id, before, pending)
    }

    /// The comments, oldest first.
    pub fn workspace_comments(&self, id: &str) -> anyhow::Result<Vec<ShareComment>> {
        let conn = self.conn.lock().unwrap();
        let mut statement =
            conn.prepare("SELECT json FROM workspace_comments WHERE share_id = ?1 ORDER BY seq")?;
        let comments = statement
            .query_map(params![id], |row| row.get::<_, String>(0))?
            .filter_map(|r| r.ok())
            .filter_map(|json| serde_json::from_str(&json).ok())
            .collect();
        Ok(comments)
    }

    pub fn add_comment(&self, id: &str, comment: &ShareComment) -> anyhow::Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT INTO workspace_comments (share_id, id, json) VALUES (?1, ?2, ?3)",
            params![id, comment.id, serde_json::to_string(comment)?],
        )?;
        self.check_comments(&tx, id, "workspace_shares", 0)?;
        tx.commit()?;
        Ok(())
    }

    /// How many of these comments there were.
    pub fn remove_comments(&self, id: &str, comments: &[String]) -> anyhow::Result<usize> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let mut removed = 0;
        for comment in comments {
            removed += tx.execute(
                "DELETE FROM workspace_comments WHERE share_id = ?1 AND id = ?2",
                params![id, comment],
            )?;
        }
        tx.commit()?;
        Ok(removed)
    }
}

fn set_guests(tx: &rusqlite::Transaction, id: &str, guests: &[Guest]) -> rusqlite::Result<()> {
    tx.execute(
        "DELETE FROM workspace_guests WHERE share_id = ?1",
        params![id],
    )?;
    let mut position = 0;
    for guest in guests {
        let email = guest.email.trim().to_lowercase();
        if email.is_empty() {
            continue;
        }
        let inserted = tx.execute(
            "INSERT OR IGNORE INTO workspace_guests (share_id, email, role, position) VALUES (?1, ?2, ?3, ?4)",
            params![id, email, role_name(guest.role), position],
        )?;
        position += inserted as i64;
    }
    Ok(())
}

fn guests_of(conn: &Connection, id: &str) -> rusqlite::Result<Vec<Guest>> {
    let mut statement = conn.prepare(
        "SELECT email, role FROM workspace_guests WHERE share_id = ?1 ORDER BY position",
    )?;
    statement
        .query_map(params![id], |row| {
            Ok(Guest {
                email: row.get(0)?,
                role: role_of_name(&row.get::<_, String>(1)?),
            })
        })?
        .collect()
}

fn insert_events(
    tx: &rusqlite::Transaction,
    id: &str,
    chat: &str,
    events: &[EventEnvelope],
) -> anyhow::Result<usize> {
    let mut kept = 0;
    let mut insert=tx.prepare_cached("INSERT OR IGNORE INTO workspace_events (share_id, chat_id, seq, json) VALUES (?1, ?2, ?3, ?4)")?;
    for event in events {
        let Some(seq) = event.seq else { continue };
        kept += insert.execute(params![id, chat, seq, serde_json::to_string(event)?])?;
    }
    Ok(kept)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chauffeur_protocol::events::{ChatEvent, Event};
    use chauffeur_protocol::model::{AgentKind, ChatKind, ChatStatus};
    use chauffeur_protocol::workspace_share::SuggestionState;

    fn carol() -> CommentAuthor {
        CommentAuthor {
            name: "Carol".into(),
            email: "Carol@example.com".into(),
        }
    }

    fn guest(email: &str, role: GuestRole) -> Guest {
        Guest {
            email: email.into(),
            role,
        }
    }

    fn chat(id: &str) -> SharedChat {
        SharedChat {
            id: id.into(),
            title: None,
            kind: ChatKind::Chat,
            agent: AgentKind::Claude,
            status: ChatStatus::Idle,
            created_at: "2026-10-29T10:00:00Z".into(),
        }
    }

    fn event(chat: &str, seq: Option<i64>, text: &str) -> EventEnvelope {
        EventEnvelope {
            seq,
            ts: "2026-10-29T10:00:00Z".into(),
            event: Event::Chat {
                workspace_id: "w".into(),
                chat_id: chat.into(),
                event: ChatEvent::AssistantText {
                    message_id: text.into(),
                    text: text.into(),
                    parent_tool_use_id: None,
                },
            },
        }
    }

    #[test]
    fn a_share_s_roles_go_to_its_guests_the_team_and_its_owner_while_it_lives() {
        let store = Store::open_in_memory().unwrap();
        let share = store
            .create_workspace_share(
                "w1",
                &carol(),
                "Architecture",
                &[
                    guest("Alice@example.com", GuestRole::Suggest),
                    guest(" ", GuestRole::Viewer),
                    guest("bob@example.com", GuestRole::Viewer),
                    guest("alice@example.com", GuestRole::Viewer),
                ],
                None,
                10,
            )
            .unwrap();
        assert_eq!(share.owner.email, "carol@example.com");
        assert_eq!(
            share.guests,
            [
                guest("alice@example.com", GuestRole::Suggest),
                guest("bob@example.com", GuestRole::Viewer)
            ]
        );
        let who = |email: &str, hd: Option<&str>| Identity::new(email, None).in_workspace(hd);
        let dave = who("dave@example.com", Some("example.com"));
        assert_eq!(
            share.role_of(&who("ALICE@example.com", None)),
            Some(GuestRole::Suggest)
        );
        assert_eq!(
            share.role_of(&who("bob@example.com", None)),
            Some(GuestRole::Viewer)
        );
        assert_eq!(
            share.role_of(&who("carol@example.com", None)),
            Some(GuestRole::Viewer)
        );
        assert_eq!(share.role_of(&dave), None);

        store
            .update_workspace_share("w1", None, None, Some(Some("example.com")))
            .unwrap();
        let share = store.workspace_share("w1").unwrap().unwrap();
        assert_eq!(share.role_of(&dave), Some(GuestRole::Viewer));
        assert_eq!(share.role_of(&who("dave@example.com", None)), None);
        assert_eq!(
            share.role_of(&who("alice@example.com", Some("example.com"))),
            Some(GuestRole::Suggest),
            "a named guest keeps their role on a team share"
        );

        store.stop_workspace_share("w1", 20).unwrap();
        let share = store.workspace_share("w1").unwrap().unwrap();
        assert!(share.stopped() && share.role_of(&who("carol@example.com", None)).is_none());
        assert_eq!(store.workspace_share("nope").unwrap(), None);
    }

    #[test]
    fn existing_suggestions_are_counted_once_on_upgrade() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("test.sqlite");
        let store = Store::open(&db).unwrap();
        store
            .create_workspace_share("w1", &carol(), "w", &[], None, 1)
            .unwrap();
        store
            .conn
            .lock()
            .unwrap()
            .execute_batch(
                "DROP TRIGGER suggestion_in;
           INSERT INTO workspace_suggestions(share_id,id,json) VALUES ('w1','s1','{}');",
            )
            .unwrap();
        drop(store);
        for _ in 0..2 {
            let store = Store::open(&db).unwrap();
            assert_eq!(store.open_shares(&carol().email).unwrap().1, 2);
        }
    }

    #[test]
    fn pending_suggestions_have_priority_and_count_toward_storage() {
        for limit in [200, 1000] {
            let mut store = Store::open_in_memory().unwrap();
            store.member_domain = Some("example.com".into());
            let owner = carol();
            if limit == 1000 {
                store
                    .verified_domain(&owner.email.to_lowercase(), Some("example.com"))
                    .unwrap();
            }
            store
                .create_workspace_share("w1", &owner, "w", &[], None, 1)
                .unwrap();
            let make = |n: u64| Suggestion {
                id: n.to_string(),
                chat: "c".into(),
                author: owner.clone(),
                text: "idea".into(),
                at: n,
                state: SuggestionState::Pending,
                decided_at: None,
            };
            let mut items = (0..limit).map(make).collect::<Vec<_>>();
            if limit == 200 {
                store.allowance = Some(crate::store::Allowance {
                    bytes: 1,
                    member_domain: None,
                });
                assert!(store.upsert_suggestion("w1", &make(0)).is_err());
                assert_eq!(store.snapshot_bytes("w1").unwrap(), 0);
                store.allowance = None;
            }
            store.update_suggestions("w1", |_| items.clone()).unwrap();
            let bytes = store.snapshot_bytes("w1").unwrap();
            assert!(bytes > 0);
            assert_eq!(store.open_shares(&owner.email).unwrap().1, bytes);
            assert!(store.upsert_suggestion("w1", &make(limit)).is_err());
            assert_eq!(store.workspace_suggestions("w1").unwrap(), items);
            items[2].state = SuggestionState::Sent;
            items[4].state = SuggestionState::Dismissed;
            store.update_suggestions("w1", |_| items.clone()).unwrap();
            store.upsert_suggestion("w1", &make(limit)).unwrap();
            items.remove(2);
            items.push(make(limit));
            assert_eq!(store.workspace_suggestions("w1").unwrap(), items);
            store.update_suggestions("w1", |_| Vec::new()).unwrap();
            assert_eq!(store.open_shares(&owner.email).unwrap().1, 0);
        }
    }

    #[test]
    fn a_chat_no_longer_listed_takes_its_events_away() {
        let store = Store::open_in_memory().unwrap();
        store
            .create_workspace_share("w1", &carol(), "a", &[], None, 1)
            .unwrap();
        store
            .set_workspace_chats("w1", &[chat("c1"), chat("c2")])
            .unwrap();
        store
            .replace_chat_events(
                "w1",
                "c1",
                &[event("c1", Some(2), "b"), event("c1", Some(1), "a")],
            )
            .unwrap();
        let kept = store
            .add_chat_events(
                "w1",
                "c1",
                &[
                    event("c1", Some(2), "again"),
                    event("c1", None, "typing"),
                    event("c1", Some(3), "c"),
                ],
            )
            .unwrap();
        assert_eq!(kept, 1, "an event kept already, or one without seq, is not");
        store
            .add_chat_events("w1", "c2", &[event("c2", Some(4), "x")])
            .unwrap();
        let seqs = |chat: &str| -> Vec<Option<i64>> {
            store
                .chat_events("w1", chat)
                .unwrap()
                .iter()
                .map(|e| e.seq)
                .collect()
        };
        assert_eq!(seqs("c1"), [Some(1), Some(2), Some(3)]);

        store.set_workspace_chats("w1", &[chat("c1")]).unwrap();
        assert_eq!(store.workspace_chats("w1").unwrap(), [chat("c1")]);
        assert!(seqs("c2").is_empty());
        assert_eq!(seqs("c1").len(), 3);

        store
            .replace_chat_events("w1", "c1", &[event("c1", Some(9), "z")])
            .unwrap();
        assert_eq!(seqs("c1"), [Some(9)]);
    }

    #[test]
    fn a_chat_no_longer_listed_takes_its_suggestions_and_comments_away() {
        let store = Store::open_in_memory().unwrap();
        store
            .create_workspace_share("w1", &carol(), "a", &[], None, 1)
            .unwrap();
        assert!(
            !store
                .set_workspace_chats("w1", &[chat("c1"), chat("c2")])
                .unwrap()
        );
        for (id, chat) in [("1", "c1"), ("2", "c2")] {
            store
                .upsert_suggestion(
                    "w1",
                    &Suggestion {
                        id: format!("s{id}"),
                        chat: chat.into(),
                        author: carol(),
                        text: "go".into(),
                        at: 1,
                        state: SuggestionState::Pending,
                        decided_at: None,
                    },
                )
                .unwrap();
            store
                .add_comment(
                    "w1",
                    &ShareComment {
                        id: format!("k{id}"),
                        chat: chat.into(),
                        message: "m1".into(),
                        quote: "a".into(),
                        author: carol(),
                        text: "why?".into(),
                        at: 1,
                        reply_to: None,
                        mentions: Vec::new(),
                    },
                )
                .unwrap();
        }

        assert!(store.set_workspace_chats("w1", &[chat("c1")]).unwrap());
        let suggestions = store.workspace_suggestions("w1").unwrap();
        assert_eq!(
            suggestions
                .iter()
                .map(|s| s.id.as_str())
                .collect::<Vec<_>>(),
            ["s1"]
        );
        let comments = store.workspace_comments("w1").unwrap();
        assert_eq!(
            comments.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(),
            ["k1"]
        );
        assert!(
            !store.set_workspace_chats("w1", &[chat("c1")]).unwrap(),
            "nothing more to drop"
        );
    }

    #[test]
    fn history_reads_resume_in_order_across_pages() {
        let store = Store::open_in_memory().unwrap();
        store
            .create_workspace_share("ab", &carol(), "a", &[], None, 1)
            .unwrap();
        let events = (0..603)
            .map(|i| event("c", Some(i), "line"))
            .collect::<Vec<_>>();
        store.add_chat_events("ab", "c", &events).unwrap();
        let mut all = Vec::new();
        let mut after = None;
        let mut pages = 0;
        loop {
            let (bytes, next) = store.event_page("ab", "c", after).unwrap();
            all.extend(bytes);
            pages += 1;
            after = next;
            if after.is_none() {
                break;
            }
        }
        assert!(pages >= 3);
        assert_eq!(
            serde_json::from_slice::<Vec<EventEnvelope>>(&all).unwrap(),
            events
        );
    }

    #[test]
    fn what_a_share_holds_follows_its_events_and_notes() {
        let store = Store::open_in_memory().unwrap();
        store
            .create_workspace_share("s", &carol(), "Plan", &[], None, 1)
            .unwrap();
        let note = |text: &str| SharedNote {
            path: "plan.md".into(),
            text: text.into(),
            modified_ms: 1,
        };
        let held = || store.bytes("s").unwrap();
        store
            .replace_chat_events(
                "s",
                "a",
                &[event("a", Some(1), "one"), event("a", Some(2), "two")],
            )
            .unwrap();
        let two = held();
        assert!(two > 0);
        store
            .replace_chat_events("s", "a", &[event("a", Some(1), "one")])
            .unwrap();
        assert_eq!(held(), two / 2, "a history takes the last one's place");
        store
            .change_workspace_notes("s", &[note("four")], &[])
            .unwrap();
        store
            .change_workspace_notes("s", &[note("été 🚗")], &[])
            .unwrap();
        assert_eq!(held(), two / 2 + 10);
        assert_eq!(
            store.open_shares("Carol@Example.com").unwrap(),
            (1, two / 2 + 10)
        );
        store
            .change_workspace_notes("s", &[], &["plan.md".into()])
            .unwrap();
        store.stop_workspace_share("s", 2).unwrap();
        assert_eq!(held(), 0);
        assert_eq!(store.open_shares("carol@example.com").unwrap(), (0, 0));
    }

    #[test]
    fn stopping_a_share_removes_its_hosted_copy() {
        let store = Store::open_in_memory().unwrap();
        store
            .create_workspace_share("w1", &carol(), "a", &[], None, 1)
            .unwrap();
        store.set_workspace_chats("w1", &[chat("c1")]).unwrap();
        store
            .add_chat_events("w1", "c1", &[event("c1", Some(1), "a")])
            .unwrap();
        let note = SharedNote {
            path: "plan.md".into(),
            text: "# Plan".into(),
            modified_ms: 5,
        };
        store
            .change_workspace_notes("w1", std::slice::from_ref(&note), &[])
            .unwrap();
        store
            .upsert_suggestion(
                "w1",
                &Suggestion {
                    id: "s1".into(),
                    chat: "c1".into(),
                    author: carol(),
                    text: "go".into(),
                    at: 1,
                    state: SuggestionState::Pending,
                    decided_at: None,
                },
            )
            .unwrap();
        store
            .add_comment(
                "w1",
                &ShareComment {
                    id: "k1".into(),
                    chat: "c1".into(),
                    message: "m1".into(),
                    quote: "a".into(),
                    author: carol(),
                    text: "why?".into(),
                    at: 1,
                    reply_to: None,
                    mentions: Vec::new(),
                },
            )
            .unwrap();
        assert_eq!(store.notes_page("w1", "").unwrap(), [note]);

        store.stop_workspace_share("w1", 2).unwrap();
        assert!(store.workspace_chats("w1").unwrap().is_empty());
        assert!(store.chat_events("w1", "c1").unwrap().is_empty());
        assert!(store.notes_page("w1", "").unwrap().is_empty());
        assert!(store.workspace_suggestions("w1").unwrap().is_empty());
        assert!(store.workspace_comments("w1").unwrap().is_empty());
    }

    #[test]
    fn notes_change_and_go_by_path() {
        let store = Store::open_in_memory().unwrap();
        store
            .create_workspace_share("w1", &carol(), "a", &[], None, 1)
            .unwrap();
        let note = |path: &str, text: &str| SharedNote {
            path: path.into(),
            text: text.into(),
            modified_ms: 1,
        };
        store
            .change_workspace_notes("w1", &[note("b.md", "b"), note("a.md", "a")], &[])
            .unwrap();
        store
            .change_workspace_notes("w1", &[note("b.md", "b2")], &["a.md".into()])
            .unwrap();
        assert_eq!(store.notes_page("w1", "").unwrap(), [note("b.md", "b2")]);
        // They are read by pages: what is loaded whole is their names, and the rest.
        let names = "b.md".len() as u64;
        assert_eq!(store.snapshot_bytes("w1").unwrap(), names);
        store.set_workspace_chats("w1", &[chat("c1")]).unwrap();
        assert!(store.snapshot_bytes("w1").unwrap() > names);
    }

    #[test]
    fn an_outside_owner_s_notes_hold_16_mb_together_however_they_come() {
        const MB: usize = 1024 * 1024;
        let dir = tempfile::tempdir().unwrap();
        let mut store = Store::open(&dir.path().join("shares.sqlite")).unwrap();
        store.member_domain = Some("example.com".into());
        store
            .verified_domain("carol@example.com", Some("example.com"))
            .unwrap();
        for (id, email) in [("out", "dan@gmail.com"), ("team", "carol@example.com")] {
            let owner = CommentAuthor {
                name: "Owner".into(),
                email: email.into(),
            };
            store
                .create_workspace_share(id, &owner, "a", &[], None, 1)
                .unwrap();
        }
        // Weighs `mb`, its path included.
        let note = |path: &str, mb: usize| SharedNote {
            path: path.into(),
            text: "x".repeat(mb * MB - path.len() - 100),
            modified_ms: 1,
        };
        let push = |id: &str, changed: &[SharedNote], removed: &[&str]| {
            let removed: Vec<String> = removed.iter().map(|path| path.to_string()).collect();
            store
                .change_workspace_notes(id, changed, &removed)
                .map_err(|error| error.to_string())
        };
        for i in 0..16 {
            push("out", &[note(&format!("{i:02}.md"), 1)], &[]).unwrap();
        }
        let kept = store.note_paths("out", "").unwrap();
        let log = dir.path().join("shares.sqlite-wal");
        let written = || std::fs::metadata(&log).unwrap().modified().unwrap();
        let before = written();
        let many: Vec<_> = (0..9).map(|i| note(&format!("new{i}.md"), 1)).collect();
        assert!(push("out", &many, &[]).is_err());
        assert_eq!(written(), before, "it is refused before the disk takes any");
        let why = push("out", &[note("new.md", 1)], &[]).unwrap_err();
        assert_eq!(
            why,
            "Guests get no new notes: yours take 17.0 MB, more than the 16 MB a share holds; \
             delete some, or move them out of the notes folder"
        );
        // One that grows, a long name, a name given twice to make room: no way around it.
        assert!(push("out", &[note("00.md", 2)], &[]).is_err());
        let name = SharedNote {
            text: String::new(),
            ..note(&format!("{}.md", "n".repeat(MB / 2)), 1)
        };
        assert!(push("out", &[name], &[]).is_err());
        let two = [note("a.md", 1), note("b.md", 1)];
        assert!(push("out", &two, &["00.md", "00.md"]).is_err());
        assert_eq!(store.note_paths("out", "").unwrap(), kept);
        push("out", &two, &["00.md", "01.md"]).unwrap();

        // Their names hold 1 MB together, as a page gets them all at once.
        let kept = store.note_paths("out", "").unwrap();
        store.change_workspace_notes("out", &[], &kept).unwrap();
        let long = |name: &str| SharedNote {
            path: format!("{}/{name}.md", "d".repeat(MB / 2 - 5)),
            text: String::new(),
            modified_ms: 1,
        };
        push("out", &[long("a"), long("b")], &[]).unwrap();
        let why = push("out", &[note("c.md", 1)], &[]).unwrap_err();
        assert_eq!(
            why,
            "Guests get no new notes: the names of yours take 1.1 MB, more than the 1 MB a share \
             holds; delete some, or move them out of the notes folder"
        );
        // A note that changes, or takes another's place, needs no more.
        push("out", &[note(&long("a").path, 1)], &[]).unwrap();
        push("out", &[long("c")], &[&long("a").path]).unwrap();
        push("team", &[long("a"), long("b"), long("c")], &[]).unwrap();

        for i in 0..18 {
            push("team", &[note(&format!("{i:02}.md"), 1)], &[]).unwrap();
        }
        // Over the limit already, from before it: they still shrink.
        store.verified_domain("carol@example.com", None).unwrap();
        assert!(push("team", &[note("new.md", 1)], &[]).is_err());
        push("team", &[], &["00.md"]).unwrap();
    }
}
