//! What the user put off in the Inbox, or asked to be reminded of (docs/adr/inbox.md): kept, told to
//! every client, and told again when its moment comes, with the screens where the user is still to
//! hear of it. What an item is, and whether it still waits, stay the clients' business: a key is
//! only compared.

use std::sync::{Arc, Mutex};

use chauffeur_protocol::events::RegistryEvent;
use chauffeur_protocol::inbox::{
    InboxLater, InboxLaterResult, InboxPhone, InboxPhoneParams, InboxPhoneResult, InboxScreen,
    InboxSetLaterParams, InboxToldParams, InboxToldResult,
};
use chrono::{DateTime, Duration, SecondsFormat, Utc};

use crate::{Daemon, Error, Result};

const STORED: &str = "inbox.later";
const KEY_MAX: usize = 300;
/// How far a moment may be, and how long what came is kept. The app says so too (`LATER_DAYS_MAX` in
/// `app/src/lib/inbox.ts`).
const DAYS_MAX: i64 = 31;
const ENTRIES_MAX: usize = 500;
/// The longest wait between two looks, whatever is to come: a timer set for the morning would be
/// late by as long as the Mac slept.
const LOOK_EVERY: std::time::Duration = std::time::Duration::from_secs(15);
/// A change reads what is stored and writes it back.
static CHANGING: Mutex<()> = Mutex::new(());

pub fn later(d: &Daemon, now: DateTime<Utc>) -> Result<InboxLaterResult> {
    let mut later: Vec<InboxLater> = d
        .store
        .kv_get(STORED)?
        .and_then(|stored| serde_json::from_str(&stored).ok())
        .unwrap_or_default();
    later.retain(|entry| {
        let came = entry.came_at.as_deref().and_then(|at| moment(at).ok());
        came.is_none_or(|at| now < at + Duration::days(DAYS_MAX))
    });
    // Those kept before a request had a name.
    for entry in later.iter_mut().filter(|entry| entry.id.is_empty()) {
        entry.id = format!("{}@{}", entry.key, entry.until);
    }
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
    let until = params.until.as_deref().map(moment).transpose()?;
    if until.is_some_and(|until| until > now + Duration::days(DAYS_MAX)) {
        return Err(Error::BadRequest(format!(
            "an item is put off for {DAYS_MAX} days at most"
        )));
    }
    // One still to come is told at its moment, whatever was said of it.
    let to_tell = params
        .to_tell
        .filter(|_| until.is_some_and(|until| until <= now));
    let _changing = CHANGING.lock().unwrap();
    let mut later = later(d, now)?.later;
    later.retain(|entry| entry.key != params.key);
    if let Some(until) = params.until {
        later.push(InboxLater {
            key: params.key,
            at: params.at,
            until,
            id: uuid::Uuid::now_v7().to_string(),
            came_at: to_tell.is_some().then(|| stamp(now)),
            to_tell: to_tell.unwrap_or_default(),
        });
    }
    // What came already goes first.
    while later.len() > ENTRIES_MAX {
        let oldest = later.iter().position(|entry| entry.came_at.is_some());
        later.remove(oldest.unwrap_or(0));
    }
    keep(d, later)
}

/// Marks what comes now, or did while nobody looked: the Mac asleep, the daemon stopped. Whoever
/// tells the user reads there what is left to tell. Gives when the next one comes.
pub fn bring_back(d: &Daemon, now: DateTime<Utc>) -> Result<Option<DateTime<Utc>>> {
    let _changing = CHANGING.lock().unwrap();
    let mut later = later(d, now)?.later;
    let mut due = Vec::new();
    let mut next = None;
    for entry in later.iter_mut().filter(|entry| entry.came_at.is_none()) {
        match moment(&entry.until) {
            Ok(until) if until > now => {
                next = Some(next.map_or(until, |next: DateTime<Utc>| next.min(until)));
            }
            Ok(_) => due.push(entry),
            Err(_) => {}
        }
    }
    if !due.is_empty() {
        let screens = screens(d)?;
        for entry in due {
            entry.came_at = Some(stamp(now));
            entry.to_tell = screens.clone();
        }
        keep(d, later)?;
    }
    Ok(next)
}

/// Where the user is told of what comes now: a phone that takes notifications later hears of nothing
/// from before.
fn screens(d: &Daemon) -> Result<Vec<InboxScreen>> {
    let mut screens = vec![InboxScreen::Desktop];
    if d.mobile.enabled(&d.store)? && d.remote.takes_pushes()? {
        screens.push(InboxScreen::Phone);
    }
    Ok(screens)
}

// Separate from Later so delivery never changes a row, evicts a reminder or broadcasts device ids.
const PHONES: &str = "inbox.phone";

fn deliveries(d: &Daemon) -> Result<Vec<InboxPhone>> {
    Ok(d.store
        .kv_get(PHONES)?
        .map(|s| serde_json::from_str(&s))
        .transpose()
        .map_err(anyhow::Error::from)?
        .unwrap_or_default())
}

fn save_deliveries(d: &Daemon, pending: &[InboxPhone]) -> Result<()> {
    d.store.kv_set(
        PHONES,
        &serde_json::to_string(pending).map_err(anyhow::Error::from)?,
    )?;
    Ok(())
}

/// A reminder keeps its own id and its original phones through retries. The last phone can be
/// done just before a restart, so keep even an empty list until the host takes the reminder.
pub fn phone(d: &Daemon, params: InboxPhoneParams, now: DateTime<Utc>) -> Result<InboxPhoneResult> {
    let _changing = CHANGING.lock().unwrap();
    let mut pending = deliveries(d)?;
    let count = pending.len();
    let due = later(d, now)?.later;
    let waits = |id: &str| {
        due.iter()
            .any(|entry| entry.id == id && entry.to_tell.contains(&InboxScreen::Phone))
    };
    pending.retain(|entry| !entry.reminder || waits(&entry.id));
    if let Some(put) = params.put {
        if put.key.is_empty() || put.key.chars().count() > KEY_MAX || put.id.is_empty() {
            return Err(Error::BadRequest("not an item of the Inbox".into()));
        }
        if put.reminder && !waits(&put.id) {
            return Ok(InboxPhoneResult { pending: vec![] });
        }
        if let Some(kept) = pending.iter().find(|entry| entry.id == put.id) {
            return Ok(InboxPhoneResult {
                pending: vec![kept.clone()],
            });
        }
        pending.push(put.clone());
        save_deliveries(d, &pending)?;
        return Ok(InboxPhoneResult { pending: vec![put] });
    }
    if count != pending.len() {
        save_deliveries(d, &pending)?;
    }
    pending.retain(|entry| !entry.reminder);
    Ok(InboxPhoneResult { pending })
}

fn told_phone(d: &Daemon, id: &str, device_id: &str) -> Result<InboxToldResult> {
    let mut pending = deliveries(d)?;
    let Some(entry) = pending
        .iter_mut()
        .find(|entry| entry.id == id && entry.to_tell.iter().any(|device| device == device_id))
    else {
        return Ok(InboxToldResult { first: false });
    };
    entry.to_tell.retain(|device| device != device_id);
    pending.retain(|entry| entry.reminder || !entry.to_tell.is_empty());
    save_deliveries(d, &pending)?;
    Ok(InboxToldResult { first: true })
}

/// Takes one as told on a screen. Kept, so that a restart, of the daemon or of who tells, repeats
/// none and loses none.
pub fn told(d: &Daemon, params: InboxToldParams, now: DateTime<Utc>) -> Result<InboxToldResult> {
    let _changing = CHANGING.lock().unwrap();
    if let Some(device) = params.device_id {
        if params.on != InboxScreen::Phone {
            return Err(Error::BadRequest("expected the phone screen".into()));
        }
        return told_phone(d, &params.id, &device);
    }
    let mut later = later(d, now)?.later;
    let entry = later
        .iter_mut()
        .find(|entry| entry.id == params.id && entry.to_tell.contains(&params.on));
    let first = entry.is_some();
    if let Some(entry) = entry {
        entry.to_tell.retain(|screen| *screen != params.on);
        keep(d, later)?;
    }
    Ok(InboxToldResult { first })
}

pub fn spawn(d: Arc<Daemon>) {
    tokio::spawn(watch(d, LOOK_EVERY));
}

/// Brings everything back at its moment, until the daemon stops.
pub async fn watch(d: Arc<Daemon>, every: std::time::Duration) {
    loop {
        let now = Utc::now();
        let next = bring_back(&d, now).unwrap_or_else(|error| {
            tracing::warn!(%error, "could not bring back what the user put off");
            None
        });
        let left = next.and_then(|next| (next - now).to_std().ok());
        tokio::select! {
            _ = d.shutdown.cancelled() => return,
            _ = tokio::time::sleep(left.map_or(every, |left| left.min(every))) => {}
        }
    }
}

/// Stored before it is told: no client hears of what a daemon stopped in between would forget.
fn keep(d: &Daemon, later: Vec<InboxLater>) -> Result<InboxLaterResult> {
    let stored = serde_json::to_string(&later).map_err(anyhow::Error::from)?;
    d.store.kv_set(STORED, &stored)?;
    d.events.registry(RegistryEvent::InboxLaterChanged {
        later: later.clone(),
    });
    Ok(InboxLaterResult { later })
}

fn moment(text: &str) -> Result<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(text)
        .map(|date| date.with_timezone(&Utc))
        .map_err(|_| Error::BadRequest(format!("{text} is not a date and time")))
}

fn stamp(at: DateTime<Utc>) -> String {
    at.to_rfc3339_opts(SecondsFormat::Millis, true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use InboxScreen::{Desktop, Phone};
    use chauffeur_protocol::client::{
        MobileConfigureParams, PushConfigureParams, PushPreferences, RemoteApproveParams,
        RemotePushParams,
    };

    fn daemon(dir: &std::path::Path) -> Arc<Daemon> {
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
            to_tell: None,
        }
    }

    fn at(moment: &str) -> DateTime<Utc> {
        moment.parse().unwrap()
    }

    fn keys(d: &Daemon, now: DateTime<Utc>) -> Vec<String> {
        let entries = later(d, now).unwrap().later;
        entries.into_iter().map(|entry| entry.key).collect()
    }

    /// What the user is told on a screen by who looks there now.
    fn tells(d: &Daemon, on: InboxScreen, now: DateTime<Utc>) -> Vec<String> {
        let mut entries = later(d, now).unwrap().later;
        entries.retain(|entry| entry.to_tell.contains(&on));
        entries.retain(|entry| {
            let id = entry.id.clone();
            told(
                d,
                InboxToldParams {
                    id,
                    on,
                    device_id: None,
                },
                now,
            )
            .unwrap()
            .first
        });
        entries.into_iter().map(|entry| entry.key).collect()
    }

    /// A phone paired with this computer, which takes its notifications.
    fn pair_phone(d: &Daemon) {
        let relay = "wss://relay.test/";
        let access = MobileConfigureParams {
            enabled: true,
            relay: relay.into(),
            operator_token: Some("a".repeat(43)),
        };
        d.mobile.configure(&d.store, access).unwrap();
        let phone = RemoteApproveParams {
            peer_id: format!("12D3KooW{}", "A".repeat(44)),
            name: "Pixel".into(),
            relay: relay.into(),
        };
        let config = PushConfigureParams {
            token: Some("t".repeat(20)),
            provider: None,
            preferences: PushPreferences {
                enabled: true,
                ..PushPreferences::default()
            },
            mac: None,
        };
        let device_id = d.remote.approve(phone).unwrap().info.id;
        let push = RemotePushParams { device_id, config };
        d.remote.push_set(push).unwrap();
    }

    #[tokio::test]
    async fn an_item_put_off_is_there_once_until_it_is_brought_back() {
        let dir = tempfile::tempdir().unwrap();
        let d = daemon(dir.path());
        let now = at("2026-12-27T15:00:00Z");
        set_later(&d, put_off("finished:a", Some("2026-12-28T08:00:00Z")), now).unwrap();
        set_later(&d, put_off("request:b", Some("2026-12-28T09:00:00Z")), now).unwrap();
        assert_eq!(keys(&d, now), ["finished:a", "request:b"]);

        // Put off again, it is there once, with its new moment and a name of its own.
        let first = later(&d, now).unwrap().later[0].id.clone();
        set_later(&d, put_off("finished:a", Some("2026-12-29T08:00:00Z")), now).unwrap();
        assert_eq!(keys(&d, now), ["request:b", "finished:a"]);
        assert_ne!(later(&d, now).unwrap().later[1].id, first);

        // Brought back at once; one never put off is no error.
        set_later(&d, put_off("finished:a", None), now).unwrap();
        set_later(&d, put_off("mention:c", None), now).unwrap();
        assert_eq!(keys(&d, now), ["request:b"]);
    }

    #[tokio::test]
    async fn what_was_put_off_comes_back_at_its_moment_and_is_told_once() {
        let dir = tempfile::tempdir().unwrap();
        let d = daemon(dir.path());
        let now = at("2026-12-27T15:00:00Z");
        for (key, until) in [
            ("reminder:w", "2026-12-28T10:00:00Z"),
            ("finished:a", "2026-12-28T08:00:00Z"),
            ("request:b", "2026-12-28T09:00:00Z"),
        ] {
            set_later(&d, put_off(key, Some(until)), now).unwrap();
        }
        let eight = at("2026-12-28T08:00:00Z");
        assert_eq!(bring_back(&d, now).unwrap(), Some(eight));
        assert!(tells(&d, Desktop, now).is_empty());

        // The Mac slept past two of them.
        let nine = at("2026-12-28T09:00:00Z");
        let ten = at("2026-12-28T10:00:00Z");
        assert_eq!(bring_back(&d, nine).unwrap(), Some(ten));
        assert_eq!(tells(&d, Desktop, nine), ["finished:a", "request:b"]);
        bring_back(&d, nine).unwrap();
        assert!(tells(&d, Desktop, nine).is_empty());

        // Put off again, it is told again.
        set_later(
            &d,
            put_off("finished:a", Some("2026-12-28T10:00:00Z")),
            nine,
        )
        .unwrap();
        assert_eq!(bring_back(&d, ten).unwrap(), None);
        assert_eq!(tells(&d, Desktop, ten), ["reminder:w", "finished:a"]);
    }

    #[tokio::test]
    async fn a_clock_set_back_keeps_no_reminder_from_being_told() {
        let dir = tempfile::tempdir().unwrap();
        let d = daemon(dir.path());
        let ten = at("2026-12-28T10:00:00Z");
        set_later(&d, put_off("reminder:a", Some("2026-12-28T10:00:00Z")), ten).unwrap();
        bring_back(&d, ten).unwrap();
        assert_eq!(tells(&d, Desktop, ten), ["reminder:a"]);

        let nine = at("2026-12-28T09:00:00Z");
        let half_past = at("2026-12-28T09:30:00Z");
        set_later(
            &d,
            put_off("reminder:b", Some("2026-12-28T09:30:00Z")),
            nine,
        )
        .unwrap();
        assert_eq!(bring_back(&d, nine).unwrap(), Some(half_past));
        bring_back(&d, half_past).unwrap();
        assert_eq!(tells(&d, Desktop, half_past), ["reminder:b"]);
    }

    #[tokio::test]
    async fn each_screen_is_told_once_across_a_restart_and_a_phone_of_nothing_from_before_it() {
        let dir = tempfile::tempdir().unwrap();
        let d = daemon(dir.path());
        let now = at("2026-12-28T09:00:00Z");
        set_later(&d, put_off("reminder:a", Some("2026-12-28T09:00:00Z")), now).unwrap();
        bring_back(&d, now).unwrap();
        pair_phone(&d);
        set_later(&d, put_off("reminder:b", Some("2026-12-28T09:00:00Z")), now).unwrap();
        bring_back(&d, now).unwrap();
        assert_eq!(tells(&d, Desktop, now), ["reminder:a", "reminder:b"]);

        // The phone's host was not there: it hears of it from the next daemon.
        drop(d);
        let next = daemon(dir.path());
        assert!(tells(&next, Desktop, now).is_empty());
        assert_eq!(tells(&next, Phone, now), ["reminder:b"]);
        assert!(tells(&next, Phone, now).is_empty());
    }

    #[tokio::test]
    async fn one_put_back_as_it_was_is_told_only_where_it_was_still_to_be() {
        let dir = tempfile::tempdir().unwrap();
        let d = daemon(dir.path());
        let now = at("2026-12-28T09:30:00Z");
        // Each came at nine; the user put it off again, then changed their mind.
        for (key, to_tell) in [("reminder:a", vec![]), ("reminder:b", vec![Phone])] {
            let mut undo = put_off(key, Some("2026-12-28T09:00:00Z"));
            undo.to_tell = Some(to_tell);
            set_later(&d, undo, now).unwrap();
        }
        bring_back(&d, now).unwrap();
        assert!(tells(&d, Desktop, now).is_empty());
        assert_eq!(tells(&d, Phone, now), ["reminder:b"]);
    }

    #[tokio::test]
    async fn one_still_to_come_is_told_at_its_moment_whatever_was_said_of_it() {
        let dir = tempfile::tempdir().unwrap();
        let d = daemon(dir.path());
        let mut undo = put_off("reminder:w", Some("2026-12-28T10:00:00Z"));
        undo.to_tell = Some(vec![]);
        set_later(&d, undo, at("2026-12-28T09:30:00Z")).unwrap();
        let ten = at("2026-12-28T10:00:00Z");
        bring_back(&d, ten).unwrap();
        assert_eq!(tells(&d, Desktop, ten), ["reminder:w"]);
    }

    #[tokio::test]
    async fn a_moment_already_past_comes_at_once() {
        let dir = tempfile::tempdir().unwrap();
        let d = daemon(dir.path());
        let now = at("2026-12-28T09:30:00Z");
        // Undone a moment too late, or set by a phone whose clock is slow.
        set_later(&d, put_off("reminder:w", Some("2026-12-28T09:29:59Z")), now).unwrap();
        bring_back(&d, now).unwrap();
        assert_eq!(tells(&d, Desktop, now), ["reminder:w"]);
    }

    #[tokio::test]
    async fn what_was_kept_before_requests_had_a_name_comes_back_as_any_other() {
        let dir = tempfile::tempdir().unwrap();
        let d = daemon(dir.path());
        let kept = r#"[{"key":"finished:a","at":null,"until":"2026-12-28T08:00:00Z"}]"#;
        d.store.kv_set(STORED, kept).unwrap();
        let eight = at("2026-12-28T08:00:00Z");
        bring_back(&d, eight).unwrap();
        assert_eq!(tells(&d, Desktop, eight), ["finished:a"]);
        assert!(tells(&d, Desktop, eight).is_empty());
    }

    #[tokio::test]
    async fn what_came_is_forgotten_a_month_later_unless_nobody_saw_it_come() {
        let dir = tempfile::tempdir().unwrap();
        let d = daemon(dir.path());
        let now = at("2026-12-27T15:00:00Z");
        set_later(&d, put_off("finished:a", Some("2026-12-28T08:00:00Z")), now).unwrap();
        bring_back(&d, at("2026-12-28T08:00:00Z")).unwrap();
        assert_eq!(keys(&d, at("2027-01-28T07:59:59Z")), ["finished:a"]);
        assert!(keys(&d, at("2027-01-28T08:00:00Z")).is_empty());
        // The Mac was off for longer than that: it comes as it starts, and is kept from then.
        set_later(&d, put_off("reminder:w", Some("2026-12-29T08:00:00Z")), now).unwrap();
        let march = at("2027-03-01T08:00:00Z");
        bring_back(&d, march).unwrap();
        assert_eq!(tells(&d, Desktop, march), ["reminder:w"]);
        assert_eq!(keys(&d, march), ["reminder:w"]);
    }

    #[tokio::test]
    async fn what_is_not_an_item_or_a_moment_within_a_month_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let d = daemon(dir.path());
        let now = at("2026-12-27T15:00:00Z");
        for (key, until) in [
            ("", "2026-12-28T08:00:00Z"),
            (&"k".repeat(KEY_MAX + 1), "2026-12-28T08:00:00Z"),
            ("request:a", "tomorrow"),
            ("request:a", "2027-01-27T15:00:01Z"),
        ] {
            assert!(
                set_later(&d, put_off(key, Some(until)), now).is_err(),
                "{key} {until}"
            );
        }
        assert!(later(&d, now).unwrap().later.is_empty());
        set_later(&d, put_off("request:a", Some("2027-01-27T15:00:00Z")), now).unwrap();
    }

    #[tokio::test]
    async fn leaving_the_mac_survives_restart_without_changing_later_or_losing_the_first_chat() {
        let dir = tempfile::tempdir().unwrap();
        let now = at("2026-12-27T15:00:00Z");
        let d = daemon(dir.path());
        for i in 0..65 {
            let put = InboxPhone {
                id: format!("push-{i}"),
                key: format!("request:{i}"),
                request_id: Some(format!("q{i}")),
                reminder: false,
                to_tell: vec!["a".into(), "b".into()],
            };
            phone(&d, InboxPhoneParams { put: Some(put) }, now).unwrap();
        }
        assert!(keys(&d, now).is_empty());
        let take = |d: &Daemon, device: &str| {
            told(
                d,
                InboxToldParams {
                    id: "push-0".into(),
                    on: Phone,
                    device_id: Some(device.into()),
                },
                now,
            )
            .unwrap()
            .first
        };
        assert!(take(&d, "a"));
        drop(d);
        let d = daemon(dir.path());
        assert!(!take(&d, "a"));
        let pending = phone(&d, InboxPhoneParams::default(), now).unwrap().pending;
        assert_eq!(pending.len(), 65);
        assert_eq!(pending[0].to_tell, ["b"]);
        assert!(take(&d, "b"));
        assert_eq!(
            phone(&d, InboxPhoneParams::default(), now)
                .unwrap()
                .pending
                .len(),
            64
        );
    }

    #[tokio::test]
    async fn a_reminder_keeps_its_original_phones_until_taken_or_postponed_again() {
        let dir = tempfile::tempdir().unwrap();
        let d = daemon(dir.path());
        pair_phone(&d);
        let now = at("2026-12-27T15:00:00Z");
        let key = "request:c";
        set_later(&d, put_off(key, Some("2026-12-27T14:30:00Z")), now).unwrap();
        bring_back(&d, now).unwrap();
        let id = later(&d, now).unwrap().later[0].id.clone();
        let keep = |device: &str| {
            phone(
                &d,
                InboxPhoneParams {
                    put: Some(InboxPhone {
                        id: id.clone(),
                        key: key.into(),
                        request_id: None,
                        reminder: true,
                        to_tell: vec![device.into()],
                    }),
                },
                now,
            )
            .unwrap()
            .pending
        };
        assert_eq!(keep("a")[0].to_tell, ["a"]);
        assert_eq!(keep("b")[0].to_tell, ["a"]);
        assert!(
            told(
                &d,
                InboxToldParams {
                    id: id.clone(),
                    on: Phone,
                    device_id: Some("a".into())
                },
                now
            )
            .unwrap()
            .first
        );
        assert!(keep("b")[0].to_tell.is_empty());
        assert_eq!(tells(&d, Desktop, now), [key]);
        set_later(&d, put_off(key, Some("2026-12-28T14:30:00Z")), now).unwrap();
        assert!(keep("b").is_empty());
    }
}
