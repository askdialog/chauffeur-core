//! What became of each message a chat shows, until its agent has it (docs/SPEC.md, story 15). It is
//! recorded in the chat's row before it is logged, and in doubt before an agent is given it, so that
//! neither an agent that does not start nor a daemon that stops loses it, or gives it twice. What
//! the agent did not get goes before the user's next message, or when they ask (`retry`), never by
//! itself.

use super::*;

/// A message logged in its chat, for its agent.
pub(super) struct Delivery {
    pub release_url: Option<String>,
    pub text: String,
    pub attachments: Vec<Attachment>,
    pub message_id: String,
    /// The seq of the user's message before it, and its own.
    pub since: i64,
    pub sent: i64,
    /// An agent at work reads it at once (`send_now`), whenever it gets it.
    pub read_now: bool,
    /// An answer to the question the agent was cut on (`answer_kept`): it goes before the rest.
    pub answers: bool,
}

impl Delivery {
    /// Sent again word for word, with the same files.
    fn repeats(&self, earlier: &Delivery) -> bool {
        self.text.trim() == earlier.text.trim()
            && attachments::same(&self.attachments, &earlier.attachments)
    }
}

/// Which of the messages an agent did not get it is given.
#[derive(Clone, Copy)]
pub(super) enum Lost<'a> {
    /// None of them: no user asked for what is sent.
    Nothing,
    /// Those it did not get for sure.
    Sure,
    /// Those, and this one, which it may have read: the user said so.
    SureAnd(&'a str),
    Only(&'a str),
}

impl Lost<'_> {
    fn takes(&self, message: &UndeliveredMessage) -> bool {
        let named = |id: &str| message.message_id == id;
        match self {
            Lost::Nothing => false,
            Lost::Sure => !message.in_doubt,
            Lost::SureAnd(id) => !message.in_doubt || named(id),
            Lost::Only(id) => named(id),
        }
    }
}

/// A message on its way to its agent.
#[derive(Default)]
pub(super) struct Underway {
    /// The agents' process was asked to give it, and says what becomes of it.
    asked: bool,
    /// The agent may have read it before this try: in doubt until it has it.
    doubted: bool,
}

impl ChatManager {
    /// Records a message about to be logged: on its way, and not received should the daemon stop.
    pub(super) fn track(&self, chat_id: &str, message_id: &str) -> Result<()> {
        self.underway
            .lock()
            .unwrap()
            .entry(chat_id.to_string())
            .or_default()
            .insert(message_id.to_string(), Underway::default());
        self.d().store.change_undelivered(chat_id, |messages| {
            messages.push(UndeliveredMessage {
                message_id: message_id.to_string(),
                in_doubt: false,
            });
        })
    }

    /// Before the agents' process is asked to give the message: in doubt from then on, whatever
    /// stops, until it says what became of it or refuses it.
    pub(super) fn asked(&self, chat: &ChatInfo, message_id: &str) -> Result<()> {
        let recorded = self.d().store.change_undelivered(&chat.id, |messages| {
            for message in messages.iter_mut().filter(|m| m.message_id == message_id) {
                message.in_doubt = true;
            }
        });
        if let Err(error) = recorded {
            let reason = format!(
                "Could not save the message's delivery status, try sending again: {error:#}"
            );
            // A failed session start already reports its error in the chat.
            if self.is_live(&chat.id) {
                self.notice(chat, NoticeLevel::Error, reason.clone());
            }
            return Err(Error::Unavailable(reason));
        }
        if let Some(messages) = self.underway.lock().unwrap().get_mut(&chat.id)
            && let Some(message) = messages.get_mut(message_id)
        {
            message.asked = true;
        }
        Ok(())
    }

    /// The agent has the message, or the user took it back.
    pub(super) fn settled(&self, chat_id: &str, message_id: &str) {
        self.arrived(chat_id, message_id);
        let forgotten = self.d().store.change_undelivered(chat_id, |messages| {
            messages.retain(|message| message.message_id != message_id);
        });
        if let Err(error) = forgotten {
            tracing::warn!(%error, chat = chat_id, "could not record that a message reached its agent");
        }
    }

    fn arrived(&self, chat_id: &str, message_id: &str) {
        let mut underway = self.underway.lock().unwrap();
        if let Some(messages) = underway.get_mut(chat_id) {
            messages.remove(message_id);
            if messages.is_empty() {
                underway.remove(chat_id);
            }
        }
    }

    /// The agent did not get the message, or may not have (`in_doubt`, or before this try): the chat
    /// says so.
    pub(super) fn not_received(&self, chat_id: &str, message_id: &str, in_doubt: bool) {
        let doubted = (self.underway.lock().unwrap().get(chat_id))
            .and_then(|messages| messages.get(message_id))
            .is_some_and(|message| message.doubted);
        let in_doubt = in_doubt || doubted;
        let recorded = self.d().store.change_undelivered(chat_id, |messages| {
            match messages.iter_mut().find(|m| m.message_id == message_id) {
                Some(message) => message.in_doubt = in_doubt,
                None => messages.push(UndeliveredMessage {
                    message_id: message_id.to_string(),
                    in_doubt,
                }),
            }
        });
        if let Err(error) = recorded {
            tracing::warn!(%error, chat = chat_id, "could not record that a message did not reach its agent");
        }
        self.arrived(chat_id, message_id);
        self.publish_chat(chat_id);
    }

    pub(super) fn publish_chat(&self, chat_id: &str) {
        if let Ok(chat) = self.current(chat_id) {
            self.d()
                .events
                .registry(RegistryEvent::ChatUpserted { chat });
        }
    }

    /// The message never goes to the agent, and leaves the chat.
    pub(super) fn take_back(&self, chat: &ChatInfo, message_id: &str) {
        self.settled(&chat.id, message_id);
        self.d().events.chat(
            &chat.workspace_id,
            &chat.id,
            ChatEvent::UserMessageWithdrawn {
                message_id: message_id.to_string(),
            },
        );
        self.publish_chat(&chat.id);
    }

    /// Takes back the user's answers to what a run proposed that did not reach it, or may not have:
    /// the change waits for another.
    pub(crate) fn take_back_answers(&self, chat_id: &str) -> Result<()> {
        let chat = self.current(chat_id)?;
        for message in self.undelivered(&chat, |_| true)? {
            if crate::proposals::is_answer(&message.text) {
                self.take_back(&chat, &message.message_id);
            }
        }
        Ok(())
    }

    /// Every session is gone, without a word on the messages they were asked to give.
    pub(super) fn sessions_gone(&self) {
        self.underway.lock().unwrap().retain(|_, messages| {
            messages.retain(|_, message| !message.asked);
            !messages.is_empty()
        });
    }

    /// Forgets a message the agent did not get for sure, unless it is on its way again: whether the
    /// user can take it back.
    pub(super) fn forget_lost(&self, chat_id: &str, message_id: &str) -> Result<bool> {
        // Held to the end, as in `set_off`: it goes, or is taken back, never both.
        let underway = self.underway.lock().unwrap();
        if (underway.get(chat_id)).is_some_and(|messages| messages.contains_key(message_id)) {
            return Ok(false);
        }
        let mut forgotten = false;
        self.d().store.change_undelivered(chat_id, |messages| {
            messages.retain(|message| {
                let lost = message.message_id == message_id && !message.in_doubt;
                forgotten |= lost;
                !lost
            });
        })?;
        Ok(forgotten)
    }

    /// Those of the messages the agent did not get that `lost` names, on their way from now on.
    fn set_off(&self, chat_id: &str, lost: Lost<'_>) -> Result<Vec<Delivery>> {
        let mut messages =
            self.undelivered(&self.current(chat_id)?, |message| lost.takes(message))?;
        if messages.is_empty() {
            return Ok(messages);
        }
        let mut underway = self.underway.lock().unwrap();
        let recorded = self.d().store.chat(chat_id)?.map(|chat| chat.undelivered);
        let recorded = recorded.unwrap_or_default();
        // One the user took back meanwhile does not go.
        messages.retain(|message| {
            let Some(lost) = (recorded.iter()).find(|lost| lost.message_id == message.message_id)
            else {
                return false;
            };
            let message = Underway {
                asked: false,
                doubted: lost.in_doubt,
            };
            underway
                .entry(chat_id.to_string())
                .or_default()
                .insert(lost.message_id.clone(), message);
            true
        });
        drop(underway);
        self.publish_chat(chat_id);
        Ok(messages)
    }

    /// Those of the messages the agent did not get that are `wanted`, as they were sent, oldest
    /// first.
    fn undelivered(
        &self,
        chat: &ChatInfo,
        wanted: impl Fn(&UndeliveredMessage) -> bool,
    ) -> Result<Vec<Delivery>> {
        let d = self.d();
        let wanted: HashSet<&str> = chat
            .undelivered
            .iter()
            .filter(|message| wanted(message))
            .map(|message| message.message_id.as_str())
            .collect();
        if wanted.is_empty() {
            return Ok(Vec::new());
        }
        let folder = d.workspaces.row(&chat.workspace_id)?.path;
        let mut found = Vec::new();
        let mut since = 0;
        for envelope in d.store.events_of_type_after(&chat.id, "user_message", 0)? {
            let sent = envelope.seq.unwrap_or(0);
            if let Event::Chat {
                event:
                    ChatEvent::UserMessage {
                        text,
                        attachments,
                        message_id: Some(message_id),
                        answers_to,
                        released_prs,
                        ..
                    },
                ..
            } = envelope.event
                && wanted.contains(message_id.as_str())
            {
                found.push(Delivery {
                    release_url: released_prs.map(|r| r.url),
                    text,
                    attachments: attachments::moved_to(&folder, attachments.unwrap_or_default()),
                    message_id,
                    since,
                    sent,
                    read_now: false,
                    answers: answers_to.is_some(),
                });
            }
            since = sent;
        }
        Ok(found)
    }

    /// Of what the agent of `source` did not get, what a fork of it shows (`up_to` where it ends)
    /// and its own agent lacks as well: another one (`across`) reads those in doubt in the
    /// conversation it is handed.
    pub(super) fn undelivered_in_fork(
        &self,
        source: &ChatInfo,
        up_to: Option<i64>,
        across: bool,
    ) -> Result<Vec<UndeliveredMessage>> {
        let mut messages = source.undelivered.clone();
        if across {
            messages.retain(|message| !message.in_doubt);
        }
        let Some(up_to) = up_to.filter(|_| !messages.is_empty()) else {
            return Ok(messages);
        };
        for later in self
            .d()
            .store
            .events_of_type_after(&source.id, "user_message", up_to)?
        {
            if let Event::Chat {
                event:
                    ChatEvent::UserMessage {
                        message_id: Some(later),
                        ..
                    },
                ..
            } = later.event
            {
                messages.retain(|message| message.message_id != later);
            }
        }
        Ok(messages)
    }

    /// Whether the agent of a chat did not get some of its messages for sure.
    pub(super) fn lacks_messages(&self, chat_id: &str) -> Result<bool> {
        let chat = self.current(chat_id)?;
        Ok(chat.undelivered.iter().any(|message| !message.in_doubt))
    }

    /// Gives the agent the messages it did not get that `lost` names, then `message`, in the order
    /// they were sent but for an answer to its question, first, each as it was, starting its session
    /// if needed.
    pub(super) async fn hand_over(
        &self,
        chat_id: &str,
        message: Option<Delivery>,
        lost: Lost<'_>,
        admission: &crate::workspace_execution::Admission,
    ) -> Result<ChatInfo> {
        let read_now = message.as_ref().is_some_and(|message| message.read_now);
        let lock = self.agent_lock(chat_id);
        let guard = lock.lock().await;
        let waits = self
            .give_in_order(chat_id, message, lost, admission)
            .await?;
        drop(guard);
        // Should it fail, the message went all the same, and shows a "Send now" of its own.
        if read_now
            && waits
            && let Err(error) = self.send_now(chat_id).await
        {
            tracing::warn!(%error, chat = chat_id, "could not have a queued message read at once");
        }
        self.current(chat_id)
    }

    /// As `hand_over`, for a caller that holds the chat's agent lock. Whether the agent keeps the
    /// last one for its next step.
    pub(super) async fn give_in_order(
        &self,
        chat_id: &str,
        message: Option<Delivery>,
        lost: Lost<'_>,
        admission: &crate::workspace_execution::Admission,
    ) -> Result<bool> {
        let mut messages = self.set_off(chat_id, lost).unwrap_or_else(|error| {
            tracing::warn!(%error, chat = chat_id, "could not read the messages an agent did not get");
            Vec::new()
        });
        messages.extend(message);
        messages.sort_by_key(|message| !message.answers);
        let mut repeated: Vec<&Delivery> = Vec::new();
        let mut alone = true;
        let mut waits = false;
        for (at, message) in messages.iter().enumerate() {
            // Sent again word for word, it goes once: with the last of them.
            if messages[at + 1..]
                .iter()
                .any(|later| later.repeats(message))
            {
                repeated.push(message);
                continue;
            }
            match self.give(chat_id, message, alone, admission).await {
                Ok(kept) => waits = kept,
                Err(error) => {
                    let unanswered = matches!(error, Error::Unanswered(_));
                    for left in repeated.into_iter().chain(&messages[at..]) {
                        let in_doubt = unanswered && left.repeats(message);
                        self.not_received(chat_id, &left.message_id, in_doubt);
                    }
                    return Err(Error::Undelivered(format!("{error:#}")));
                }
            }
            alone = false;
            repeated.retain(|earlier| {
                let same = message.repeats(earlier);
                if same {
                    self.settled(chat_id, &earlier.message_id);
                }
                !same
            });
        }
        Ok(waits)
    }

    /// Gives the agent the messages it did not get, which the chat shows, and with them `again`, one
    /// it may have read. An error when it could not start: they stay as they are.
    pub async fn retry(&self, key: &str, again: Option<&str>) -> Result<ChatInfo> {
        self.took_part(key)?;
        self.give_lost(key, again.map_or(Lost::Sure, Lost::SureAnd))
            .await
    }

    pub(super) async fn give_lost(&self, key: &str, lost: Lost<'_>) -> Result<ChatInfo> {
        let chat = self.resolve(key)?;
        let admission = self.d().execution.admit(&chat.workspace_id)?;
        self.require_native_context(&chat.id)?;
        self.editable_workspace(&chat, false)?;
        if chat.closed {
            self.set_closed(&chat.id, false)?;
        }
        self.touch(&chat.id);
        self.hand_over(&chat.id, None, lost, &admission).await
    }

    /// What a client is answered about a message its chat keeps, its agent not having got it: the
    /// chat, which says so. Told of an error, the user would send it again.
    pub fn kept(&self, key: &str, sent: Result<ChatInfo>) -> Result<ChatInfo> {
        match sent {
            Err(Error::Undelivered(_)) => self.resolve(key),
            sent => sent,
        }
    }
}
