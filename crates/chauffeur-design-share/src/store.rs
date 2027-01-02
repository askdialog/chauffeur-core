//! What the service keeps: shares, their reviewers and their comments, in one SQLite file on the
//! VM's disk. The files of a design are on the disk beside it (files.rs). Workspace shares live
//! in the same file (workspace.rs), and so do the e-mails' records (mail.rs): what was sent, the
//! sign-in links, the addresses that stopped Chauffeur's e-mails.

use std::path::Path;
use std::sync::Mutex;

use chauffeur_protocol::client::{CommentAuthor, DesignComment};
use rusqlite::{Connection, OptionalExtension, params};

use crate::Identity;

mod digest;
mod mail;
mod mentions;
mod moderation;
mod quota;
pub(crate) const PENDING_LIMIT: &str =
    "This workspace has too many pending suggestions. Try again after the owner reviews some.";
pub use moderation::Command;
pub(crate) use quota::{Allowance, FULL, NotesRefused, OUTSIDE_NOTES, StorageFull};
pub(crate) mod questions;
mod workspace;

pub use digest::{DueDigest, WantedDigest};
pub use mail::EmailKind;
pub use mentions::{MentionRow, WantedMention};

pub use workspace::WorkspaceShareRow;

pub struct Store {
    pub(crate) member_domain: Option<String>,
    pub(crate) allowance: Option<Allowance>,
    conn: Mutex<Connection>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ShareRow {
    pub id: String,
    pub owner: CommentAuthor,
    pub title: String,
    pub created_at: u64,
    pub stopped_at: Option<u64>,
    pub last_push_at: Option<u64>,
    /// Lowercase, in the order given.
    pub reviewers: Vec<String>,
    /// The team domain it is open to, named or not: its owner's Google Workspace domain when
    /// they opened it to their team.
    pub team_domain: Option<String>,
    /// A markdown file's share (story 57): the file's name. None: a design.
    pub document: Option<String>,
}

impl ShareRow {
    pub fn stopped(&self) -> bool {
        self.stopped_at.is_some()
    }

    /// Whether someone may look at the share while it lives: its owner, one named on it, or an
    /// account of its team domain.
    pub fn can_view(&self, who: &Identity) -> bool {
        !self.stopped()
            && (self.owner.email.eq_ignore_ascii_case(&who.email)
                || self.named(&who.email)
                || in_team(self.team_domain.as_deref(), who))
    }

    pub fn named(&self, email: &str) -> bool {
        self.reviewers.iter().any(|r| r.eq_ignore_ascii_case(email))
    }
}

/// Whether an identity's Google Workspace domain is the team domain a share is open to; a
/// personal Google account or a sign-in link never is.
pub fn in_team(team_domain: Option<&str>, who: &Identity) -> bool {
    team_domain.is_some_and(|team| who.hd.as_deref() == Some(team))
}

/// Asked at each request of someone outside the team: it reads their invitations, never every share.
const INVITED_BY_MEMBER: &str = "
SELECT 1 FROM reviewers r JOIN shares s ON s.id = r.share_id
    JOIN verified_domains d ON d.email = s.owner_email
    WHERE r.email = ?1 AND s.stopped_at IS NULL AND d.domain = ?2
UNION ALL
SELECT 1 FROM workspace_guests g JOIN workspace_shares s ON s.id = g.share_id
    JOIN verified_domains d ON d.email = s.owner_email
    WHERE g.email = ?1 AND s.stopped_at IS NULL AND d.domain = ?2";

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS shares (
    id TEXT PRIMARY KEY,
    owner_email TEXT NOT NULL,
    owner_name TEXT NOT NULL,
    title TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    stopped_at INTEGER,
    last_push_at INTEGER,
    team INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS reviewers (
    share_id TEXT NOT NULL REFERENCES shares(id),
    email TEXT NOT NULL,
    position INTEGER NOT NULL,
    PRIMARY KEY (share_id, email)
);
CREATE INDEX IF NOT EXISTS reviewers_by_email ON reviewers (email);
CREATE TABLE IF NOT EXISTS comments (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    share_id TEXT NOT NULL REFERENCES shares(id),
    id TEXT NOT NULL,
    json TEXT NOT NULL,
    UNIQUE (share_id, id)
);
";

impl Store {
    pub fn open(path: &Path) -> anyhow::Result<Store> {
        let conn = Connection::open(path)?;
        conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;")?;
        Self::with(conn)
    }

    /// Whether someone is named on a live share of an account of `domain`.
    pub(crate) fn invited_by_member(&self, email: &str, domain: &str) -> rusqlite::Result<bool> {
        self.conn
            .lock()
            .unwrap()
            .prepare_cached(INVITED_BY_MEMBER)?
            .exists(params![email, domain])
    }

    pub fn open_in_memory() -> anyhow::Result<Store> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch("PRAGMA foreign_keys = ON;")?;
        Self::with(conn)
    }

    fn with(conn: Connection) -> anyhow::Result<Store> {
        let has = |table: &str, column: &str| -> rusqlite::Result<bool> {
            conn.prepare(&format!(
                "SELECT 1 FROM pragma_table_info('{table}') WHERE name = '{column}'"
            ))?
            .exists([])
        };
        let knew_domains = has("verified_domains", "email")?;
        conn.execute_batch(SCHEMA)?;
        conn.execute_batch(workspace::SCHEMA)?;
        conn.execute_batch(mail::SCHEMA)?;
        conn.execute_batch(moderation::SCHEMA)?;
        conn.execute_batch(mentions::SCHEMA)?;
        conn.execute_batch(digest::SCHEMA)?;
        conn.execute_batch(questions::SCHEMA)?;
        if !has("shares", "team")? {
            // A base from before shares were opened to the team.
            conn.execute_batch("ALTER TABLE shares ADD COLUMN team INTEGER NOT NULL DEFAULT 0")?;
        }
        for table in ["shares", "workspace_shares"] {
            if !has(table, "team_domain")? {
                // A base from before a share's team was its owner's domain: `team` is kept in
                // step with it, for `adopt_team_shares`.
                conn.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN team_domain TEXT"))?;
            }
            if !knew_domains {
                // A base from before they were kept: only an account of a domain opens a share to it.
                conn.execute_batch(&format!("INSERT OR IGNORE INTO verified_domains SELECT owner_email, team_domain FROM {table} WHERE team_domain IS NOT NULL"))?;
            }
        }
        if !has("shares", "document")? {
            // A base from before a share could hold a markdown file.
            conn.execute_batch("ALTER TABLE shares ADD COLUMN document TEXT")?;
        }
        for (table, count) in [("shares", ""), ("workspace_shares", workspace::COUNT_BYTES)] {
            if !has(table, "bytes")? {
                // A base from before what a share holds was counted: whole or not at all. The
                // designs' files are counted by the service as it starts.
                conn.execute_batch(&format!(
                    "BEGIN; ALTER TABLE {table} ADD COLUMN bytes INTEGER NOT NULL DEFAULT 0; {count} COMMIT;"
                ))?;
            }
        }
        conn.execute_batch(workspace::KEEP_BYTES)?;
        conn.execute_batch(workspace::SUGGESTION_BYTES)?;
        for (table, comments) in [
            ("shares", "comments"),
            ("workspace_shares", "workspace_comments"),
        ] {
            if !has(table, "comment_bytes")? {
                conn.execute_batch(&format!("BEGIN;
                    ALTER TABLE {table} ADD COLUMN comment_bytes INTEGER NOT NULL DEFAULT 0;
                    UPDATE {table} SET comment_bytes=COALESCE((SELECT SUM(length(CAST(json AS BLOB))) FROM {comments} WHERE share_id={table}.id),0);
                    COMMIT;"))?;
            }
            conn.execute_batch(&format!("
                CREATE TRIGGER IF NOT EXISTS {comments}_insert_size AFTER INSERT ON {comments}
                BEGIN UPDATE {table} SET comment_bytes=comment_bytes+length(CAST(NEW.json AS BLOB)) WHERE id=NEW.share_id; END;
                CREATE TRIGGER IF NOT EXISTS {comments}_delete_size AFTER DELETE ON {comments}
                BEGIN UPDATE {table} SET comment_bytes=comment_bytes-length(CAST(OLD.json AS BLOB)) WHERE id=OLD.share_id; END;
                CREATE TRIGGER IF NOT EXISTS {comments}_update_size AFTER UPDATE ON {comments}
                BEGIN UPDATE {table} SET comment_bytes=comment_bytes+length(CAST(NEW.json AS BLOB))-length(CAST(OLD.json AS BLOB)) WHERE id=NEW.share_id; END;
            "))?;
        }
        Ok(Store {
            member_domain: None,
            allowance: None,
            conn: Mutex::new(conn),
        })
    }

    /// Shares opened to the team before a share named its team domain get `domain`, the one
    /// every account then belonged to; returns how many.
    pub fn adopt_team_shares(&self, domain: &str) -> anyhow::Result<usize> {
        let conn = self.conn.lock().unwrap();
        let mut adopted = 0;
        for table in ["shares", "workspace_shares"] {
            adopted += conn.execute(
                &format!(
                    "UPDATE {table} SET team_domain = ?1 WHERE team = 1 AND team_domain IS NULL"
                ),
                params![domain],
            )?;
        }
        Ok(adopted)
    }

    pub fn create_share(
        &self,
        id: &str,
        owner: &CommentAuthor,
        title: &str,
        reviewers: &[String],
        team_domain: Option<&str>,
        now: u64,
    ) -> anyhow::Result<ShareRow> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        anyhow::ensure!(
            !tx.prepare("SELECT 1 FROM share_accounts WHERE email=?1 AND blocked=1")?
                .exists([owner.email.to_lowercase()])?,
            "This account is blocked"
        );
        tx.execute(
            "INSERT INTO shares (id, owner_email, owner_name, title, created_at, team, team_domain) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![id, owner.email.to_lowercase(), owner.name, title, now as i64, team_domain.is_some(), team_domain],
        )?;
        Self::set_reviewers(&tx, id, reviewers)?;
        tx.commit()?;
        drop(conn);
        Ok(self.share(id)?.expect("just created"))
    }

    /// Makes a new share hold the markdown file `name` instead of a design.
    pub fn set_document(&self, id: &str, name: &str) -> anyhow::Result<()> {
        self.conn.lock().unwrap().execute(
            "UPDATE shares SET document = ?2 WHERE id = ?1",
            params![id, name],
        )?;
        Ok(())
    }

    fn set_reviewers(
        tx: &rusqlite::Transaction,
        id: &str,
        reviewers: &[String],
    ) -> rusqlite::Result<()> {
        tx.execute("DELETE FROM reviewers WHERE share_id = ?1", params![id])?;
        let mut position = 0;
        for email in reviewers {
            let email = email.trim().to_lowercase();
            if email.is_empty() {
                continue;
            }
            let inserted = tx.execute(
                "INSERT OR IGNORE INTO reviewers (share_id, email, position) VALUES (?1, ?2, ?3)",
                params![id, email, position],
            )?;
            position += inserted as i64;
        }
        Ok(())
    }

    pub fn share(&self, id: &str) -> anyhow::Result<Option<ShareRow>> {
        Self::share_in(&self.conn.lock().unwrap(), id)
    }

    fn share_in(conn: &Connection, id: &str) -> anyhow::Result<Option<ShareRow>> {
        let row = conn
            .query_row(
                &format!("SELECT {SHARE_COLUMNS} FROM shares WHERE id = ?1"),
                params![id],
                share_row,
            )
            .optional()?;
        let Some(mut share) = row else {
            return Ok(None);
        };
        share.reviewers = reviewers_of(conn, id)?;
        Ok(Some(share))
    }

    /// The live shares of others that someone may look at: named on them, or open to their team
    /// domain; the most recently changed first.
    pub fn shares_for(&self, who: &Identity) -> anyhow::Result<Vec<ShareRow>> {
        let email = who.email.trim().to_lowercase();
        let conn = self.conn.lock().unwrap();
        let mut statement = conn.prepare(&format!(
            "SELECT {SHARE_COLUMNS} FROM shares s WHERE s.stopped_at IS NULL AND s.owner_email != ?1 \
             AND (s.team_domain = ?2 OR EXISTS (SELECT 1 FROM reviewers r WHERE r.share_id = s.id AND r.email = ?1)) \
             ORDER BY COALESCE(s.last_push_at, s.created_at) DESC, s.created_at DESC"
        ))?;
        let mut shares: Vec<ShareRow> = statement
            .query_map(params![email, who.hd], share_row)?
            .collect::<Result<_, _>>()?;
        for share in &mut shares {
            share.reviewers = reviewers_of(&conn, &share.id)?;
        }
        Ok(shares)
    }

    /// Changes what is given: `team_domain` `Some(None)` closes the share to its team.
    pub fn update_share(
        &self,
        id: &str,
        title: Option<&str>,
        reviewers: Option<&[String]>,
        team_domain: Option<Option<&str>>,
    ) -> anyhow::Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        if let Some(title) = title {
            tx.execute(
                "UPDATE shares SET title = ?2 WHERE id = ?1",
                params![id, title],
            )?;
        }
        if let Some(team_domain) = team_domain {
            tx.execute(
                "UPDATE shares SET team = ?2, team_domain = ?3 WHERE id = ?1",
                params![id, team_domain.is_some(), team_domain],
            )?;
        }
        if let Some(reviewers) = reviewers {
            Self::set_reviewers(&tx, id, reviewers)?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn stop_share(&self, id: &str, now: u64) -> anyhow::Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        Self::stop_design_in(&tx, id, now)?;
        tx.commit()?;
        Ok(())
    }

    pub(super) fn stop_design_in(
        tx: &rusqlite::Transaction,
        id: &str,
        now: u64,
    ) -> anyhow::Result<()> {
        tx.execute(
            "UPDATE shares SET stopped_at = ?2 WHERE id = ?1 AND stopped_at IS NULL",
            params![id, now as i64],
        )?;
        tx.execute("DELETE FROM design_questions WHERE share_id = ?1", [id])?;

        Ok(())
    }

    /// What a share's files take on the disk now.
    pub fn set_bytes(&self, id: &str, bytes: u64) -> anyhow::Result<()> {
        self.conn.lock().unwrap().execute(
            "UPDATE shares SET bytes = ?2 WHERE id = ?1 AND bytes != ?2",
            params![id, bytes as i64],
        )?;
        Ok(())
    }

    /// Reconcile previews and any interrupted file replacements before applying the
    /// shared allowance. Without one only count previously uncounted shares.
    pub(crate) fn shares_to_count(&self) -> anyhow::Result<Vec<String>> {
        let conn = self.conn.lock().unwrap();
        let mut statement =
            conn.prepare("SELECT id FROM shares WHERE stopped_at IS NULL AND (bytes = 0 OR ?1)")?;
        let ids = statement
            .query_map([self.allowance.is_some()], |row| row.get(0))?
            .collect::<Result<_, _>>()?;
        Ok(ids)
    }

    /// What a share of either kind holds, in bytes.
    pub fn bytes(&self, id: &str) -> anyhow::Result<u64> {
        let bytes: i64 = self.conn.lock().unwrap().query_row(
            "SELECT COALESCE(SUM(bytes), 0) FROM (SELECT id, bytes+comment_bytes AS bytes FROM shares UNION ALL SELECT id, bytes+comment_bytes AS bytes FROM workspace_shares) WHERE id = ?1",
            params![id],
            |row| row.get(0),
        )?;
        Ok(bytes as u64)
    }

    /// An owner's open shares, of either kind: how many, and what they hold together.
    pub fn open_shares(&self, owner_email: &str) -> anyhow::Result<(u64, u64)> {
        let (shares, bytes): (i64, i64) = self.conn.lock().unwrap().query_row(
            "SELECT COUNT(*), COALESCE(SUM(bytes), 0) FROM ( \
             SELECT bytes+comment_bytes AS bytes FROM shares WHERE owner_email = ?1 AND stopped_at IS NULL UNION ALL \
             SELECT bytes+comment_bytes AS bytes FROM workspace_shares WHERE owner_email = ?1 AND stopped_at IS NULL)",
            params![owner_email.to_lowercase()],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        Ok((shares as u64, bytes as u64))
    }

    pub fn touch_push(&self, id: &str, now: u64) -> anyhow::Result<()> {
        self.conn.lock().unwrap().execute(
            "UPDATE shares SET last_push_at = ?2 WHERE id = ?1",
            params![id, now as i64],
        )?;
        Ok(())
    }

    /// The e-mails an owner named on earlier shares, most recent first, for the app to recall.
    pub fn past_reviewers(&self, owner_email: &str) -> anyhow::Result<Vec<String>> {
        let conn = self.conn.lock().unwrap();
        let mut statement = conn.prepare(
            "SELECT r.email FROM reviewers r JOIN shares s ON s.id = r.share_id \
             WHERE s.owner_email = ?1 ORDER BY s.created_at DESC, r.position",
        )?;
        let mut seen = std::collections::HashSet::new();
        let emails = statement
            .query_map(params![owner_email.to_lowercase()], |row| {
                row.get::<_, String>(0)
            })?
            .filter_map(|r| r.ok())
            .filter(|email| seen.insert(email.clone()))
            .collect();
        Ok(emails)
    }

    pub(crate) fn comment_bytes(&self, id: &str) -> anyhow::Result<u64> {
        Ok(self.conn.lock().unwrap().query_row(
            "SELECT comment_bytes FROM shares WHERE id=?1",
            [id],
            |row| row.get::<_, i64>(0).map(|size| size as u64),
        )?)
    }

    pub fn comments(&self, share_id: &str) -> anyhow::Result<Vec<DesignComment>> {
        let conn = self.conn.lock().unwrap();
        let mut statement =
            conn.prepare("SELECT json FROM comments WHERE share_id = ?1 ORDER BY seq")?;
        let comments = statement
            .query_map(params![share_id], |row| row.get::<_, String>(0))?
            .filter_map(|r| r.ok())
            .filter_map(|json| serde_json::from_str(&json).ok())
            .collect();
        Ok(comments)
    }

    fn only_resolution(
        tx: &rusqlite::Connection,
        share_id: &str,
        comment: &DesignComment,
    ) -> anyhow::Result<bool> {
        Ok(tx
            .query_row(
                "SELECT json FROM comments WHERE share_id=?1 AND id=?2",
                params![share_id, comment.id],
                |r| r.get::<_, String>(0),
            )
            .optional()?
            .and_then(|json| serde_json::from_str::<DesignComment>(&json).ok())
            .is_some_and(|mut old| {
                old.resolved = comment.resolved.clone();
                old == *comment
            }))
    }

    /// The daemon's whole list takes the place of the service's, in its order.
    pub fn replace_comments(
        &self,
        share_id: &str,
        comments: &[DesignComment],
    ) -> anyhow::Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let previous: i64 = tx.query_row(
            "SELECT comment_bytes FROM shares WHERE id=?1",
            [share_id],
            |row| row.get(0),
        )?;
        let count = tx.query_row(
            "SELECT count(*) FROM comments WHERE share_id=?1",
            [share_id],
            |row| row.get::<_, i64>(0),
        )? as usize;
        let previous = if comments.len() > count { 0 } else { previous };
        let mut resolutions = true;
        for comment in comments {
            if !Self::only_resolution(&tx, share_id, comment)? {
                resolutions = false;
                break;
            }
        }
        tx.execute(
            "DELETE FROM comments WHERE share_id = ?1",
            params![share_id],
        )?;
        for comment in comments {
            tx.execute(
                "INSERT INTO comments (share_id, id, json) VALUES (?1, ?2, ?3)",
                params![share_id, comment.id, serde_json::to_string(comment)?],
            )?;
        }

        if !resolutions {
            self.check_comments(&tx, share_id, "shares", previous)?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn upsert_comment(&self, share_id: &str, comment: &DesignComment) -> anyhow::Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let previous: i64 = tx.query_row(
            "SELECT comment_bytes FROM shares WHERE id=?1",
            [share_id],
            |row| row.get(0),
        )?;
        let resolution = Self::only_resolution(&tx, share_id, comment)?;
        tx.execute(
            "INSERT INTO comments (share_id, id, json) VALUES (?1, ?2, ?3) \
             ON CONFLICT (share_id, id) DO UPDATE SET json = excluded.json",
            params![share_id, comment.id, serde_json::to_string(comment)?],
        )?;
        if !resolution {
            self.check_comments(&tx, share_id, "shares", previous)?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn delete_comments(&self, share_id: &str, ids: &[String]) -> anyhow::Result<()> {
        let conn = self.conn.lock().unwrap();
        for id in ids {
            conn.execute(
                "DELETE FROM comments WHERE share_id = ?1 AND id = ?2",
                params![share_id, id],
            )?;
        }
        Ok(())
    }
}

const SHARE_COLUMNS: &str = "id, owner_email, owner_name, title, created_at, stopped_at, last_push_at, team_domain, document";

/// A row of `SHARE_COLUMNS`, its reviewers still to read.
fn share_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ShareRow> {
    Ok(ShareRow {
        id: row.get(0)?,
        owner: CommentAuthor {
            email: row.get(1)?,
            name: row.get(2)?,
        },
        title: row.get(3)?,
        created_at: row.get::<_, i64>(4)? as u64,
        stopped_at: row.get::<_, Option<i64>>(5)?.map(|v| v as u64),
        last_push_at: row.get::<_, Option<i64>>(6)?.map(|v| v as u64),
        reviewers: Vec::new(),
        team_domain: row.get(7)?,
        document: row.get(8)?,
    })
}

fn reviewers_of(conn: &Connection, share_id: &str) -> rusqlite::Result<Vec<String>> {
    let mut statement =
        conn.prepare("SELECT email FROM reviewers WHERE share_id = ?1 ORDER BY position")?;
    statement
        .query_map(params![share_id], |row| row.get(0))?
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn carol() -> CommentAuthor {
        CommentAuthor {
            name: "Carol".into(),
            email: "Carol@example.com".into(),
        }
    }

    /// Someone signed in with a Google account of `hd`, or none.
    fn who(email: &str, hd: Option<&str>) -> Identity {
        Identity::new(email, None).in_workspace(hd)
    }

    fn comment(id: &str, text: &str) -> DesignComment {
        DesignComment {
            id: id.into(),
            screen: "a.html".into(),
            quote: None,
            pin: None,
            author: carol(),
            at: 1,
            text: text.into(),
            reply_to: None,
            resolved: None,
            sent: None,
            mentions: Vec::new(),
        }
    }

    #[test]
    fn a_share_keeps_its_reviewers_lowercase_in_order_and_once() {
        let store = Store::open_in_memory().unwrap();
        let share = store
            .create_share(
                "s1",
                &carol(),
                "CTA",
                &[
                    "Alice@example.com".into(),
                    " ".into(),
                    "bob@example.com".into(),
                    "alice@example.com".into(),
                ],
                None,
                10,
            )
            .unwrap();
        assert_eq!(share.owner.email, "carol@example.com");
        assert_eq!(share.reviewers, ["alice@example.com", "bob@example.com"]);
        assert!(share.can_view(&who("ALICE@example.com", None)));
        assert!(share.can_view(&who("carol@example.com", None)));
        assert!(!share.can_view(&who("dave@example.com", Some("example.com"))));
        store
            .update_share(
                "s1",
                Some("CTA v2"),
                Some(&["dave@example.com".into()]),
                None,
            )
            .unwrap();
        let share = store.share("s1").unwrap().unwrap();
        assert_eq!(
            (share.title.as_str(), share.reviewers.as_slice()),
            ("CTA v2", &["dave@example.com".to_string()][..])
        );
        store.stop_share("s1", 20).unwrap();
        let share = store.share("s1").unwrap().unwrap();
        assert!(share.stopped() && !share.can_view(&who("dave@example.com", None)));
        assert_eq!(store.share("nope").unwrap(), None);
    }

    #[test]
    fn past_reviewers_are_recalled_most_recent_first_without_repeats() {
        let store = Store::open_in_memory().unwrap();
        store
            .create_share("s1", &carol(), "a", &["alice@example.com".into()], None, 1)
            .unwrap();
        store
            .create_share(
                "s2",
                &carol(),
                "b",
                &["bob@example.com".into(), "alice@example.com".into()],
                None,
                2,
            )
            .unwrap();
        assert_eq!(
            store.past_reviewers("carol@example.com").unwrap(),
            ["bob@example.com", "alice@example.com"]
        );
        assert!(
            store
                .past_reviewers("alice@example.com")
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn comments_can_shrink_above_a_lowered_allowance() {
        let mut store = Store::open_in_memory().unwrap();
        store
            .create_share("ab", &carol(), "a", &[], None, 1)
            .unwrap();
        store.upsert_comment("ab", &comment("c", "longer")).unwrap();
        store.allowance = Some(Allowance {
            bytes: 1,
            member_domain: None,
        });
        store.upsert_comment("ab", &comment("c", "less")).unwrap();
        assert!(
            store
                .upsert_comment("ab", &comment("c", "long again"))
                .is_err()
        );
        assert_eq!(store.comments("ab").unwrap()[0].text, "less");
    }

    #[test]
    fn storage_rechecks_growth_at_commit_and_accepts_reductions() {
        let mut store = Store::open_in_memory().unwrap();
        let owner = carol();
        store
            .create_share("ab", &owner, "title", &[], None, 1)
            .unwrap();
        store.allowance = Some(Allowance {
            bytes: 1,
            member_domain: None,
        });
        let file = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(file.path(), b"1234").unwrap();
        store.set_bytes("ab", 4).unwrap();
        let set = |size| {
            store.change_file(
                "ab",
                &owner.email,
                Some(file.path().into()),
                size,
                || Ok(()),
            )
        };
        assert!(set(5).is_err());
        assert_eq!(store.bytes("ab").unwrap(), 4);
        set(3).unwrap();
        assert_eq!(store.bytes("ab").unwrap(), 3);
    }

    #[test]
    fn removal_clears_the_hosted_copy() {
        let dir = tempfile::tempdir().unwrap();
        let files = crate::files::Files::new(dir.path());
        let store = Store::open_in_memory().unwrap();
        store
            .create_share("ab", &carol(), "a", &[], None, 1)
            .unwrap();
        store.upsert_comment("ab", &comment("c", "first")).unwrap();
        files.write("ab", "page", b"x").unwrap();
        store
            .conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO mentions VALUES ('m','ab','c','c','test@example.org',1,NULL)",
                [],
            )
            .unwrap();
        store
            .moderate(&files, Command::Remove { id: "ab".into() })
            .unwrap();
        assert_eq!(files.bytes("ab"), 0);
        assert!(
            store
                .replace_comments("ab", &[comment("c", "late")])
                .is_err()
        );
        assert!(store.comments("ab").unwrap().is_empty());
        assert!(
            !store
                .conn
                .lock()
                .unwrap()
                .prepare("SELECT 1 FROM mentions")
                .unwrap()
                .exists([])
                .unwrap()
        );
        assert!(
            store
                .change_file("ab", &carol().email, None, 5, || Ok(()))
                .is_err()
        );
    }

    #[test]
    fn larger_team_discussions_can_still_be_resolved_and_shortened() {
        let mut store = Store::open_in_memory().unwrap();
        store.member_domain = Some("example.com".into());
        let mut owner = carol();
        owner.email = "carol@example.com".into();
        store
            .verified_domain(&owner.email, Some("example.com"))
            .unwrap();
        store.create_share("ab", &owner, "a", &[], None, 1).unwrap();
        let rows = (0..501)
            .map(|i| comment(&i.to_string(), "long text"))
            .collect::<Vec<_>>();
        store.replace_comments("ab", &rows).unwrap();
        store.member_domain = None;
        assert!(store.upsert_comment("ab", &comment("new", "test")).is_err());
        let mut resolved = rows[0].clone();
        resolved.resolved = Some(chauffeur_protocol::client::CommentResolved {
            by: "agent".into(),
            at: 42,
        });
        store.upsert_comment("ab", &resolved).unwrap();
        let mut synced = rows;
        synced[1].resolved = resolved.resolved.clone();
        synced[0] = resolved;
        store.replace_comments("ab", &synced).unwrap();
        for row in &mut synced {
            row.text = "a".into();
        }
        synced.push(comment("extra", "b"));
        assert!(store.replace_comments("ab", &synced).is_err());
        store.upsert_comment("ab", &comment("1", "less")).unwrap();
        store.delete_comments("ab", &["2".into()]).unwrap();
        assert_eq!(store.comments("ab").unwrap().len(), 500);
    }

    #[test]
    fn comment_limits_include_replacements() {
        let store = Store::open_in_memory().unwrap();
        store
            .create_share("s1", &carol(), "a", &[], None, 1)
            .unwrap();
        let comments = (0..500)
            .map(|i| comment(&i.to_string(), "note"))
            .collect::<Vec<_>>();
        store.replace_comments("s1", &comments).unwrap();
        assert!(
            store
                .upsert_comment("s1", &comment("extra", "note"))
                .is_err()
        );
        assert_eq!(store.comments("s1").unwrap().len(), 500);
    }

    #[test]
    fn comments_are_replaced_whole_by_the_daemon_and_changed_one_by_one_by_reviewers() {
        let store = Store::open_in_memory().unwrap();
        store
            .create_share("s1", &carol(), "a", &[], None, 1)
            .unwrap();
        store
            .replace_comments("s1", &[comment("c2", "second"), comment("c1", "first")])
            .unwrap();
        assert_eq!(
            store
                .comments("s1")
                .unwrap()
                .iter()
                .map(|c| c.id.as_str())
                .collect::<Vec<_>>(),
            ["c2", "c1"]
        );
        store
            .upsert_comment("s1", &comment("c1", "edited"))
            .unwrap();
        store.upsert_comment("s1", &comment("c3", "third")).unwrap();
        assert!(store.bytes("s1").unwrap() > 10);
        let comments = store.comments("s1").unwrap();
        assert_eq!(
            comments.iter().map(|c| c.text.as_str()).collect::<Vec<_>>(),
            ["second", "edited", "third"]
        );
        store
            .delete_comments("s1", &["c2".into(), "c3".into()])
            .unwrap();
        assert_eq!(store.comments("s1").unwrap().len(), 1);
        store.replace_comments("s1", &[]).unwrap();
        assert!(store.comments("s1").unwrap().is_empty());
    }

    #[test]
    fn a_team_share_opens_to_accounts_of_its_team_domain_and_lists_beside_those_naming_them() {
        let store = Store::open_in_memory().unwrap();
        let alice = CommentAuthor {
            name: "Alice".into(),
            email: "alice@example.com".into(),
        };
        store
            .create_share("named", &carol(), "a", &["bob@example.com".into()], None, 1)
            .unwrap();
        store
            .create_share("team", &alice, "b", &[], Some("example.com"), 2)
            .unwrap();
        store
            .create_share(
                "private",
                &alice,
                "c",
                &["dave@example.com".into()],
                None,
                3,
            )
            .unwrap();
        store
            .create_share(
                "mine",
                &CommentAuthor {
                    name: "Bob".into(),
                    email: "bob@example.com".into(),
                },
                "d",
                &[],
                Some("example.com"),
                4,
            )
            .unwrap();
        store
            .create_share("stopped", &alice, "e", &[], Some("example.com"), 5)
            .unwrap();
        store.stop_share("stopped", 6).unwrap();
        store
            .create_share("other", &alice, "f", &[], Some("other.com"), 7)
            .unwrap();
        store.touch_push("named", 10).unwrap();

        let bob = who("bob@example.com", Some("example.com"));
        let team = store.share("team").unwrap().unwrap();
        assert!(team.can_view(&bob));
        // The same address without its Workspace's word (a sign-in link, a personal account)
        // is not of the team.
        assert!(!team.can_view(&who("bob@example.com", None)));
        assert!(!team.can_view(&who("eve@other.com", Some("other.com"))));
        assert!(!store.share("private").unwrap().unwrap().can_view(&bob));
        // Others' live shares only, the most recently changed first.
        let listed: Vec<String> = store
            .shares_for(&who("Bob@example.com", Some("example.com")))
            .unwrap()
            .into_iter()
            .map(|s| s.id)
            .collect();
        assert_eq!(listed, ["named", "team"]);
        assert_eq!(
            store
                .shares_for(&who("bob@example.com", None))
                .unwrap()
                .len(),
            1
        );

        store.update_share("team", None, None, Some(None)).unwrap();
        let team = store.share("team").unwrap().unwrap();
        assert!(team.team_domain.is_none() && !team.can_view(&bob));
        assert_eq!(store.shares_for(&bob).unwrap().len(), 1);
    }

    #[test]
    fn a_guest_of_the_team_is_found_by_their_invitations_without_reading_every_share() {
        let store = Store::open_in_memory().unwrap();
        store
            .verified_domain("carol@example.com", Some("example.com"))
            .unwrap();
        let dan = CommentAuthor {
            name: "Dan".into(),
            email: "dan@gmail.com".into(),
        };
        for (id, owner, named) in [
            ("s1", &carol(), "alice@client.org"),
            ("s2", &dan, "eve@client.org"),
        ] {
            store
                .create_share(id, owner, "a", &[named.into()], None, 1)
                .unwrap();
        }
        let bob = chauffeur_protocol::workspace_share::Guest {
            email: "bob@client.org".into(),
            role: chauffeur_protocol::workspace_share::GuestRole::Viewer,
        };
        store
            .create_workspace_share("w1", &carol(), "b", &[bob], None, 1)
            .unwrap();
        let guest = |email: &str| store.invited_by_member(email, "example.com").unwrap();
        assert!(guest("alice@client.org") && guest("bob@client.org"));
        assert!(!guest("eve@client.org") && !guest("dan@gmail.com"));
        store.stop_share("s1", 2).unwrap();
        assert!(!guest("alice@client.org"));

        let conn = store.conn.lock().unwrap();
        let plan: Vec<String> = conn
            .prepare(&format!("EXPLAIN QUERY PLAN {INVITED_BY_MEMBER}"))
            .unwrap()
            .query_map(params!["", ""], |row| row.get(3))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert!(!plan.iter().any(|step| step.contains("SCAN")), "{plan:?}");
    }

    #[test]
    fn a_base_from_before_team_domains_gives_its_team_shares_the_domain_adopted() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE shares (id TEXT PRIMARY KEY, owner_email TEXT NOT NULL, owner_name TEXT NOT NULL, \
             title TEXT NOT NULL, created_at INTEGER NOT NULL, stopped_at INTEGER, last_push_at INTEGER); \
             INSERT INTO shares (id, owner_email, owner_name, title, created_at) VALUES ('s1', 'carol@example.com', 'Carol', 'a', 1);",
        )
        .unwrap();
        let store = Store::with(conn).unwrap();
        assert!(store.share("s1").unwrap().unwrap().team_domain.is_none());
        store
            .conn
            .lock()
            .unwrap()
            .execute_batch(
                "INSERT INTO shares (id, owner_email, owner_name, title, created_at, team) VALUES ('s2', 'carol@example.com', 'Carol', 'b', 2, 1); \
                 INSERT INTO workspace_shares (id, owner_email, owner_name, title, created_at, team) VALUES ('w1', 'carol@example.com', 'Carol', 'c', 3, 1);",
            )
            .unwrap();
        assert_eq!(store.adopt_team_shares("example.com").unwrap(), 2);
        assert_eq!(
            store.share("s2").unwrap().unwrap().team_domain.as_deref(),
            Some("example.com")
        );
        assert_eq!(
            store
                .workspace_share("w1")
                .unwrap()
                .unwrap()
                .team_domain
                .as_deref(),
            Some("example.com")
        );
        assert!(store.share("s1").unwrap().unwrap().team_domain.is_none());
        // Closed since, a share is not adopted again at the next start.
        store.update_share("s2", None, None, Some(None)).unwrap();
        assert_eq!(store.adopt_team_shares("example.com").unwrap(), 0);
    }

    #[test]
    fn a_base_from_before_members_were_known_has_those_who_opened_a_share_to_their_team() {
        let dir = tempfile::tempdir().unwrap();
        let open = || Store::open(&dir.path().join("shares.sqlite")).unwrap();
        let store = open();
        let owner = |name: &str| CommentAuthor {
            name: name.into(),
            email: format!("{name}@example.com"),
        };
        let team = Some("example.com");
        store
            .create_share("s1", &owner("ann"), "a", &[], team, 1)
            .unwrap();
        store
            .create_share("s2", &owner("ben"), "b", &[], None, 1)
            .unwrap();
        store
            .create_workspace_share("w1", &owner("cleo"), "c", &[], team, 1)
            .unwrap();
        let members = |store: &Store| {
            ["ann", "ben", "cleo"].map(|name| {
                let email = owner(name).email;
                store.member(&email, "example.com").unwrap()
            })
        };
        let sql = "DROP TABLE verified_domains";
        store.conn.lock().unwrap().execute_batch(sql).unwrap();
        drop(store);
        let store = open();
        assert_eq!(members(&store), [true, false, true]);
        // From then on, only what an account signs in with counts.
        store.verified_domain("ann@example.com", None).unwrap();
        drop(store);
        assert_eq!(members(&open()), [false, false, true]);
    }
}
