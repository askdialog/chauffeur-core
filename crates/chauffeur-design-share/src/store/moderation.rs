//! Reports stay outside the hosted copy and the owner's synchronization streams.
use super::Store;
use crate::{files::Files, mail, now_ms};
use anyhow::ensure;
use rusqlite::{OptionalExtension, TransactionBehavior, params};

pub(super) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS revoked_sessions(id TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS verified_domains(email TEXT PRIMARY KEY, domain TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS share_accounts (
    email TEXT PRIMARY KEY,
    generation INTEGER NOT NULL,
    blocked INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS removals (share_id TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS report_mail(share_id TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS reports (
    id INTEGER PRIMARY KEY,
    share_id TEXT NOT NULL,
    reporter TEXT NOT NULL,
    reason TEXT NOT NULL,
    note TEXT NOT NULL,
    at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS reports_by_reader ON reports(reporter, at);
";

#[derive(clap::Subcommand)]
pub enum Command {
    /// List reports, newest first, as JSON lines.
    Reports,
    /// Permanently stop a design, document or workspace by ID.
    Remove { id: String },
    /// End the account's sessions and shares and deny access.
    Block { email: String },
    /// Allow a new sign-in, leaving old sessions and shares closed.
    Unblock { email: String },
}

impl Store {
    pub(crate) fn verified_domain(&self, email: &str, domain: Option<&str>) -> anyhow::Result<()> {
        let conn = self.conn.lock().unwrap();
        if let Some(domain) = domain {
            conn.execute("INSERT INTO verified_domains VALUES(?1,?2) ON CONFLICT(email) DO UPDATE SET domain=excluded.domain WHERE domain!=excluded.domain",params![email,domain])?;
        } else {
            conn.execute("DELETE FROM verified_domains WHERE email=?1", [email])?;
        }
        Ok(())
    }

    pub(crate) fn member(&self, email: &str, domain: &str) -> rusqlite::Result<bool> {
        self.conn
            .lock()
            .unwrap()
            .prepare("SELECT 1 FROM verified_domains WHERE email=?1 AND domain=?2")?
            .exists(params![email, domain])
    }

    pub(crate) fn account(&self, email: &str) -> anyhow::Result<(u64, bool)> {
        Ok(self
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT generation, blocked FROM share_accounts WHERE email=?1",
                [email],
                |r| Ok((r.get::<_, i64>(0)? as u64, r.get(1)?)),
            )
            .optional()?
            .unwrap_or_default())
    }

    pub(crate) fn revoked(&self, id: Option<&str>) -> rusqlite::Result<bool> {
        let Some(id) = id else { return Ok(false) };
        self.conn
            .lock()
            .unwrap()
            .prepare("SELECT 1 FROM revoked_sessions WHERE id=?1")?
            .exists([id])
    }

    pub(crate) fn sign_out(&self, identity: &crate::Identity) -> anyhow::Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute(
            "DELETE FROM revoked_sessions WHERE at<?1",
            [(now_ms().saturating_sub(31 * crate::DAY_MS)) as i64],
        )?;
        tx.execute(
            "INSERT OR IGNORE INTO revoked_sessions VALUES (?1,?2)",
            params![identity.session, now_ms() as i64],
        )?;
        tx.execute(
            "DELETE FROM sign_in_links WHERE email=?1",
            [&identity.email],
        )?;
        Ok(tx.commit()?)
    }

    pub(crate) fn removed(&self, id: &str) -> anyhow::Result<bool> {
        Ok(self
            .conn
            .lock()
            .unwrap()
            .prepare("SELECT 1 FROM removals WHERE share_id=?1")?
            .exists([id])?)
    }

    pub(crate) fn data_version(&self) -> anyhow::Result<i64> {
        Ok(self
            .conn
            .lock()
            .unwrap()
            .query_row("PRAGMA data_version", [], |row| row.get(0))?)
    }

    pub(crate) fn prune_reports(&self, now: u64) -> anyhow::Result<()> {
        self.conn.lock().unwrap().execute(
            "DELETE FROM reports WHERE at<=?1",
            [now.saturating_sub(365 * crate::DAY_MS) as i64],
        )?;
        Ok(())
    }

    pub(crate) fn notify_report(&self, id: &str, now: u64) -> anyhow::Result<bool> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM report_mail WHERE at<=?1",
            [now.saturating_sub(crate::DAY_MS) as i64],
        )?;
        Ok(conn.execute("INSERT OR IGNORE INTO report_mail SELECT ?1,?2 WHERE (SELECT count(*) FROM report_mail)<50",params![id,now as i64])?==1)
    }

    pub(crate) fn report(
        &self,
        id: &str,
        email: &str,
        reason: &str,
        note: &str,
        now: u64,
    ) -> anyhow::Result<Option<i64>> {
        let conn = self.conn.lock().unwrap();
        let added = conn.execute(
            "INSERT INTO reports(share_id,reporter,reason,note,at)
             SELECT ?1,?2,?3,?4,?5 WHERE
             (SELECT COUNT(*) FROM reports WHERE reporter=?2 AND at>?6)<5",
            params![
                id,
                email,
                reason,
                note,
                now as i64,
                now.saturating_sub(crate::DAY_MS) as i64
            ],
        )?;
        Ok((added == 1).then(|| conn.last_insert_rowid()))
    }

    pub fn moderate(&self, files: &Files, command: Command) -> anyhow::Result<()> {
        self.prune_reports(now_ms())?;
        let mut conn = self.conn.lock().unwrap();
        let behavior = if matches!(command, Command::Reports) {
            TransactionBehavior::Deferred
        } else {
            TransactionBehavior::Immediate
        };
        let tx = conn.transaction_with_behavior(behavior)?;
        let mut target = None;
        let mut owner = None;
        match command {
            Command::Reports => {
                let mut stmt = tx.prepare(
                    "SELECT r.id, r.at, r.share_id, COALESCE(s.owner_email,w.owner_email), r.reporter, r.reason, r.note
                     FROM reports r LEFT JOIN shares s ON s.id=r.share_id
                     LEFT JOIN workspace_shares w ON w.id=r.share_id ORDER BY r.id DESC")?;
                let mut rows = stmt.query([])?;
                while let Some(row) = rows.next()? {
                    println!(
                        "{}",
                        terminal_line(serde_json::json!({
                            "id":row.get::<_,i64>(0)?, "at_ms":row.get::<_,i64>(1)?,
                            "share":row.get::<_,String>(2)?, "owner":row.get::<_,Option<String>>(3)?,
                            "reporter":row.get::<_,String>(4)?, "reason":row.get::<_,String>(5)?,
                            "note":row.get::<_,String>(6)?
                        }))
                    );
                }
                return Ok(());
            }
            Command::Remove { id } => target = Some(id),
            Command::Unblock { email } => {
                let email = email.trim().to_lowercase();
                ensure!(
                    tx.execute(
                        "UPDATE share_accounts SET blocked=0 WHERE email=?1 AND blocked=1",
                        [email]
                    )? == 1,
                    "No blocked account for this address"
                );
                return Ok(tx.commit()?);
            }
            Command::Block { email } => {
                let email = email.trim().to_lowercase();
                ensure!(mail::is_address(&email), "Enter one email address");
                tx.execute(
                    "INSERT INTO share_accounts VALUES (?1,1,1)
                    ON CONFLICT(email) DO UPDATE SET generation=generation+1, blocked=1",
                    [&email],
                )?;
                tx.execute("DELETE FROM sign_in_links WHERE email=?1", [&email])?;
                owner = Some(email);
            }
        }
        let ids = tx.prepare(
            "SELECT id,0 FROM shares WHERE stopped_at IS NULL AND (id=?1 OR owner_email=?2)
             UNION ALL SELECT id,1 FROM workspace_shares WHERE stopped_at IS NULL AND (id=?1 OR owner_email=?2)")?
             .query_map(params![target, owner], |r| Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?)))?
             .collect::<Result<Vec<_>,_>>()?;
        ensure!(
            target.is_none() || !ids.is_empty(),
            "No open share with this ID"
        );
        let now = now_ms();
        for (id, workspace) in &ids {
            tx.execute(
                "INSERT INTO removals VALUES (?1,?2)",
                params![id, now as i64],
            )?;
            if *workspace {
                Self::stop_workspace_in(&tx, id, now)?;
                tx.execute("DELETE FROM workspace_mentions WHERE share_id=?1", [id])?;
            } else {
                Self::stop_design_in(&tx, id, now)?;
                tx.execute("DELETE FROM mentions WHERE share_id=?1", [id])?;
                tx.execute("DELETE FROM comments WHERE share_id=?1", [id])?;
            }
            tx.execute("DELETE FROM pending_digests WHERE share_id=?1", [id])?;
        }
        tx.commit()?;
        for (id, workspace) in ids {
            if !workspace {
                files.remove_all(&id);
            }
        }
        Ok(())
    }
}

fn terminal_line(value: serde_json::Value) -> String {
    use std::fmt::Write;
    let mut out = String::new();
    for c in value.to_string().chars() {
        if c.is_control()
            || matches!(c,'\u{2028}'..='\u{202e}'|'\u{2066}'..='\u{2069}'|'\u{200e}'|'\u{200f}'|'\u{061c}')
        {
            write!(out, "\\u{:04x}", c as u32).unwrap();
        } else {
            out.push(c)
        }
    }
    out
}

#[test]
fn report_mail_and_retention_have_separate_windows() {
    let store = Store::open_in_memory().unwrap();
    let now = now_ms();
    for i in 0..50 {
        assert!(store.notify_report(&i.to_string(), now).unwrap());
    }
    assert!(!store.notify_report("next", now).unwrap());
    assert!(store.notify_report("next", now + crate::DAY_MS).unwrap());
    store.report("x", "reader", "spam", "", now).unwrap();
    store.prune_reports(now + 365 * crate::DAY_MS).unwrap();
    assert!(
        !store
            .conn
            .lock()
            .unwrap()
            .prepare("SELECT 1 FROM reports")
            .unwrap()
            .exists([])
            .unwrap()
    );
}
