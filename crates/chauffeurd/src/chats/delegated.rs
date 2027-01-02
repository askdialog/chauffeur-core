//! What Chauffeur keeps of a delegated chat (story 49) from one run to the next: whether its parent
//! is owed its answer, and whether the user took part in it, without which it leaves the tabs once
//! its parent has that answer (docs/adr/delegated-chats-close-once-answered.md). And what an agent
//! does from its shell with the chats it delegates.

use chauffeur_protocol::client::ClientCall;

use super::*;

/// The `delegate` tool as its calls are logged, whatever the agent.
const DELEGATE_TOOL: &str = "mcp__chauffeur__delegate";
/// What a call that waits no longer returns, in the sidecar's words: no answer.
const ANSWER_TO_COME: &str = "works on: its answer will come";

/// An agent's call about the chats it delegates, answered here, or any other, to handle as usual.
pub(crate) enum AgentCall {
    Answered(serde_json::Value),
    Other(Box<ClientCall>),
}

impl ChatManager {
    /// The user took part in a chat: they wrote in it, had its agent given what it did not get, were
    /// asked something, or opened it again. A delegated one stays among the tabs once it has
    /// answered.
    pub fn took_part(&self, key: &str) -> Result<()> {
        let chat = self.resolve(key)?;
        if chat.parent_chat.is_some() {
            self.d().store.set_user_took_part(&chat.id, true)?;
        }
        Ok(())
    }

    /// Whether the user took part in a delegated chat; one from before Chauffeur kept it is judged
    /// once, from its log: something was asked of them there, or a message is no task its parent
    /// gave it.
    pub(super) fn user_took_part(&self, chat: &ChatInfo) -> Result<bool> {
        let d = self.d();
        if let Some(took_part) = d.store.delegated_chat(&chat.id)?.user_took_part {
            return Ok(took_part);
        }
        let mut took_part = false;
        for asked in REQUESTS {
            took_part |= !d.store.last_events_of_type(&chat.id, asked, 1)?.is_empty();
        }
        let tasks = self.tasks_given_by(chat.parent_chat.as_deref().unwrap_or_default())?;
        let messages = d.store.events_of_type_after(&chat.id, "user_message", 0)?;
        took_part |= !messages.iter().all(|message| {
            matches!(&message.event, Event::Chat { event: ChatEvent::UserMessage { text, .. }, .. }
                if tasks.values().any(|task| task == text.trim()))
        });
        d.store.set_user_took_part(&chat.id, took_part)?;
        Ok(took_part)
    }

    /// The tasks a chat's agent gave with the `delegate` tool, by the id of the call.
    fn tasks_given_by(&self, parent: &str) -> Result<HashMap<String, String>> {
        let calls = self
            .d()
            .store
            .chat_events_mentioning(parent, DELEGATE_TOOL, u32::MAX)?;
        let tasks = calls.into_iter().filter_map(|call| match call.event {
            Event::Chat {
                event:
                    ChatEvent::ToolCall {
                        tool_use_id,
                        name,
                        input,
                        ..
                    },
                ..
            } if name == DELEGATE_TOOL => {
                Some((tool_use_id, input["prompt"].as_str()?.trim().to_string()))
            }
            _ => None,
        });
        Ok(tasks.collect())
    }

    /// Whether the parent of a delegated chat has the answer to its last task, as their logs tell:
    /// its last turn ended since that task, and the parent's call returned what it said since, or a
    /// message of Chauffeur's brought it.
    fn answer_reached_the_parent(&self, chat: &ChatInfo) -> Result<bool> {
        if self.delegate_result(chat)?.outcome.is_none() {
            return Ok(false);
        }
        let ended = self.last_seq(&chat.id, "turn_ended")?;
        let parent = chat.parent_chat.as_deref().unwrap_or_default();
        let tasks = self.tasks_given_by(parent)?;
        let told = self
            .d()
            .store
            .chat_events_mentioning(parent, &chat.id, u32::MAX)?;
        Ok(told
            .iter()
            .filter(|told| told.seq.unwrap_or(0) > ended)
            .any(|told| match &told.event {
                Event::Chat { event, .. } => match event {
                    ChatEvent::ToolResult {
                        tool_use_id,
                        is_error: false,
                        output,
                        ..
                    } => tasks.contains_key(tool_use_id) && !output.contains(ANSWER_TO_COME),
                    ChatEvent::UserMessage {
                        delegated_answer: Some(answer),
                        ..
                    } => answer.chat == chat.id,
                    _ => false,
                },
                _ => false,
            }))
    }

    /// The parent has the delegated chat's answer: the chat leaves the tabs, unless the user took
    /// part in it, or its turn did not end with an answer: there one reads why. It closes in the
    /// background, so that the parent does not wait for the agent to stop.
    pub(super) fn answer_given(&self, result: &ToolDelegateResult) {
        let d = self.d();
        // The call that waits is heard no more as the daemon stops: the next one brings the answer.
        if d.shutdown.is_cancelled() {
            return;
        }
        let chat = result.chat.clone();
        // At once: what its parent's agent asks of it next is another answer.
        if let Err(error) = d.store.set_answer_owed(&chat, Some(false)) {
            tracing::warn!(%error, chat, "could not note a delegated chat's answer as given");
        }
        if result.outcome != Some(TurnOutcome::Success) {
            return;
        }
        tokio::spawn(async move {
            let closed = async {
                if !d.chats.user_took_part(&d.chats.current(&chat)?)? {
                    d.chats.close(&chat, false).await?;
                }
                Ok::<_, Error>(())
            };
            if let Err(error) = closed.await {
                tracing::warn!(%error, chat, "could not close a delegated chat that answered");
            }
        });
    }

    /// The calls that waited for delegated chats go with their agents' sessions, each answer still
    /// owed to come to its parent as a message (`bring_answer`): those chats, by their parent's id.
    pub(super) fn take_over_answers_owed(&self) -> Vec<(String, ChatInfo)> {
        let d = self.d();
        let mut owed = Vec::new();
        for chat in d.store.chats_owing_an_answer().unwrap_or_default() {
            // It came already: the last daemon stopped before it noted so.
            if self.answer_reached_the_parent(&chat).unwrap_or(false) {
                let _ = d.store.set_answer_owed(&chat.id, Some(false));
                continue;
            }
            let mut waits = self.delegate_waits.lock().unwrap();
            let waited = waits.insert(chat.id.clone(), DelegateWait::Detached);
            let brought = matches!(waited, Some(DelegateWait::Detached));
            if let Some(parent) = chat.parent_chat.clone().filter(|_| !brought) {
                owed.push((parent, chat));
            }
        }
        owed
    }

    /// What an agent is told as its cut turn resumes: `RESUME_PROMPT`, and which of the chats it
    /// delegated still answer it, lest it give their tasks again.
    pub(super) fn resume_prompt(&self, chat_id: &str) -> Result<String> {
        let owing = self.d().store.chats_owing_an_answer()?;
        let owing: Vec<_> = owing
            .iter()
            .filter(|chat| chat.parent_chat.as_deref() == Some(chat_id))
            .map(|chat| chat.id.as_str())
            .collect();
        Ok(match owing[..] {
            [] => RESUME_PROMPT.to_string(),
            _ => format!(
                "{RESUME_PROMPT} The answers of the chats you delegated a task to still come to you as new messages, do not give those tasks again: {}.",
                owing.join(", ")
            ),
        })
    }

    /// At daemon start: the delegated chats left open though their parent has their answer leave
    /// the tabs. The last daemon stopped right then, or was of a version that kept open the chats
    /// the user had looked at.
    pub(super) fn close_answered(&self) {
        let d = self.d();
        tokio::spawn(async move {
            let left_open = d.store.all_chats().unwrap_or_default();
            let left_open = left_open
                .into_iter()
                .filter(|chat| chat.parent_chat.is_some() && !chat.closed);
            for chat in left_open {
                let closed = async {
                    // As it is now: reading the logs of those before may have taken a while.
                    let chat = d.chats.current(&chat.id)?;
                    if d.workspaces.row(&chat.workspace_id)?.state == WorkspaceState::Ready
                        && d.chats.is_to_close(&chat)?
                    {
                        d.chats.close(&chat.id, false).await?;
                    }
                    Ok::<_, Error>(())
                };
                if let Err(error) = closed.await {
                    tracing::warn!(%error, chat = chat.id, "could not close a delegated chat that had answered");
                }
            }
        });
    }

    fn is_to_close(&self, chat: &ChatInfo) -> Result<bool> {
        let d = self.d();
        if !self.at_rest(chat)? || self.delegate_result(chat)?.outcome != Some(TurnOutcome::Success)
        {
            return Ok(false);
        }
        let given = match d.store.delegated_chat(&chat.id)?.answer_owed {
            Some(owed) => !owed,
            None => self.answer_reached_the_parent(chat)?,
        };
        Ok(given && !self.user_took_part(chat)?)
    }

    /// What an agent does from its shell with the chats it delegates is its own doing, not the
    /// user's: a chat it starts in its workspace is delegated by it, what it writes to one leaves
    /// it to close, and an answer it read (`chauffeur wait`) is given. `from` is its chat.
    pub(crate) async fn agent_call(&self, from: &str, call: ClientCall) -> Result<AgentCall> {
        let d = self.d();
        // One level only, as with the tool.
        let from = d
            .store
            .chat(from)?
            .filter(|chat| chat.kind == ChatKind::Chat && chat.parent_chat.is_none());
        let Some(from) = from else {
            return Ok(AgentCall::Other(Box::new(call)));
        };
        let own = |id: &str| -> Result<Option<ChatInfo>> {
            let chat = d.store.chat(id)?;
            Ok(chat.filter(|chat| chat.parent_chat.as_deref() == Some(from.id.as_str())))
        };
        let answer = match call {
            ClientCall::ChatCreate(params)
                if params.kind != Some(ChatKind::Design)
                    && d.workspaces.row(&params.workspace)?.id == from.workspace_id =>
            {
                let delegation = Delegation {
                    review: false,
                    chat: from.id,
                    tool_use: None,
                };
                let route = ModelRoute::Ordinary;
                let started = Box::pin(self.create_in(params, Some(delegation), None, route));
                serde_json::to_value(started.await?)?
            }
            ClientCall::ChatSend(params)
                if params.suggestion.is_none() && own(&params.chat)?.is_some() =>
            {
                // What it answers next is not the answer its parent has.
                if d.store.delegated_chat(&params.chat)?.answer_owed == Some(false) {
                    d.store.set_answer_owed(&params.chat, None)?;
                }
                // Started with no task, it is named after the first one it is told.
                let text = params.text.trim();
                if !text.is_empty() && self.current(&params.chat)?.title.is_none() {
                    d.store
                        .set_chat_title(&params.chat, Some(&title_of(text)))?;
                }
                let sent = crate::chat_sends::accept(&d, &params, Sender::Task);
                serde_json::to_value(sent.await?)?
            }
            ClientCall::WorkspaceWait(params) if own(&params.workspace)?.is_some() => {
                let timeout = params.timeout_secs.map(std::time::Duration::from_secs);
                let read = d.workspaces.wait(&params.workspace, timeout).await?;
                let chat = self.current(&params.workspace)?;
                if self.at_rest(&chat)? {
                    self.answer_given(&self.delegate_result(&chat)?);
                }
                serde_json::to_value(read)?
            }
            call => return Ok(AgentCall::Other(Box::new(call))),
        };
        Ok(AgentCall::Answered(answer))
    }
}
