//! What the user put off in the Inbox (docs/adr/inbox.md), kept until it comes back and told to
//! every client. What an item is stays the clients' business: a key is only compared.

use std::sync::Mutex;

use chauffeur_protocol::events::RegistryEvent;
use chauffeur_protocol::inbox::{InboxLater, InboxLaterResult, InboxSetLaterParams};
use chrono::{DateTime, Duration, Utc};

use crate::{Daemon, Error, Result};

const STORED: &str = "inbox.later";
const KEY_MAX: usize = 300;
const DAYS_MAX: i64 = 31;
const ENTRIES_MAX: usize = 500;
/// A change reads what is stored and writes it back.
static CHANGING: Mutex<()> = Mutex::new(());

pub fn later(d: &Daemon, now: DateTime<Utc>) -> Result<InboxLaterResult> {
    let mut later: Vec<InboxLater> = d
        .store
        .kv_get(STORED)?
        .and_then(|stored| serde_json::from_str(&stored).ok())
        .unwrap_or_default();
    later.retain(|entry| moment(&entry.until).is_ok_and(|until| until > now));
    Ok(InboxLaterResult { later })
}

pub fn set_later(
    d: &Daemon,
    params: InboxSetLaterParams,
    now: DateTime<Utc>,
) -> Result<InboxLaterResult> {
    if params.key.is_empty() || params.key.chars().count() > KEY_MAX {
        return Err(Error::BadRequest("not an item of the Inbox".into()));
    }
    params.at.as_deref().map(moment).transpose()?;
    if let Some(until) = &params.until {
        let until = moment(until)?;
        if until <= now || until > now + Duration::days(DAYS_MAX) {
            return Err(Error::BadRequest(format!(
                "an item is put off for {DAYS_MAX} days at most"
            )));
        }
    }
    let _changing = CHANGING.lock().unwrap();
    let mut result = later(d, now)?;
    result.later.retain(|entry| entry.key != params.key);
    if let Some(until) = params.until {
        result.later.push(InboxLater {
            key: params.key,
            at: params.at,
            until,
        });
    }
    let extra = result.later.len().saturating_sub(ENTRIES_MAX);
    result.later.drain(..extra);
    let stored = serde_json::to_string(&result.later).map_err(anyhow::Error::from)?;
    d.store.kv_set(STORED, &stored)?;
    d.events.registry(RegistryEvent::InboxLaterChanged {
        later: result.later.clone(),
    });
    Ok(result)
}

fn moment(text: &str) -> Result<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(text)
        .map(|date| date.with_timezone(&Utc))
        .map_err(|_| Error::BadRequest(format!("{text} is not a date and time")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn daemon(dir: &std::path::Path) -> std::sync::Arc<Daemon> {
        let paths =
            crate::paths::Paths::new(dir.join("home"), dir.join("workspaces"), dir.join("repos"));
        paths.ensure().unwrap();
        std::fs::write(&paths.settings, "linear_enabled = false\n").unwrap();
        Daemon::open(paths).unwrap()
    }

    fn put_off(key: &str, until: Option<&str>) -> InboxSetLaterParams {
        InboxSetLaterParams {
            key: key.into(),
            at: Some("2026-12-27T14:00:00.000Z".into()),
            until: until.map(Into::into),
        }
    }

    #[tokio::test]
    async fn an_item_put_off_is_kept_until_it_comes_back() {
        let dir = tempfile::tempdir().unwrap();
        let d = daemon(dir.path());
        let now: DateTime<Utc> = "2026-12-27T15:00:00Z".parse().unwrap();
        let keys = |at: DateTime<Utc>| -> Vec<String> {
            later(&d, at)
                .unwrap()
                .later
                .into_iter()
                .map(|entry| entry.key)
                .collect()
        };

        set_later(&d, put_off("finished:a", Some("2026-12-28T08:00:00Z")), now).unwrap();
        set_later(&d, put_off("request:b", Some("2026-12-28T09:00:00Z")), now).unwrap();
        assert_eq!(keys(now), ["finished:a", "request:b"]);

        // Put off again, it is there once, with its new moment.
        set_later(&d, put_off("finished:a", Some("2026-12-29T08:00:00Z")), now).unwrap();
        assert_eq!(keys(now), ["request:b", "finished:a"]);
        assert_eq!(
            keys("2026-12-28T09:00:00Z".parse().unwrap()),
            ["finished:a"]
        );

        // Brought back at once; one never put off is no error.
        set_later(&d, put_off("finished:a", None), now).unwrap();
        set_later(&d, put_off("mention:c", None), now).unwrap();
        assert_eq!(keys(now), ["request:b"]);
    }

    #[tokio::test]
    async fn what_is_not_an_item_or_a_moment_ahead_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let d = daemon(dir.path());
        let now: DateTime<Utc> = "2026-12-27T15:00:00Z".parse().unwrap();
        for (key, until) in [
            ("", "2026-12-28T08:00:00Z"),
            (&"k".repeat(KEY_MAX + 1), "2026-12-28T08:00:00Z"),
            ("request:a", "tomorrow"),
            ("request:a", "2026-12-27T15:00:00Z"),
            ("request:a", "2027-03-01T08:00:00Z"),
        ] {
            assert!(
                set_later(&d, put_off(key, Some(until)), now).is_err(),
                "{key} {until}"
            );
        }
        assert!(later(&d, now).unwrap().later.is_empty());
    }
}
