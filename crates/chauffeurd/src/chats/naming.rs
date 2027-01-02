//! The opening and a sample of requests give context to the latest messages.

use super::{ChatEvent, ChatManager, Event, HashSet, Result};
use crate::store::Store;

const RETITLE_BUDGET: usize = 24_000;
const REQUEST_LIMIT: usize = 1_200;
const ANSWER_LIMIT: usize = 250;
const DEVELOPER: &str = "[Developer]\n";

impl ChatManager {
    pub(super) fn workspace_conversation(
        &self,
        workspace_id: &str,
        last: Option<usize>,
    ) -> Result<String> {
        let d = self.d();
        let mut messages = Vec::new();
        let mut delegated = Vec::new();
        for chat in d.store.chats_of(workspace_id)? {
            if chat.parent_chat.is_some() && !self.user_took_part(&chat)? {
                delegated.push(chat.id);
                continue;
            }
            collect_messages(&d.store, &chat.id, &mut messages)?;
        }
        if messages.is_empty() {
            for id in delegated {
                collect_messages(&d.store, &id, &mut messages)?;
            }
        }
        messages.sort_unstable_by_key(|(seq, _)| *seq);
        Ok(fit(&messages, last))
    }
}

fn collect_messages(
    store: &Store,
    chat: &str,
    messages: &mut Vec<(Option<i64>, String)>,
) -> Result<()> {
    let mut withdrawn = HashSet::new();
    for envelope in store.events_of_type_after(chat, "user_message_withdrawn", 0)? {
        if let Event::Chat {
            event: ChatEvent::UserMessageWithdrawn { message_id },
            ..
        } = envelope.event
        {
            withdrawn.insert(message_id);
        }
    }
    for kind in ["user_message", "assistant_text"] {
        for envelope in store.events_of_type_after(chat, kind, 0)? {
            let Event::Chat { event, .. } = envelope.event else {
                continue;
            };
            let (prefix, limit, text) = match event {
                // Chauffeur's notices and forwarded answers are not new requests from the developer.
                ChatEvent::UserMessage {
                    text,
                    message_id,
                    delegated_answer: None,
                    merged_pr: None,
                    conflicting_prs: None,
                    released_prs: None,
                    answers_to: None,
                    ..
                } if message_id.as_ref().is_none_or(|id| !withdrawn.contains(id)) => {
                    (DEVELOPER, REQUEST_LIMIT, text)
                }
                ChatEvent::AssistantText {
                    text,
                    parent_tool_use_id: None,
                    ..
                } => ("[Agent]\n", ANSWER_LIMIT, text),
                _ => continue,
            };
            let text = text.trim();
            if text.is_empty() {
                continue;
            }
            let mut chars = text.chars();
            let mut excerpt: String = chars.by_ref().take(limit).collect();
            if chars.next().is_some() {
                excerpt.push('…');
            }
            messages.push((envelope.seq, format!("{prefix}{excerpt}")));
        }
    }
    Ok(())
}

fn sample_requests(output: &mut String, rest: &[(Option<i64>, String)]) {
    const SAMPLE: usize = 40;
    let requests: Vec<_> = rest
        .iter()
        .filter_map(|(_, text)| text.strip_prefix(DEVELOPER))
        .collect();
    let n = requests.len();
    if n <= 50 {
        return;
    }
    let stride = ((n + SAMPLE / 2) / SAMPLE).max(2);
    output.push_str(&format!("\n\n[Requests since, one in {stride}, in order]"));
    for i in 0..SAMPLE {
        // Round to the nearest request, including both endpoints.
        let index = (i * (n - 1) + (SAMPLE - 1) / 2) / (SAMPLE - 1);
        let line = requests[index]
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        output.push_str("\n- ");
        output.extend(line.chars().take(160));
    }
}

fn fit(messages: &[(Option<i64>, String)], last: Option<usize>) -> String {
    const GAP: &str = "\n\n[… intervening messages omitted …]";
    const RECENT: &str = "\n\n[Recent messages]\n";
    let Some((first, rest)) = messages.split_first() else {
        return String::new();
    };
    let (mut output, recent) = match last {
        Some(n) => (String::new(), &messages[messages.len().saturating_sub(n)..]),
        None => (format!("[Opening message]\n{}", first.1), rest),
    };
    if recent.is_empty() {
        return output;
    }
    let mut remaining = RETITLE_BUDGET;
    if last.is_none() {
        sample_requests(&mut output, recent);
        remaining = remaining.saturating_sub(output.chars().count() + RECENT.len());
    }
    let mut tail = Vec::new();
    for (index, (_, text)) in recent.iter().enumerate().rev() {
        let cost = text.chars().count() + if tail.is_empty() { 0 } else { 2 };
        let gap = if last.is_none() && index > 0 {
            GAP.chars().count()
        } else {
            0
        };
        if cost + gap > remaining {
            if last.is_none() {
                output.push_str(GAP);
            }
            break;
        }
        remaining -= cost;
        tail.push(text.as_str());
    }
    if last.is_none() {
        output.push_str(RECENT);
    }
    tail.reverse();
    output.push_str(&tail.join("\n\n"));
    output
}
