//! The two WebSockets of a workspace share: the owner's daemon (the chats, their events, the
//! notes and the suggestions' fates come up it; guests' suggestions, their comments and who is
//! looking go down) and each guest's page (what changes comes down; a suggestion or a comment
//! goes up, when the guest may suggest, and their deletion by its author; a thread opened, which
//! reads the guest's mentions in it).

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::ws::{Message, WebSocket};
use chauffeur_protocol::design_share::MentionPlace;
use chauffeur_protocol::workspace_share::{
    FromGuest, FromWorkspaceDaemon, GuestRole, NewShareComment, ShareComment, SuggestionState,
    ToGuest, ToWorkspaceDaemon, WORKSPACE_SHARE_PROTOCOL_VERSION, WorkspaceShareSnapshot,
};
use tokio::sync::mpsc;

use crate::store::NotesRefused;
use crate::workspace::{
    GuestConnection, delete_comment, delete_suggestion, merge_suggestions, new_comment,
    new_suggestion, shown_suggestions, valid_notes,
};
use crate::{Identity, Service, now_ms};

const HELLO_TIMEOUT: Duration = Duration::from_secs(10);
const PING_EVERY: Duration = Duration::from_secs(20);
/// A long chat's history comes in one message.
pub const MAX_DAEMON_MESSAGE: usize = 32 * 1024 * 1024;
/// A guest only ever sends a suggestion, a comment or a deletion.
const MAX_GUEST_MESSAGE: usize = 256 * 1024;

fn text<T: serde::Serialize>(message: &T) -> Message {
    Message::Text(
        serde_json::to_string(message)
            .expect("messages serialize")
            .into(),
    )
}

/// The owner's daemon: a Hello with its Google ID token first, then what it pushes.
pub async fn daemon_socket(
    service: Arc<Service>,
    share_id: String,
    mut socket: WebSocket,
    room: Option<crate::Room>,
    meter: Option<crate::meter::MeterHandle>,
) {
    let refused = |reason: String| ToWorkspaceDaemon::Refused { reason };
    if let Some(meter) = &meter {
        meter.hello_only();
    }
    let hello = tokio::time::timeout(HELLO_TIMEOUT, socket.recv()).await;

    let Ok(Some(Ok(Message::Text(first)))) = hello else {
        let _ = socket.send(text(&refused("Say hello first".into()))).await;
        return;
    };
    let (identity, revision) = match serde_json::from_str::<FromWorkspaceDaemon>(&first) {
        Ok(FromWorkspaceDaemon::Hello {
            id_token,
            version,
            revision,
        }) if version == WORKSPACE_SHARE_PROTOCOL_VERSION => {
            match service.identity_from_token(&id_token).await {
                Ok(identity) => (identity, revision),
                Err(reason) => {
                    let _ = socket.send(text(&refused(reason))).await;
                    return;
                }
            }
        }
        Ok(FromWorkspaceDaemon::Hello { version, .. }) => {
            let _ = socket
                .send(text(&refused(format!(
                    "This daemon speaks workspace share protocol {version}; the service speaks {WORKSPACE_SHARE_PROTOCOL_VERSION}: update Chauffeur"
                ))))
                .await;
            return;
        }
        _ => {
            let _ = socket.send(text(&refused("Say hello first".into()))).await;
            return;
        }
    };
    drop(first);
    drop(room);
    // Without a meter (a listener of its own), the place is held for the whole connection.
    let _reservation = match &meter {
        Some(meter) => {
            meter.known(&service, &identity, 32);
            None
        }
        None => match service.account_room(&identity, 32).await {
            Ok(room) => room,
            Err(_) => return,
        },
    };
    let mut access = service.access.subscribe();
    let share = match service.store.workspace_share(&share_id) {
        Ok(Some(share)) if share.owner.email == identity.email && !share.stopped() => share,
        Ok(Some(share)) if share.stopped() && share.owner.email == identity.email => {
            let _ = socket
                .send(text(&refused(service.stopped_reason(&share_id))))
                .await;
            return;
        }
        Ok(Some(_)) => {
            let _ = socket
                .send(text(&refused("This share is not yours".into())))
                .await;
            return;
        }
        _ => {
            let _ = socket
                .send(text(&refused("There is no such share".into())))
                .await;
            return;
        }
    };

    let full = || match service.full(&share_id, &share.owner.email) {
        Ok(reason) => reason,
        Err(error) => {
            tracing::warn!(%error, share = share_id, "what a share holds could not be read");
            None
        }
    };
    if let Some(reason) = full() {
        let _ = socket.send(text(&refused(reason))).await;
        return;
    }

    let id = service.next_connection();
    let (tx, mut rx) = mpsc::channel::<ToWorkspaceDaemon>(64);
    service.with_workspace_live(&share_id, |live| {
        if let Some((_, old)) = live.daemon.replace((id, tx)) {
            let _ = old.try_send(ToWorkspaceDaemon::Refused {
                reason: "Another connection of this daemon took the share over".into(),
            });
        }
    });
    // A reader of their own share, for as long as the answer takes to leave.
    let Ok(room) = service
        .snapshot_room(&share_id, &identity.email, &identity, true)
        .await
    else {
        leave_daemon(&service, &share_id, id);
        return;
    };
    let welcome = ToWorkspaceDaemon::Welcome {
        share: service.workspace_status(&share),
        suggestions: service
            .store
            .workspace_suggestions(&share_id)
            .unwrap_or_default(),
        comments: service
            .store
            .workspace_comments(&share_id)
            .unwrap_or_default(),
    };
    let welcome = for_revision(welcome, revision).expect("a welcome is for every daemon");
    if socket.send(text(&welcome)).await.is_err() {
        leave_daemon(&service, &share_id, id);
        return;
    }
    drop(welcome);
    drop(room);
    service.tell_guests(
        &share_id,
        &ToGuest::Live {
            online: true,
            last_push_at: share.last_push_at,
        },
    );
    tracing::info!(
        share = share_id,
        owner = identity.email,
        "workspace daemon connected"
    );

    // A daemon's first notes are all it has: those it no longer names went while it was away.
    let mut all_notes = true;
    let mut ping = tokio::time::interval(PING_EVERY);
    ping.tick().await;
    loop {
        tokio::select! {
            _ = crate::moderation::changed(&mut access, None) => {
                if service.store.removed(&share_id).unwrap_or(true) {
                    let _ = socket.send(text(&refused(service.stopped_reason(&share_id)))).await;
                    break;
                }
            }
            outgoing = rx.recv() => {
                let Some(mut message) = outgoing else { break };
                if rx.is_closed() && !matches!(message,ToWorkspaceDaemon::Refused { .. }) {break;}
                if let ToWorkspaceDaemon::Comments { comments } = &mut message {
                    *comments = service.store.workspace_comments(&share_id).unwrap_or_default();
                }
                let Some(message) = for_revision(message, revision) else { continue };
                let last = matches!(message, ToWorkspaceDaemon::Refused { .. });
                if socket.send(text(&message)).await.is_err() || last {
                    break;
                }
            }
            _ = ping.tick() => {
                if socket.send(Message::Ping(Vec::new().into())).await.is_err() {
                    break;
                }
            }
            incoming = socket.recv() => {
                let Some(Ok(message)) = incoming else { break };
                let Message::Text(body) = message else { continue };
                let _taken = meter.as_ref().map(|m| m.received());
                if service.store.removed(&share_id).unwrap_or(true) {
                    let _ = socket.send(text(&refused(service.stopped_reason(&share_id)))).await;
                    break;
                }
                let worker = service.clone();
                let id = share_id.clone();
                let Ok((result, all)) = tokio::task::spawn_blocking(move || {
                    let _received = _taken;
                    (take(&worker, &id, &body, &mut all_notes), all_notes)
                }).await else { break };
                all_notes = all;
                if let Err(error) = result {
                    if let Some(reason) = storage_refusal(&error) {
                        let _ = socket.send(text(&refused(reason))).await;
                        break;
                    }
                    tracing::warn!(%error, share = share_id, "a daemon's push could not be kept");
                }
                if let Some(reason) = full() {
                    let _ = socket.send(text(&refused(reason))).await;
                    break;
                }
            }
        }
    }
    leave_daemon(&service, &share_id, id);
    let last_push_at = service
        .store
        .workspace_share(&share_id)
        .ok()
        .flatten()
        .and_then(|s| s.last_push_at);
    service.tell_guests(
        &share_id,
        &ToGuest::Live {
            online: false,
            last_push_at,
        },
    );
    tracing::info!(share = share_id, "workspace daemon left");
}

/// What a daemon of this revision can read of a message: a daemon older than deletions and
/// comments gets neither (a suggestion it holds stays with it; the service keeps it deleted); one
/// older than replies gets the threads' first comments only.
fn for_revision(message: ToWorkspaceDaemon, revision: u32) -> Option<ToWorkspaceDaemon> {
    if revision >= 2 {
        return Some(message);
    }
    let first_ones = |comments: Vec<ShareComment>| -> Vec<ShareComment> {
        comments
            .into_iter()
            .filter(|c| c.reply_to.is_none())
            .collect()
    };
    if revision == 1 {
        return Some(match message {
            ToWorkspaceDaemon::Welcome {
                share,
                suggestions,
                comments,
            } => ToWorkspaceDaemon::Welcome {
                share,
                suggestions,
                comments: first_ones(comments),
            },
            ToWorkspaceDaemon::Comments { comments } => ToWorkspaceDaemon::Comments {
                comments: first_ones(comments),
            },
            message => message,
        });
    }
    match message {
        ToWorkspaceDaemon::Welcome {
            share, suggestions, ..
        } => Some(ToWorkspaceDaemon::Welcome {
            share,
            suggestions: shown_suggestions(suggestions),
            comments: Vec::new(),
        }),
        ToWorkspaceDaemon::Suggestion { suggestion }
            if suggestion.state == SuggestionState::Deleted =>
        {
            None
        }
        ToWorkspaceDaemon::Comments { .. } => None,
        message => Some(message),
    }
}

/// Keeps what the daemon pushed and passes it on to the guests looking. With `all_notes`, the next
/// notes take the place of those kept.
pub(super) fn take(
    service: &Service,
    share_id: &str,
    body: &str,
    all_notes: &mut bool,
) -> anyhow::Result<()> {
    let store = &service.store;
    match read_daemon(body)? {
        Push::Events {
            history,
            chat,
            events,
        } => {
            let quiet = history || body.len() > crate::MAX_UPDATE;
            let mut replace = history;
            let mut kept = 0;
            // Decode a page at a time. Never hold the database lock across pages.
            for page in events.chunks(512) {
                let batch = page
                    .iter()
                    .map(|event| read_event(event.get(), &chat))
                    .collect::<Result<Vec<_>, _>>()?;
                if replace {
                    store.replace_chat_events(share_id, &chat, &batch)?;
                    replace = false;
                } else {
                    kept += store.add_chat_events(share_id, &chat, &batch)?;
                }
                if !quiet {
                    service.tell_guests(
                        share_id,
                        &ToGuest::Events {
                            chat: chat.clone(),
                            events: batch,
                        },
                    );
                }
            }
            if history {
                if replace {
                    store.replace_chat_events(share_id, &chat, &[])?;
                }
                service.tell_guests(share_id, &ToGuest::History { chat });
            } else if quiet && kept > 0 {
                service.tell_guests(share_id, &ToGuest::History { chat });
            } else if kept == 0 {
                return Ok(());
            }
        }
        Push::Unknown => return Ok(()),
        Push::Other(message) => match message {
            FromWorkspaceDaemon::History { .. } | FromWorkspaceDaemon::Events { .. } => {
                unreachable!()
            }
            FromWorkspaceDaemon::Hello { .. } => return Ok(()),
            FromWorkspaceDaemon::Chats { chats } => {
                let dropped = store.set_workspace_chats(share_id, &chats)?;
                service.tell_guests(share_id, &ToGuest::Chats { chats });
                if dropped {
                    let suggestions = store.workspace_suggestions(share_id)?;
                    service.tell_guests(
                        share_id,
                        &ToGuest::Suggestions {
                            suggestions: shown_suggestions(suggestions),
                        },
                    );
                    // The mentions of a chat taken out go with its comments.
                    service.workspace_comments_changed(share_id);
                }
            }
            FromWorkspaceDaemon::Notes {
                changed,
                mut removed,
            } => {
                let changed = valid_notes(changed);
                if std::mem::take(all_notes) {
                    let named: HashSet<&str> = changed.iter().map(|n| n.path.as_str()).collect();
                    let mut kept = store.note_paths(share_id, "")?;
                    kept.retain(|path| !named.contains(path.as_str()));
                    removed.extend(kept);
                }
                store.change_workspace_notes(share_id, &changed, &removed)?;
                service.tell_guests(share_id, &ToGuest::Notes { changed, removed });
            }
            FromWorkspaceDaemon::Suggestions { suggestions } => {
                store.update_suggestions(share_id, |held| {
                    let mut suggestions = suggestions;
                    suggestions
                        .retain(|s| s.text.chars().count() <= crate::workspace::SUGGESTION_MAX);
                    merge_suggestions(held, suggestions)
                })?;
                let suggestions = store.workspace_suggestions(share_id)?;
                service.tell_guests(
                    share_id,
                    &ToGuest::Suggestions {
                        suggestions: shown_suggestions(suggestions),
                    },
                );
            }
        },
    }
    let now = now_ms();
    store.touch_workspace_push(share_id, now)?;
    service.tell_guests(
        share_id,
        &ToGuest::Live {
            online: true,
            last_push_at: Some(now),
        },
    );
    Ok(())
}

fn leave_daemon(service: &Service, share_id: &str, id: u64) {
    service.with_workspace_live(share_id, |live| {
        if live
            .daemon
            .as_ref()
            .is_some_and(|(current, _)| *current == id)
        {
            live.daemon = None;
        }
    });
}

/// A guest's page, already signed in and let in: the snapshot first, then the notes it had no room
/// for and what changes; their suggestions go to everyone and to the owner's daemon.
pub async fn guest_socket(
    service: Arc<Service>,
    share_id: String,
    identity: Identity,
    mut socket: WebSocket,
) {
    let _page = match service.page(&identity) {
        Ok(page) => page,
        Err(error) => {
            let _ = socket
                .send(text(&ToGuest::Refused { reason: error.1 }))
                .await;
            return;
        }
    };
    let Ok((share, _)) = service.workspace_viewable(&share_id, &identity) else {
        return;
    };
    let owner = share.owner.email;
    let Ok(room) = service
        .snapshot_room(&share_id, &owner, &identity, true)
        .await
    else {
        return;
    };
    let mut access = service.access.subscribe();
    let Ok((share, role)) = service.workspace_viewable(&share_id, &identity) else {
        return;
    };
    let Ok(snapshot) = service.workspace_snapshot(&share, &identity, role) else {
        return;
    };
    let last = to_follow(&snapshot);
    let id = service.next_connection();
    let (tx, mut rx) = tokio::sync::broadcast::channel(8);
    service.with_workspace_live(&share_id, |live| {
        live.guests.push(GuestConnection {
            id,
            identity: identity.clone(),
            tx,
        });
    });
    let snapshot = Box::new(snapshot);
    let first = ToGuest::Snapshot { snapshot };
    if crate::send_whole(&mut socket, first).await.is_err() {
        leave_guest(&service, &share_id, id);
        return;
    }
    // The last note sent while others are to follow, with the place the reader keeps until then.
    let mut more_notes = last.map(|path| (path, room));
    service.announce_workspace_viewers(&share_id);

    let mut ping = tokio::time::interval(PING_EVERY);
    ping.tick().await;
    loop {
        tokio::select! {
            _ = crate::moderation::changed(&mut access, Some(&identity.email)) => {
                if service.workspace_viewable(&share_id, &identity).is_err() {
                    let _ = socket.send(text(&ToGuest::Refused { reason: "Access ended. Open the link again to check your access.".into() })).await;
                    break;
                }
            }
            outgoing = rx.recv() => {
                let Ok(update) = outgoing else { break };
                let (sent, last) = match update {
                    crate::PageUpdate::Message(message, last) => (socket.send(message).await, last),
                    crate::PageUpdate::Refresh => {
                        drop(more_notes.take());
                        let Ok(room) = service.snapshot_room(&share_id, &owner, &identity, true).await else { break };
                        let Ok((share, role)) = service.workspace_viewable(&share_id, &identity) else { break };
                        let Ok(snapshot) = service.workspace_snapshot(&share, &identity, role) else { break };
                        let last = to_follow(&snapshot);
                        let snapshot = Box::new(snapshot);
                        let sent = crate::send_whole(&mut socket, ToGuest::Snapshot { snapshot }).await;
                        more_notes = last.map(|path| (path, room));
                        (sent, false)
                    }
                };
                if sent.is_err() || last { break; }
            }
            // Once what changed has gone: a note read from here on is never older than it.
            () = std::future::ready(()), if more_notes.is_some() && rx.is_empty() => {
                let Some((path, room)) = more_notes.take() else { continue };
                let Ok(changed) = service.store.notes_page(&share_id, &path) else { break };
                if let Some(last) = changed.last() {
                    more_notes = Some((last.path.clone(), room));
                    let page = ToGuest::Notes { changed, removed: Vec::new() };
                    if crate::send_whole(&mut socket, page).await.is_err() { break; }
                }
            }
            _ = ping.tick() => {
                if socket.send(Message::Ping(Vec::new().into())).await.is_err() {
                    break;
                }
            }
            incoming = socket.recv() => {
                let Some(Ok(message)) = incoming else { break };
                let Message::Text(body) = message else { continue };
                if body.len() > MAX_GUEST_MESSAGE {
                    break;
                }
                let Ok(message) = serde_json::from_str::<FromGuest>(&body) else { continue };
                // The share may have been stopped, or the guest taken off or made a viewer, since.
                let Ok((_, role)) = service.workspace_viewable(&share_id, &identity) else {
                    let _ = socket.send(text(&ToGuest::Refused { reason: "This share is no longer open to you".into() })).await;
                    break;
                };
                if let Err(reason) = guest_says(&service, &share_id, role, &identity, message) {
                    // Refused for this message only: the page tells the guest and goes on.
                    let _ = socket.send(text(&ToGuest::Error { reason })).await;
                }
            }
        }
    }
    leave_guest(&service, &share_id, id);
    service.announce_workspace_viewers(&share_id);
}

/// The last note of a snapshot, when others are to follow it.
fn to_follow(snapshot: &WorkspaceShareSnapshot) -> Option<String> {
    let last = snapshot.notes.last()?;
    (!snapshot.more_notes.is_empty()).then(|| last.path.clone())
}

/// A guest's suggestion, comment or deletion, kept and told to everyone looking and to the owner's
/// daemon, or a thread they opened; why not, for the guest.
fn guest_says(
    service: &Service,
    share_id: &str,
    role: GuestRole,
    identity: &Identity,
    message: FromGuest,
) -> Result<(), String> {
    let store = &service.store;
    let me = &identity.author();
    let not_kept = |what: &str| format!("The {what} could not be kept; try again");
    let suggestion = match message {
        FromGuest::Suggest { chat, text } => {
            let chats = store
                .workspace_chats(share_id)
                .map_err(|_| not_kept("suggestion"))?;
            new_suggestion(role, &chats, &chat, &text, me, now_ms())?
        }
        FromGuest::DeleteSuggestion { id } => {
            let held = store
                .workspace_suggestions(share_id)
                .map_err(|_| not_kept("deletion"))?;
            delete_suggestion(&held, &id, me)?
        }
        FromGuest::Comment {
            chat,
            message,
            quote,
            text,
            reply_to,
            mentions,
        } => {
            if role != GuestRole::Suggest {
                return Err(
                    "Only guests who can suggest comment: ask the owner to let you suggest".into(),
                );
            }
            let chats = store
                .workspace_chats(share_id)
                .map_err(|_| not_kept("comment"))?;
            let comments = store
                .workspace_comments(share_id)
                .map_err(|_| not_kept("comment"))?;
            let share = service
                .workspace_share(share_id)
                .map_err(|_| not_kept("comment"))?;
            let asked = NewShareComment {
                chat,
                message,
                quote,
                text,
                reply_to,
                mentions,
            };
            let audience = service.workspace_audience(&share);
            let comment = new_comment(&chats, &comments, asked, me, &audience, now_ms())?;
            store
                .add_comment(share_id, &comment)
                .map_err(|error| crate::ws::comment_error(&error))?;
            service.workspace_comments_changed(share_id);
            return Ok(());
        }
        FromGuest::DeleteComment { id } => {
            let comments = store
                .workspace_comments(share_id)
                .map_err(|_| not_kept("deletion"))?;
            let gone = delete_comment(&comments, &id, me)?;
            store
                .remove_comments(share_id, &gone)
                .map_err(|_| not_kept("deletion"))?;
            service.workspace_comments_changed(share_id);
            return Ok(());
        }
        FromGuest::Seen { thread } => {
            service.see_thread(MentionPlace::Workspace, share_id, &thread, identity);
            return Ok(());
        }
    };
    store
        .upsert_suggestion(share_id, &suggestion)
        .map_err(|e| storage_refusal(&e).unwrap_or_else(|| not_kept("suggestion")))?;
    if let Ok(suggestions) = store.workspace_suggestions(share_id) {
        service.tell_guests(
            share_id,
            &ToGuest::Suggestions {
                suggestions: shown_suggestions(suggestions),
            },
        );
    }
    service.tell_workspace_daemon(share_id, ToWorkspaceDaemon::Suggestion { suggestion });
    Ok(())
}

fn leave_guest(service: &Service, share_id: &str, id: u64) {
    service.with_workspace_live(share_id, |live| live.guests.retain(|g| g.id != id));
}

fn storage_refusal(error: &anyhow::Error) -> Option<String> {
    if let Some(refused) = error.downcast_ref::<NotesRefused>() {
        return Some(refused.to_string());
    }
    if error.downcast_ref::<&str>() == Some(&crate::store::PENDING_LIMIT) {
        return Some(crate::store::PENDING_LIMIT.into());
    }
    error
        .is::<crate::store::StorageFull>()
        .then(|| crate::store::FULL.to_owned())
}

#[test]
fn shared_storage_refusals_reach_the_daemon() {
    assert_eq!(
        storage_refusal(&crate::store::StorageFull.into()).as_deref(),
        Some(crate::store::FULL)
    );
    assert_eq!(storage_refusal(&anyhow::anyhow!("other")), None);
}

/// A list read one item at a time, refused past `N`: a short message cannot become a large one.
pub(crate) struct Bounded<T, const N: usize>(pub(crate) Vec<T>);

#[test]
fn message_lists_are_bounded_and_unknown_kinds_do_not_decode() {
    let notes =
        |n| serde_json::json!({"type":"notes","changed":[],"removed":vec!["a";n]}).to_string();
    assert!(read_daemon(&notes(MOST_NOTES)).is_ok());
    assert!(read_daemon(&notes(MOST_NOTES + 1)).is_err());
    assert!(matches!(
        read_daemon(r#"{"type":"future"}"#),
        Ok(Push::Unknown)
    ));
}

impl<'de, T: serde::Deserialize<'de>, const N: usize> serde::Deserialize<'de> for Bounded<T, N> {
    fn deserialize<D: serde::Deserializer<'de>>(from: D) -> Result<Self, D::Error> {
        struct Items<T, const N: usize>(std::marker::PhantomData<T>);
        impl<'de, T: serde::Deserialize<'de>, const N: usize> serde::de::Visitor<'de> for Items<T, N> {
            type Value = Bounded<T, N>;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                write!(f, "at most {N} items")
            }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(
                self,
                mut seq: A,
            ) -> Result<Self::Value, A::Error> {
                let mut items = Vec::new();
                while let Some(item) = seq.next_element()? {
                    if items.len() == N {
                        return Err(serde::de::Error::custom(format!("more than {N} items")));
                    }
                    items.push(item);
                }
                Ok(Bounded(items))
            }
        }
        from.deserialize_seq(Items(std::marker::PhantomData))
    }
}

/// A daemon's message. Its kind is read first, without building anything: a tagged enum would
/// otherwise hold the whole message twice, whatever it turns out to be.
enum Push<'a> {
    Events {
        history: bool,
        chat: String,
        events: Vec<&'a serde_json::value::RawValue>,
    },
    Unknown,
    Other(FromWorkspaceDaemon),
}

pub(crate) const MAX_EVENT: usize = 4 * 1024 * 1024;
/// The notes a message changes, or removes, at most: a daemon's first has all of them.
const MOST_NOTES: usize = 100_000;
const UNREAD_NOTES: &str = "Guests get no new notes: the service could not read the list of yours; a share holds 100,000 at most, so delete some, or move them out of the notes folder";

pub(crate) fn read_event(
    json: &str,
    chat: &str,
) -> serde_json::Result<chauffeur_protocol::events::EventEnvelope> {
    use chauffeur_protocol::events::{ChatEvent, Event, EventEnvelope};
    if json.len() <= MAX_EVENT {
        return serde_json::from_str(json);
    }
    #[derive(serde::Deserialize)]
    struct Stamp {
        seq: Option<i64>,
        ts: String,
        event: Scope,
    }
    #[derive(serde::Deserialize)]
    struct Scope {
        #[serde(default)]
        workspace_id: String,
    }
    let Stamp { seq, ts, event } = serde_json::from_str(json)?;
    Ok(EventEnvelope {
        seq,
        ts,
        event: Event::Chat {
            workspace_id: event.workspace_id,
            chat_id: chat.into(),
            event: ChatEvent::AssistantText {
                message_id: format!("omitted-{}", seq.unwrap_or_default()),
                text: "This part is too large to share".into(),
                parent_tool_use_id: None,
            },
        },
    })
}

fn read_daemon(body: &str) -> anyhow::Result<Push<'_>> {
    #[derive(serde::Deserialize)]
    struct Kind {
        r#type: String,
    }
    #[derive(serde::Deserialize)]
    struct ChatEvents<'a> {
        chat: String,
        #[serde(borrow)]
        events: Bounded<&'a serde_json::value::RawValue, 250_000>,
    }
    #[derive(serde::Deserialize)]
    struct Notes {
        changed: Bounded<chauffeur_protocol::workspace_share::SharedNote, MOST_NOTES>,
        removed: Bounded<String, MOST_NOTES>,
    }
    let kind = serde_json::from_str::<Kind>(body)?.r#type;
    if matches!(kind.as_str(), "history" | "events") {
        let m: ChatEvents = serde_json::from_str(body)?;
        // Validate the entire update before replacing any stored history.
        for event in &m.events.0 {
            read_event(event.get(), &m.chat)?;
        }
        return Ok(Push::Events {
            history: kind == "history",
            chat: m.chat,
            events: m.events.0,
        });
    }
    Ok(Push::Other(match kind.as_str() {
        "notes" => {
            // What comes after them would not make up for these: at its next connection the daemon
            // sends all it has.
            let m: Notes =
                serde_json::from_str(body).map_err(|_| NotesRefused(UNREAD_NOTES.into()))?;
            FromWorkspaceDaemon::Notes {
                changed: m.changed.0,
                removed: m.removed.0,
            }
        }
        _ if !matches!(kind.as_str(), "hello" | "chats" | "suggestions") => {
            return Ok(Push::Unknown);
        }
        _ if body.len() > 4 * 1024 * 1024 => {
            anyhow::bail!("this kind of message is never that large");
        }
        _ => serde_json::from_str(body)?,
    }))
}
