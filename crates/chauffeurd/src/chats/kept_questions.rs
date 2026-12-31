//! A question outlives the session it was asked in (docs/adr/a-question-outlives-its-agent.md): a
//! restart leaves it open, and the user's answer, when it comes, starts the agent again. A chat that
//! waits on one needs input without a session, and its ids stay in `pending`; whatever takes it out
//! of there withdraws them (`set_status`). The rest of what an agent asks is for a call that went
//! with it, and is closed.

use std::collections::BTreeMap;

use chauffeur_protocol::model::{QUESTIONS_DECLINED, Question};

use super::*;

/// What the agent reads before the answer: Claude Code, stopped while it waits for one, notes that
/// the user refused the question and wants it to stop.
const ANSWERED: &str = "Chauffeur restarted while you waited for the user to answer you: the \
commands and background tasks you had running were killed, but the user did not refuse your \
question. Here is their answer, carry on with what you were doing.";

/// How the notice of a kept question ends.
const WAITS: &str = "your answer to its question will start it again";

impl ChatManager {
    /// Whether a chat waits on a question whose agent is gone.
    pub(super) fn keeps_question(&self, chat: &ChatInfo) -> bool {
        chat.status == ChatStatus::NeedsInput && !self.is_live(&chat.id)
    }

    /// Leaves open the questions of a chat whose session was cut, `why` saying how, and closes the
    /// rest of what it asked. Whether it has any.
    pub(super) fn keep_questions(&self, chat: &ChatInfo, why: &str) -> Result<bool> {
        let d = self.d();
        // A background subagent's may be older than the end of the last turn.
        let session = self.last_seq(&chat.id, "session_started")?;
        let mut questions: HashSet<String> = requests_since(&d.store, &chat.id, session)
            .into_iter()
            .filter_map(|event| match event {
                ChatEvent::Question { request_id, .. } => Some(request_id),
                _ => None,
            })
            .collect();
        // One answered as the last daemon stopped, before it could close it: the answer waits.
        for message in d
            .store
            .events_of_type_after(&chat.id, "user_message", session)?
        {
            if let Event::Chat {
                event:
                    ChatEvent::UserMessage {
                        answers_to: Some(question),
                        ..
                    },
                ..
            } = message.event
            {
                questions.remove(&question);
            }
        }
        if questions.is_empty() {
            return Ok(false);
        }
        self.cancel_open_requests(chat, &questions);
        self.pending
            .lock()
            .unwrap()
            .insert(chat.id.clone(), questions);
        // Once, however many times Chauffeur restarts before the answer.
        let asked = self.last_seq(&chat.id, "question")?;
        let notices = d.store.events_of_type_after(&chat.id, "notice", asked)?;
        let told = notices.iter().any(|notice| {
            matches!(&notice.event, Event::Chat { event: ChatEvent::Notice { message, .. }, .. }
                if message.ends_with(WAITS))
        });
        if !told {
            self.notice(chat, NoticeLevel::Info, format!("{why}: {WAITS}"));
        }
        self.publish_chat(&chat.id);
        Ok(true)
    }

    /// Closes the questions a chat kept, unanswered: its agent starts on something else, or the user
    /// stopped or closed it.
    pub(super) fn withdraw_questions(&self, chat: &ChatInfo) {
        let kept = self.pending.lock().unwrap().remove(&chat.id);
        for request_id in kept.unwrap_or_default() {
            self.cancel_request(chat, request_id);
        }
    }

    /// The user's answer to a kept question, or what they say instead: a message of theirs, which
    /// starts the agent again and stays in the chat should it not start. Refused without a word, the
    /// question goes and the chat waits for what they write.
    pub(super) async fn answer_kept(
        &self,
        chat: &ChatInfo,
        request_id: &str,
        response: RequestResponse,
        admission: crate::workspace_execution::Admission,
    ) -> Result<ChatInfo> {
        let d = self.d();
        let asked = open_request_events(&d.store, &chat.id, &[request_id.to_string()])
            .into_iter()
            .find_map(|event| match event {
                ChatEvent::Question {
                    request_id: id,
                    questions,
                } if id == request_id => Some(questions),
                _ => None,
            })
            .ok_or_else(|| not_open(request_id))?;
        let (outcome, answers, message) = match response {
            RequestResponse::Answer { answers } => {
                let message = answered(&asked, &answers);
                ("answered", Some(answers), Some(message))
            }
            RequestResponse::Deny { message } => {
                let said = |said: &String| !said.trim().is_empty() && said != QUESTIONS_DECLINED;
                let message = message.filter(said).map(|said| instead(&asked, &said));
                ("denied", None, message)
            }
            RequestResponse::Allow { .. } | RequestResponse::Elicitation { .. } => {
                return Err(Error::BadRequest(
                    "a question takes answers, or a refusal".into(),
                ));
            }
        };
        self.require_native_context(&chat.id)?;
        self.editable_workspace(chat, false)?;
        // The first answer wins, from whichever window or phone.
        let left = {
            let mut pending = self.pending.lock().unwrap();
            let open = pending.entry(chat.id.clone()).or_default();
            if !open.remove(request_id) {
                return Err(not_open(request_id));
            }
            open.len()
        };
        let closed = ChatEvent::RequestResolved {
            request_id: request_id.to_string(),
            outcome: outcome.into(),
            rules: None,
            run_command: None,
            answers,
        };
        let Some(message) = message else {
            d.events.chat(&chat.workspace_id, &chat.id, closed);
            if left == 0 {
                self.set_status(chat, ChatStatus::Idle);
                self.send_next_queued(chat.id.clone());
            }
            return self.current(&chat.id);
        };
        let from = Sender::Answer {
            question: request_id.to_string(),
            closed: Box::new(closed),
        };
        let sent = self
            .deliver_admitted(chat, &message, Vec::new(), from, admission, false)
            .await;
        // It failed before its agent was started, which would have said so.
        if sent.is_err() && self.keeps_question(&self.current(&chat.id)?) {
            self.set_status(chat, ChatStatus::Idle);
        }
        self.kept(&chat.id, sent)
    }
}

/// The questions, each above its answer, as the agent reads them.
fn answered(asked: &[Question], answers: &BTreeMap<String, String>) -> String {
    let asked = asked.iter().map(|question| &question.question);
    // `chauffeur respond` takes the questions as they are typed.
    let others = answers
        .keys()
        .filter(|other| !asked.clone().any(|question| question == *other));
    let mut text = ANSWERED.to_string();
    for question in asked.clone().chain(others) {
        let answer = answers.get(question).map(|answer| answer.trim());
        let answer = answer
            .filter(|answer| !answer.is_empty())
            .unwrap_or("(no answer)");
        text.push_str(&format!("\n\n{}\n\n{answer}", quoted(question)));
    }
    text
}

/// The questions, above what the user says rather than answer them.
fn instead(asked: &[Question], said: &str) -> String {
    let mut text = ANSWERED.to_string();
    for question in asked {
        text.push_str(&format!("\n\n{}", quoted(&question.question)));
    }
    format!("{text}\n\n{said}")
}

fn quoted(question: &str) -> String {
    format!("> {}", question.replace('\n', "\n> "))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_answer_reads_under_its_question_in_the_order_asked() {
        let question = |text: &str| Question {
            question: text.into(),
            header: String::new(),
            options: Vec::new(),
            multi_select: false,
        };
        let asked = [question("Which DB?\nFor the orders."), question("Why?")];
        let answers = [
            ("Which DB?\nFor the orders.", "Postgres "),
            ("Why", "It is there"),
        ];
        let answers = answers.map(|(question, answer)| (question.into(), answer.into()));
        assert_eq!(
            answered(&asked, &answers.into()).strip_prefix(ANSWERED),
            Some(
                "\n\n> Which DB?\n> For the orders.\n\nPostgres\n\n> Why?\n\n(no answer)\n\n> Why\n\nIt is there"
            )
        );
        assert_eq!(
            instead(&asked, "Decide yourself").strip_prefix(ANSWERED),
            Some("\n\n> Which DB?\n> For the orders.\n\n> Why?\n\nDecide yourself")
        );
    }
}
