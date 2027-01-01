//! The shared allowance measures the same content as the per-account limit.
use super::Store;
use crate::{Reject, internal};
use axum::http::StatusCode;
use rusqlite::{Connection, TransactionBehavior, params};

pub(crate) const FULL: &str =
    "The service's shared storage is full, so stop an unused share or try again later.";

#[derive(Debug)]
pub(crate) struct StorageFull;
impl std::fmt::Display for StorageFull {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(FULL)
    }
}
impl std::error::Error for StorageFull {}

pub(crate) struct Allowance {
    pub bytes: u64,
    pub member_domain: Option<String>,
}

impl Allowance {
    fn used(&self, conn: &Connection, owner: &str) -> rusqlite::Result<u64> {
        if conn
            .prepare("SELECT 1 FROM verified_domains WHERE email=?1 AND domain=?2")?
            .exists(params![owner, self.member_domain])?
        {
            return Ok(0);
        }
        conn.query_row(
            "SELECT COALESCE(SUM(bytes),0) FROM (
             SELECT owner_email,bytes+comment_bytes AS bytes FROM shares WHERE stopped_at IS NULL UNION ALL
             SELECT owner_email,bytes+comment_bytes AS bytes FROM workspace_shares WHERE stopped_at IS NULL)
             WHERE owner_email NOT IN (SELECT email FROM verified_domains WHERE domain=?1)",
            [&self.member_domain],
            |row| Ok(row.get::<_, i64>(0)? as u64),
        )
    }
}

impl Store {
    pub(super) fn check_comments(
        &self,
        conn: &Connection,
        id: &str,
        table: &str,
        previous: i64,
    ) -> anyhow::Result<()> {
        let comments = if table == "shares" {
            "comments"
        } else {
            "workspace_comments"
        };
        let sql = format!(
            "SELECT owner_email,comment_bytes,(SELECT count(*) FROM {comments} WHERE share_id=?1)
                        FROM {table} WHERE id=?1 AND stopped_at IS NULL"
        );
        let (owner, bytes, count): (String, i64, i64) = conn.query_row(&sql, [id], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })?;
        if bytes <= previous {
            return Ok(());
        }
        let member = conn
            .prepare("SELECT 1 FROM verified_domains WHERE email=?1 AND domain=?2")?
            .exists(params![owner, self.member_domain])?;
        let (items, mb) = if member { (5000, 16) } else { (500, 4) };
        anyhow::ensure!(
            count <= items && bytes <= mb * crate::MB as i64,
            "This share has reached its comment limit"
        );
        if bytes > previous
            && let Some(limit) = &self.allowance
            && limit.used(conn, &owner)? > limit.bytes
        {
            anyhow::bail!(StorageFull)
        }
        Ok(())
    }

    pub(crate) fn outside_full(&self, owner: &str) -> anyhow::Result<bool> {
        let Some(limit) = &self.allowance else {
            return Ok(false);
        };
        Ok(limit.used(&self.conn.lock().unwrap(), owner)? >= limit.bytes)
    }

    pub(crate) fn lacks_room(&self, owner: &str, growth: u64) -> anyhow::Result<bool> {
        let Some(limit) = &self.allowance else {
            return Ok(false);
        };
        let conn = self.conn.lock().unwrap();
        if conn
            .prepare("SELECT 1 FROM verified_domains WHERE email=?1 AND domain=?2")?
            .exists(params![owner, limit.member_domain])?
        {
            return Ok(false);
        }
        Ok(growth > 0 && limit.used(&conn, owner)?.saturating_add(growth) > limit.bytes)
    }

    pub(super) fn workspace_size(conn: &Connection, id: &str) -> rusqlite::Result<i64> {
        conn.query_row(
            "SELECT bytes FROM workspace_shares WHERE id=?1",
            [id],
            |row| row.get(0),
        )
    }

    /// Check the final size in the writer's transaction. Replacement, deduplication and
    /// deletions have already been counted by the workspace triggers.
    pub(super) fn check_workspace(
        &self,
        conn: &Connection,
        id: &str,
        before: i64,
    ) -> anyhow::Result<()> {
        if self.allowance.is_some()
            && Self::workspace_size(conn, id)? > before
            && self.workspace_over_limit(conn, id, 0)?
        {
            anyhow::bail!(StorageFull)
        }
        Ok(())
    }

    pub(super) fn workspace_over_limit(
        &self,
        conn: &Connection,
        id: &str,
        extra: u64,
    ) -> anyhow::Result<bool> {
        let Some(limit) = &self.allowance else {
            return Ok(false);
        };
        let owner: String = conn.query_row(
            "SELECT owner_email FROM workspace_shares WHERE id=?1 AND stopped_at IS NULL",
            [id],
            |row| row.get(0),
        )?;
        Ok(limit.used(conn, &owner)?.saturating_add(extra) > limit.bytes)
    }

    /// Hold the writer lock from measuring the old file to accounting for the new one.
    /// The file is atomically replaced only after the new total fits.
    pub(crate) fn change_file(
        &self,
        id: &str,
        owner: &str,
        path: Option<std::path::PathBuf>,
        size: u64,
        write: impl FnOnce() -> Result<(), String>,
    ) -> Result<(), Reject> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(internal)?;
        let old = path
            .and_then(|path| path.metadata().ok())
            .map_or(0, |m| m.len());
        let changed = tx
            .execute(
                "UPDATE shares SET bytes=MAX(0,bytes-?2)+?3 WHERE id=?1 AND stopped_at IS NULL",
                params![id, old as i64, size as i64],
            )
            .map_err(internal)?;
        if changed == 0 {
            return Err(Reject(StatusCode::GONE, "This share was stopped".into()));
        }
        if size > old
            && let Some(limit) = &self.allowance
            && limit.used(&tx, owner).map_err(internal)? > limit.bytes
        {
            return Err(Reject(StatusCode::INSUFFICIENT_STORAGE, FULL.into()));
        }
        write().map_err(|why| Reject(StatusCode::BAD_REQUEST, why))?;
        tx.commit().map_err(internal)
    }
}
