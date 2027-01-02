//! The two WebSockets of a share: the owner's daemon (its comments and its file changes come
//! down it, reviewers' comments go up it) and each reviewer's page (what changes comes down,
//! their comments go up). A reviewer's change follows the daemon's rules for comments: the
//! author alone edits or removes one, until the owner sent it to the agent; anyone resolves.
//! A comment's mentions are kept to the people the share is open to (mentions.rs).

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::ws::{Message, WebSocket};
use chauffeur_design::one_line;
use chauffeur_protocol::client::{
    CommentAuthor, CommentPin, CommentResolved, DesignComment, PinElement,
};
use chauffeur_protocol::design_share::{
    DesignParticipant, DesignViewport, FromDaemon, FromReviewer, MAX_OWNER_VIEWS, MentionPlace,
    SHARE_PROTOCOL_VERSION, ToDaemon, ToReviewer, valid_session,
};
use tokio::sync::{mpsc, watch};

use crate::mentions::{self, Audience};
use crate::{Identity, Service, now_ms, random_hex};

const VIEW_INTERVAL: Duration = Duration::from_millis(50);
const MAX_REVIEWER_VIEWS: usize = 128;
const HELLO_TIMEOUT: Duration = Duration::from_secs(10);
const PING_EVERY: Duration = Duration::from_secs(20);
/// A design's comments, whole, fit in this; a file goes over HTTP.
pub(crate) const MAX_MESSAGE: usize = 17 * 1024 * 1024;

fn design_message(body: &str) -> serde_json::Result<Option<FromDaemon>> {
    use crate::workspace_ws::Bounded;
    #[derive(serde::Deserialize)]
    struct Kind {
        r#type: String,
    }
    #[derive(serde::Deserialize)]
    struct Comments {
        comments: Bounded<DesignComment, 5000>,
    }
    #[derive(serde::Deserialize)]
    struct Changed {
        changed: Bounded<String, 50000>,
        removed: Bounded<String, 50000>,
    }
    match serde_json::from_str::<Kind>(body)?.r#type.as_str() {
        "comments" => Ok(Some(FromDaemon::Comments {
            comments: serde_json::from_str::<Comments>(body)?.comments.0,
        })),
        "changed" => {
            let change: Changed = serde_json::from_str(body)?;
            Ok(Some(FromDaemon::Changed {
                changed: change.changed.0,
                removed: change.removed.0,
            }))
        }
        "follow" | "viewports" if body.len() <= 1024 * 1024 => serde_json::from_str(body).map(Some),
        _ => Ok(None),
    }
}
const TEXT_MAX: usize = 20_000;
/// Characters of a markdown file's passage a comment is on, at most (the daemon's limit too).
const QUOTE_MAX: usize = 2_000;
/// Characters of an element's text and of its place in the page (six levels, each with its classes),
/// and of a screen's name.
const ELEMENT_MAX: usize = 200;
const SELECTOR_MAX: usize = 2_000;
const SCREEN_MAX: usize = 300;

/// Only the latest position matters. A watch notification wakes slow sockets without
/// accumulating frames in the reliable comments queue.
#[derive(Default)]
pub(super) struct Follow {
    participants: BTreeMap<String, DesignParticipant>,
    changed: watch::Sender<()>,
}

impl Follow {
    fn subscribe(&self) -> watch::Receiver<()> {
        let mut rx = self.changed.subscribe();
        if !self.participants.is_empty() {
            rx.mark_changed();
        }
        rx
    }

    fn reviewer(&mut self, session: &str, author: &CommentAuthor, view: Option<DesignViewport>) {
        let changed = match view {
            Some(view)
                if view.valid()
                    && (self.participants.len() < MAX_REVIEWER_VIEWS
                        || self.participants.contains_key(session)) =>
            {
                let entry = DesignParticipant {
                    session: session.into(),
                    author: author.clone(),
                    view,
                };
                if self.participants.get(session) == Some(&entry) {
                    return;
                }
                self.participants.insert(session.into(), entry);
                true
            }
            Some(_) => false,
            None => self.participants.remove(session).is_some(),
        };
        if changed {
            self.changed.send_replace(());
        }
    }

    fn owners(&mut self, author: &CommentAuthor, views: BTreeMap<String, DesignViewport>) {
        if views.len() > MAX_OWNER_VIEWS
            || views.iter().any(|(s, v)| !valid_session(s) || !v.valid())
        {
            return;
        }
        let had_owner = self.participants.keys().any(|k| k.starts_with("owner:"));
        if !had_owner && views.is_empty() {
            return;
        }
        self.participants
            .retain(|key, _| !key.starts_with("owner:"));
        for (session, view) in views {
            let session = format!("owner:{session}");
            self.participants.insert(
                session.clone(),
                DesignParticipant {
                    session,
                    author: author.clone(),
                    view,
                },
            );
        }
        self.changed.send_replace(());
    }

    fn list(&self) -> Vec<DesignParticipant> {
        self.participants.values().cloned().collect()
    }
}

async fn follow_changed(rx: &mut watch::Receiver<()>, after: tokio::time::Instant) {
    tokio::time::sleep_until(after).await;
    let _ = rx.changed().await;
}

/// What a reviewer's message does to the comments.
#[derive(Debug, PartialEq)]
pub enum Change {
    Upsert(Box<DesignComment>),
    Remove(Vec<String>),
    /// The reader opened this thread: nothing changes but their mentions in it are read.
    Seen(String),
}

/// Applies a reviewer's message to the comments, by the daemon's rules; `audience` says who a
/// comment may mention.
pub fn apply(
    comments: &[DesignComment],
    message: FromReviewer,
    me: &CommentAuthor,
    audience: &Audience,
    now: u64,
) -> Result<Change, String> {
    let find = |id: &str| {
        comments
            .iter()
            .find(|c| c.id == id)
            .ok_or_else(|| format!("no comment {id}"))
    };
    let changeable = |comment: &DesignComment| {
        if comment.author.email != me.email {
            return Err(format!(
                "only {} can change this comment",
                comment.author.name
            ));
        }
        if comment.sent.is_some() {
            return Err("this comment was sent to the agent: reply to it instead".into());
        }
        Ok(())
    };
    match message {
        FromReviewer::Add {
            screen,
            pin,
            quote,
            text,
            reply_to,
            mentions,
        } => {
            let text = text.trim();
            if text.is_empty() {
                return Err("a comment needs a text".into());
            }
            if text.len() > TEXT_MAX {
                return Err(format!("a comment is at most {TEXT_MAX} characters"));
            }
            if let Some(pin) = &pin
                && !((0.0..=100.0).contains(&pin.x) && (0.0..=100.0).contains(&pin.y))
            {
                return Err("a pin's x and y are percents of the screen, 0 to 100".into());
            }
            let quote = quote
                .map(|q| q.trim().to_string())
                .filter(|q| !q.is_empty() && reply_to.is_none());
            if quote
                .as_ref()
                .is_some_and(|q| q.chars().count() > QUOTE_MAX)
            {
                return Err(format!(
                    "a comment is on a passage of {QUOTE_MAX} characters at most: select less"
                ));
            }
            let (screen, pin) = match &reply_to {
                Some(parent_id) => {
                    let parent = find(parent_id)?;
                    if parent.reply_to.is_some() {
                        return Err("reply to the thread's first comment, not to a reply".into());
                    }
                    (parent.screen.clone(), None)
                }
                None => {
                    let screen = screen.trim_start_matches("./").to_string();
                    if screen.is_empty()
                        || screen.len() > SCREEN_MAX
                        || screen.contains(char::is_control)
                    {
                        return Err("a comment names a screen".into());
                    }
                    // Shown to nobody whole, and sent to the agent. A selector kept otherwise than
                    // as the page wrote it finds nothing: the pin then holds by its point alone.
                    let element = |PinElement { selector, text }: PinElement| {
                        let as_written = selector.chars().count() <= SELECTOR_MAX
                            && !selector.contains(char::is_control);
                        as_written.then(|| PinElement {
                            selector,
                            text: one_line(&text, ELEMENT_MAX),
                        })
                    };
                    let pin = pin.map(|pin| CommentPin {
                        element: pin.element.and_then(element),
                        ..pin
                    });
                    (screen, pin)
                }
            };
            Ok(Change::Upsert(Box::new(DesignComment {
                id: random_hex(8),
                screen,
                quote,
                pin,
                author: me.clone(),
                at: now,
                text: text.to_string(),
                reply_to,
                resolved: None,
                sent: None,
                mentions: audience.vet(&mentions, &me.email),
            })))
        }
        FromReviewer::Edit { id, text, mentions } => {
            let text = text.trim();
            if text.is_empty() {
                return Err("a comment needs a text".into());
            }
            if text.len() > TEXT_MAX {
                return Err(format!("a comment is at most {TEXT_MAX} characters"));
            }
            let comment = find(&id)?;
            changeable(comment)?;
            Ok(Change::Upsert(Box::new(DesignComment {
                text: text.to_string(),
                mentions: mentions.map_or_else(
                    || comment.mentions.clone(),
                    |mentions| audience.vet(&mentions, &me.email),
                ),
                ..comment.clone()
            })))
        }
        FromReviewer::Delete { id } => {
            let comment = find(&id)?;
            changeable(comment)?;
            let replies: Vec<&DesignComment> = comments
                .iter()
                .filter(|c| c.reply_to.as_deref() == Some(&id))
                .collect();
            if replies.iter().any(|r| r.sent.is_some()) {
                return Err(
                    "a reply of this comment was sent to the agent: resolve it instead".into(),
                );
            }
            Ok(Change::Remove(
                std::iter::once(id.clone())
                    .chain(replies.iter().map(|r| r.id.clone()))
                    .collect(),
            ))
        }
        FromReviewer::Resolve { id, resolved } => {
            let comment = find(&id)?;
            if comment.reply_to.is_some() {
                return Err("a reply is resolved with its thread".into());
            }
            Ok(Change::Upsert(Box::new(DesignComment {
                resolved: resolved.then(|| CommentResolved {
                    by: me.email.clone(),
                    at: now,
                }),
                ..comment.clone()
            })))
        }
        FromReviewer::Viewport { .. } => Err("A viewport cannot edit a comment".into()),
        FromReviewer::Seen { thread } => Ok(Change::Seen(thread)),
    }
}

pub(crate) fn comment_error(error: &anyhow::Error) -> String {
    if error.is::<crate::store::StorageFull>() {
        "This share is full. Your comment was not saved.".into()
    } else {
        "Could not save your comment. The share may have reached its comment limit.".into()
    }
}

fn text<T: serde::Serialize>(message: &T) -> Message {
    Message::Text(
        serde_json::to_string(message)
            .expect("messages serialize")
            .into(),
    )
}

/// The owner's daemon: a Hello with its Google ID token first, then its comments and its file
/// changes; reviewers' comments and who is viewing go back to it.
/// `room` is held until the hello came (`Service::admit`).
pub async fn daemon_socket(
    service: Arc<Service>,
    share_id: String,
    mut socket: WebSocket,
    room: Option<crate::Room>,
    meter: Option<crate::meter::MeterHandle>,
) {
    if let Some(meter) = &meter {
        meter.hello_only();
    }
    let hello = tokio::time::timeout(HELLO_TIMEOUT, socket.recv()).await;

    let Ok(Some(Ok(Message::Text(first)))) = hello else {
        let _ = socket
            .send(text(&ToDaemon::Refused {
                reason: "Say hello first".into(),
            }))
            .await;
        return;
    };
    let refused = |reason: String| ToDaemon::Refused { reason };
    let identity = match serde_json::from_str::<FromDaemon>(&first) {
        Ok(FromDaemon::Hello { id_token, version }) if version == SHARE_PROTOCOL_VERSION => {
            match service.identity_from_token(&id_token).await {
                Ok(identity) => identity,
                Err(reason) => {
                    let _ = socket.send(text(&refused(reason))).await;
                    return;
                }
            }
        }
        Ok(FromDaemon::Hello { version, .. }) => {
            let _ = socket
                .send(text(&refused(format!(
                    "This daemon speaks share protocol {version}; the service speaks {SHARE_PROTOCOL_VERSION}: update Chauffeur"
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
    let member = identity.hd.is_some() && identity.hd == service.config.member_domain;
    let _reservation = match &meter {
        Some(meter) => {
            if member {
                meter.free();
            } else {
                meter.bound(&service, &identity, crate::megabytes(MAX_MESSAGE));
            }
            None
        }
        None => match service
            .account_room(&identity, crate::megabytes(MAX_MESSAGE))
            .await
        {
            Ok(room) => room,
            Err(_) => return,
        },
    };
    let mut access = service.access.subscribe();
    let share = match service.store.share(&share_id) {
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

    let id = service.next_connection();
    let (tx, mut rx) = mpsc::channel::<ToDaemon>(64);
    let mut follow = service.with_live(&share_id, |live| {
        live.follow.owners(&identity.author(), BTreeMap::new());
        if let Some((_, old)) = live.daemon.replace((id, tx)) {
            let _ = old.try_send(ToDaemon::Refused {
                reason: "Another connection of this daemon took the share over".into(),
            });
        }
        live.follow.subscribe()
    });
    let welcome = ToDaemon::Welcome {
        share: service.status(&share),
    };
    if socket.send(text(&welcome)).await.is_err() {
        leave_daemon(&service, &share_id, id);
        return;
    }
    service.tell_reviewers(
        &share_id,
        &ToReviewer::Live {
            online: true,
            last_push_at: share.last_push_at,
        },
    );
    tracing::info!(share = share_id, owner = identity.email, "daemon connected");

    let mut following_enabled = false;
    let mut after = tokio::time::Instant::now();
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
            _ = follow_changed(&mut follow, after), if following_enabled => {
                let participants = service.with_live(&share_id, |l| l.follow.list());
                if socket.send(text(&ToDaemon::Participants { participants })).await.is_err() { break }
                after = tokio::time::Instant::now() + VIEW_INTERVAL;
            }
            outgoing = rx.recv() => {
                let Some(message) = outgoing else { break };
                if rx.is_closed() && !matches!(message,ToDaemon::Refused { .. }) {break;}
                let last = matches!(message, ToDaemon::Refused { .. });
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
                if matches!(message, Message::Close(_)) { break }
                let Message::Text(body) = message else { continue };
                let _taken = meter.as_ref().map(|m| m.received());
                if body.len() > MAX_MESSAGE {
                    break;
                }
                let message = match design_message(&body) {
                    Ok(Some(message)) => message,
                    Ok(None) => continue,
                    Err(_) => {
                        let reason = "The service could not accept this update. Check the comment limit.";
                        let _ = socket.send(text(&refused(reason.into()))).await;
                        break;
                    }
                };
                drop(body);
                match message {
                    FromDaemon::Hello { .. } => {}
                    FromDaemon::Follow => following_enabled = share.document.is_none(),
                    FromDaemon::Viewports { views } => {
                        if following_enabled {
                            service.with_live(&share_id, |live| {
                                if live.daemon.as_ref().is_some_and(|(current,_)| *current == id) {
                                    live.follow.owners(&identity.author(), views);
                                }
                            });
                        }
                    }
                    FromDaemon::Comments { comments } => {
                        let Ok(Some(share)) = service.store.share(&share_id) else { continue };
                        if share.stopped() { continue; }
                        let stored = service.store.comments(&share_id).unwrap_or_default();
                        let comments = mentions::from_daemon(comments, &stored, &service.audience(&share));
                        if let Err(error)=service.store.replace_comments(&share_id,&comments) {
                            let _=socket.send(text(&refused(comment_error(&error)))).await;
                            break;
                        }
                        service.sync_mentions(&share_id);
                        let now = now_ms();
                        let _ = service.store.touch_push(&share_id, now);
                        service.with_live(&share_id, |live| {
                            for page in &live.reviewers {
                                let _ = page.tx.send(crate::PageUpdate::Refresh);
                            }
                        });
                    }
                    FromDaemon::Changed { changed, removed } => {
                        let now = now_ms();
                        let _ = service.store.touch_push(&share_id, now);
                        service.tell_reviewers(&share_id, &ToReviewer::Files { changed, removed });
                        service.tell_reviewers(&share_id, &ToReviewer::Live { online: true, last_push_at: Some(now) });
                    }
                }
            }
        }
    }
    if !leave_daemon(&service, &share_id, id) {
        return;
    }
    let last_push_at = service
        .store
        .share(&share_id)
        .ok()
        .flatten()
        .and_then(|s| s.last_push_at);
    service.tell_reviewers(
        &share_id,
        &ToReviewer::Live {
            online: false,
            last_push_at,
        },
    );
    tracing::info!(share = share_id, "daemon left");
}

fn leave_daemon(service: &Service, share_id: &str, id: u64) -> bool {
    service.with_live(share_id, |live| {
        if live
            .daemon
            .as_ref()
            .is_none_or(|(current, _)| *current == id)
        {
            live.daemon = None;
            let before = live.follow.participants.len();
            live.follow
                .participants
                .retain(|s, _| !s.starts_with("owner:"));
            if live.follow.participants.len() != before {
                live.follow.changed.send_replace(());
            }
            return true;
        }
        false
    })
}

impl Service {
    fn announce_viewers(&self, share_id: &str) {
        let viewers = self.viewers(share_id);
        self.tell_reviewers(
            share_id,
            &ToReviewer::Viewers {
                viewers: viewers.clone(),
            },
        );
        self.tell_daemon(share_id, ToDaemon::Viewers { viewers });
    }
}

/// A reviewer's page, already signed in and named on the share: the snapshot first, then what
/// changes; their comments come up and go to everyone.
pub async fn reviewer_socket(
    service: Arc<Service>,
    share_id: String,
    identity: Identity,
    mut socket: WebSocket,
) {
    let _page = match service.page(&identity) {
        Ok(page) => page,
        Err(error) => {
            let _ = socket
                .send(text(&ToReviewer::Refused { reason: error.1 }))
                .await;
            return;
        }
    };
    let Ok(share) = service.viewable(&share_id, &identity) else {
        return;
    };
    let owner = share.owner.email;
    let Ok(room) = service
        .snapshot_room(&share_id, &owner, &identity, false)
        .await
    else {
        return;
    };
    let mut access = service.access.subscribe();
    let Ok(share) = service.viewable(&share_id, &identity) else {
        return;
    };
    let Ok(snapshot) = service.snapshot(&share, &identity) else {
        return;
    };
    let id = service.next_connection();
    let (tx, mut rx) = tokio::sync::broadcast::channel(8);
    let mut follow = service.with_live(&share_id, |live| {
        live.reviewers.push(crate::ReviewerConnection {
            id,
            identity: identity.clone(),
            tx,
        });
        live.follow.subscribe()
    });
    if socket
        .send(text(&ToReviewer::Snapshot { snapshot }))
        .await
        .is_err()
    {
        leave_reviewer(&service, &share_id, id);
        return;
    }
    drop(room);
    service.announce_viewers(&share_id);
    let me = identity.author();
    let session = format!("reviewer:{id}");
    let mut pending_view = None;
    let mut publish_after = tokio::time::Instant::now();
    let mut after = tokio::time::Instant::now();
    let mut ping = tokio::time::interval(PING_EVERY);
    ping.tick().await;
    loop {
        tokio::select! {
            _ = crate::moderation::changed(&mut access, Some(&identity.email)) => {
                if service.viewable(&share_id, &identity).is_err() {
                    let _ = socket.send(text(&ToReviewer::Refused { reason: "Access ended. Open the link again to check your access.".into() })).await;
                    break;
                }
            }
            _ = tokio::time::sleep_until(publish_after), if pending_view.is_some() => {
                if service.viewable(&share_id, &identity).is_err() {
                    let _ = socket.send(text(&ToReviewer::Refused { reason: "This share is no longer open to you".into() })).await;
                    break;
                }
                if let Some(view) = pending_view.take() {
                    service.with_live(&share_id, |live| live.follow.reviewer(&session, &me, view));
                }
                publish_after = tokio::time::Instant::now() + VIEW_INTERVAL;
            }
            _ = follow_changed(&mut follow, after), if share.document.is_none() => {
                if service.viewable(&share_id, &identity).is_err() {
                    let _ = socket.send(text(&ToReviewer::Refused { reason: "This share is no longer open to you".into() })).await;
                    break;
                }
                let participants = service.with_live(&share_id, |l| l.follow.list());
                if socket.send(text(&ToReviewer::Participants { session: session.clone(), participants })).await.is_err() {break}
                after = tokio::time::Instant::now() + VIEW_INTERVAL;
            }
            outgoing = rx.recv() => {
                let Ok(update) = outgoing else { break };
                let (message, last, _room) = match update {
                    crate::PageUpdate::Message(message, last) => (message, last, None),
                    crate::PageUpdate::Refresh => {
                        let Ok(room) = service.snapshot_room(&share_id, &owner, &identity, false).await else { break };
                        let Ok(share) = service.viewable(&share_id, &identity) else { break };
                        let Ok(snapshot) = service.snapshot(&share, &identity) else { break };
                        let message = text(&ToReviewer::Snapshot { snapshot });
                        (message, false, room)
                    }
                };
                if socket.send(message).await.is_err() || last { break; }
            }
            _ = ping.tick() => {
                if socket.send(Message::Ping(Vec::new().into())).await.is_err() {
                    break;
                }
            }
            incoming = socket.recv() => {
                let Some(Ok(message)) = incoming else { break };
                if matches!(message, Message::Close(_)) { break }
                let Message::Text(body) = message else { continue };
                if body.len() > MAX_MESSAGE {
                    break;
                }
                let Ok(message) = serde_json::from_str::<FromReviewer>(&body) else { continue };
                if let FromReviewer::Viewport { view } = message {
                    if share.document.is_none() && view.as_ref().is_none_or(DesignViewport::valid) {
                        pending_view = Some(view);
                    }
                    continue;
                }
                // The share may have been stopped, or the reviewer taken off, since the snapshot.
                if service.viewable(&share_id, &identity).is_err() {
                    let _ = socket.send(text(&ToReviewer::Refused { reason: "This share is no longer open to you".into() })).await;
                    break;
                }
                let Ok(comments) = service.store.comments(&share_id) else { continue };
                let Ok(Some(share)) = service.store.share(&share_id) else { continue };
                match apply(&comments, message, &me, &service.audience(&share), now_ms()) {
                    Ok(Change::Upsert(comment)) => {
                        let comment = *comment;
                        if let Err(error)=service.store.upsert_comment(&share_id,&comment) {
                            let _=socket.send(text(&ToReviewer::Error{reason:comment_error(&error)})).await;
                            continue;
                        }
                        service.tell_reviewers(&share_id, &ToReviewer::Comment { comment: comment.clone() });
                        service.tell_daemon(&share_id, ToDaemon::Comment { comment });
                        service.sync_mentions(&share_id);
                    }
                    Ok(Change::Remove(ids)) => {
                        if service.store.delete_comments(&share_id, &ids).is_err() {
                            continue;
                        }
                        for id in ids {
                            service.tell_reviewers(&share_id, &ToReviewer::CommentRemoved { id: id.clone() });
                            service.tell_daemon(&share_id, ToDaemon::CommentRemoved { id });
                        }
                        service.sync_mentions(&share_id);
                    }
                    Ok(Change::Seen(thread)) => service.see_thread(MentionPlace::Design, &share_id, &thread, &identity),
                    Err(reason) => {
                        // Refused for this message only: the page tells the reviewer and goes on.
                        let _ = socket.send(text(&ToReviewer::Error { reason })).await;
                    }
                }
            }
        }
    }
    leave_reviewer(&service, &share_id, id);
    service.announce_viewers(&share_id);
}

fn leave_reviewer(service: &Service, share_id: &str, id: u64) {
    service.with_live(share_id, |live| {
        live.reviewers.retain(|r| r.id != id);
        if live
            .follow
            .participants
            .remove(&format!("reviewer:{id}"))
            .is_some()
        {
            live.follow.changed.send_replace(());
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use chauffeur_protocol::client::{CommentPin, CommentSent};

    fn alice() -> CommentAuthor {
        CommentAuthor {
            name: "Alice".into(),
            email: "alice@example.com".into(),
        }
    }

    fn carol() -> CommentAuthor {
        CommentAuthor {
            name: "Carol".into(),
            email: "carol@example.com".into(),
        }
    }

    fn thread(id: &str, author: CommentAuthor, sent: bool) -> DesignComment {
        DesignComment {
            id: id.into(),
            screen: "a.html".into(),
            quote: None,
            pin: None,
            author,
            at: 1,
            text: "first".into(),
            reply_to: None,
            resolved: None,
            sent: sent.then_some(CommentSent { at: 2 }),
            mentions: Vec::new(),
        }
    }

    /// A share of Carol's, named to Alice.
    fn audience() -> Audience {
        Audience::of(
            &crate::store::ShareRow {
                id: "s1".into(),
                owner: carol(),
                title: "CTA".into(),
                created_at: 1,
                stopped_at: None,
                last_push_at: None,
                reviewers: vec!["alice@example.com".into()],
                team_domain: None,
                document: None,
            },
            &std::collections::HashMap::new(),
        )
    }

    #[test]
    fn a_reviewer_s_passage_stays_on_a_thread_of_a_markdown_file_never_on_a_reply() {
        let add = |quote: &str, reply_to: Option<&str>| {
            apply(
                &[thread("t1", carol(), true)],
                FromReviewer::Add {
                    screen: "plan.md".into(),
                    pin: None,
                    quote: Some(quote.into()),
                    text: "why?".into(),
                    reply_to: reply_to.map(str::to_string),
                    mentions: Vec::new(),
                },
                &alice(),
                &audience(),
                5,
            )
        };
        let Ok(Change::Upsert(thread)) = add("  Ship it ", None) else {
            panic!("a thread on a passage")
        };
        assert_eq!(thread.quote.as_deref(), Some("Ship it"));
        let Ok(Change::Upsert(reply)) = add("Ship it", Some("t1")) else {
            panic!("a reply")
        };
        assert_eq!(reply.quote, None);
        assert!(add(&"x".repeat(QUOTE_MAX + 1), None).is_err());
    }

    #[test]
    fn a_pin_keeps_its_element_as_the_page_names_it_or_holds_by_its_point_alone() {
        let pinned = |selector: &str, text: &str| {
            let element = PinElement {
                selector: selector.into(),
                text: text.into(),
            };
            let added = apply(
                &[],
                FromReviewer::Add {
                    screen: "a.html".into(),
                    pin: Some(CommentPin {
                        x: 10.0,
                        y: 20.0,
                        element: Some(element),
                    }),
                    quote: None,
                    text: "too low".into(),
                    reply_to: None,
                    mentions: Vec::new(),
                },
                &alice(),
                &audience(),
                5,
            );
            let Ok(Change::Upsert(comment)) = added else {
                panic!("a thread on a point")
            };
            comment.pin.unwrap().element
        };
        // Six levels, each with two long classes.
        let level = r"div.grid-cols-\[minmax\(0\,1fr\)_20rem\].hover\:bg-surface:nth-of-type(12)";
        let deep = [level; 6].join(" > ");
        assert!(deep.len() > 2 * ELEMENT_MAX);
        let element = pinned(&deep, "Pay\n\n  now").unwrap();
        assert_eq!((element.selector, element.text), (deep, "Pay now".into()));
        let text = pinned("h1", &"x".repeat(ELEMENT_MAX + 1)).unwrap().text;
        assert_eq!(
            text.chars().count(),
            ELEMENT_MAX + 1,
            "cut, with an ellipsis"
        );
        assert_eq!(pinned("#a\u{a0}b", "").unwrap().selector, "#a\u{a0}b");
        for not_kept in [&*"a".repeat(SELECTOR_MAX + 1), "h1\n- `x`"] {
            assert_eq!(pinned(not_kept, "Pay"), None);
        }
    }

    #[test]
    fn a_reviewer_adds_a_thread_or_a_reply_on_the_thread_s_screen() {
        let existing = vec![thread("t1", carol(), true)];
        let added = apply(
            &existing,
            FromReviewer::Add {
                screen: "./b.html".into(),
                pin: Some(CommentPin {
                    x: 10.0,
                    y: 20.0,
                    element: None,
                }),
                quote: None,
                text: " too low ".into(),
                reply_to: None,
                mentions: Vec::new(),
            },
            &alice(),
            &audience(),
            5,
        )
        .unwrap();
        let Change::Upsert(comment) = added else {
            panic!("{added:?}")
        };
        assert_eq!(
            (comment.screen.as_str(), comment.text.as_str(), comment.at),
            ("b.html", "too low", 5)
        );
        assert_eq!(comment.author, alice());
        let Change::Upsert(reply) = apply(
            &existing,
            FromReviewer::Add {
                screen: "".into(),
                pin: None,
                quote: None,
                text: "seen".into(),
                reply_to: Some("t1".into()),
                mentions: Vec::new(),
            },
            &alice(),
            &audience(),
            6,
        )
        .unwrap() else {
            panic!()
        };
        assert_eq!(
            (reply.screen.as_str(), reply.reply_to.as_deref()),
            ("a.html", Some("t1"))
        );
        assert!(
            apply(
                &existing,
                FromReviewer::Add {
                    screen: "a.html".into(),
                    pin: None,
                    quote: None,
                    text: " ".into(),
                    reply_to: None,
                    mentions: Vec::new(),
                },
                &alice(),
                &audience(),
                6
            )
            .is_err()
        );
        assert!(
            apply(
                &existing,
                FromReviewer::Add {
                    screen: "a.html".into(),
                    pin: None,
                    quote: None,
                    text: "x".into(),
                    reply_to: Some("nope".into()),
                    mentions: Vec::new(),
                },
                &alice(),
                &audience(),
                6
            )
            .is_err()
        );
        assert!(
            apply(
                &existing,
                FromReviewer::Add {
                    screen: "a.html".into(),
                    pin: Some(CommentPin {
                        x: 101.0,
                        y: 0.0,
                        element: None
                    }),
                    quote: None,
                    text: "x".into(),
                    reply_to: None,
                    mentions: Vec::new(),
                },
                &alice(),
                &audience(),
                6
            )
            .is_err()
        );
    }

    #[test]
    fn only_the_author_edits_or_removes_until_sent_and_anyone_resolves() {
        let comments = vec![
            thread("mine", alice(), false),
            thread("sent", alice(), true),
            thread("theirs", carol(), false),
        ];
        let Change::Upsert(edited) = apply(
            &comments,
            FromReviewer::Edit {
                id: "mine".into(),
                text: "better".into(),
                mentions: None,
            },
            &alice(),
            &audience(),
            9,
        )
        .unwrap() else {
            panic!()
        };
        assert_eq!(edited.text, "better");
        assert!(
            apply(
                &comments,
                FromReviewer::Edit {
                    id: "sent".into(),
                    text: "x".into(),
                    mentions: None,
                },
                &alice(),
                &audience(),
                9
            )
            .is_err()
        );
        assert!(
            apply(
                &comments,
                FromReviewer::Edit {
                    id: "theirs".into(),
                    text: "x".into(),
                    mentions: None,
                },
                &alice(),
                &audience(),
                9
            )
            .is_err()
        );
        assert_eq!(
            apply(
                &comments,
                FromReviewer::Delete { id: "mine".into() },
                &alice(),
                &audience(),
                9
            )
            .unwrap(),
            Change::Remove(vec!["mine".into()])
        );
        assert!(
            apply(
                &comments,
                FromReviewer::Delete {
                    id: "theirs".into()
                },
                &alice(),
                &audience(),
                9
            )
            .is_err()
        );
        let Change::Upsert(resolved) = apply(
            &comments,
            FromReviewer::Resolve {
                id: "theirs".into(),
                resolved: true,
            },
            &alice(),
            &audience(),
            9,
        )
        .unwrap() else {
            panic!()
        };
        assert_eq!(
            resolved.resolved.as_ref().map(|r| r.by.as_str()),
            Some("alice@example.com")
        );
    }

    #[test]
    fn removing_a_thread_takes_its_replies_unless_one_was_sent() {
        let mut reply = thread("r1", carol(), false);
        reply.reply_to = Some("mine".into());
        let comments = vec![thread("mine", alice(), false), reply.clone()];
        assert_eq!(
            apply(
                &comments,
                FromReviewer::Delete { id: "mine".into() },
                &alice(),
                &audience(),
                9
            )
            .unwrap(),
            Change::Remove(vec!["mine".into(), "r1".into()])
        );
        reply.sent = Some(CommentSent { at: 3 });
        let comments = vec![thread("mine", alice(), false), reply];
        assert!(
            apply(
                &comments,
                FromReviewer::Delete { id: "mine".into() },
                &alice(),
                &audience(),
                9
            )
            .is_err()
        );
        assert!(
            apply(
                &comments,
                FromReviewer::Resolve {
                    id: "r1".into(),
                    resolved: true
                },
                &alice(),
                &audience(),
                9
            )
            .is_err()
        );
    }
}
