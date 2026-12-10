//! One websocket to the browser, multiplexed: every chat's page is a flattened CDP session on it.
//! Events are not routed: the tools poll the page instead, which keeps this file small.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;

type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>;

pub struct Cdp {
    outbox: mpsc::UnboundedSender<Message>,
    pending: Pending,
    next_id: AtomicU64,
}

impl Cdp {
    pub async fn connect(url: &str) -> Result<Arc<Cdp>> {
        let (socket, _) = tokio_tungstenite::connect_async(url)
            .await
            .context("connecting to the browser's DevTools socket")?;
        let (mut sink, mut stream) = socket.split();
        let (outbox, mut queue) = mpsc::unbounded_channel::<Message>();
        tokio::spawn(async move {
            while let Some(message) = queue.recv().await {
                if sink.send(message).await.is_err() {
                    break;
                }
            }
        });
        let pending: Pending = Arc::default();
        let replies = pending.clone();
        tokio::spawn(async move {
            while let Some(Ok(message)) = stream.next().await {
                let Message::Text(text) = message else {
                    continue;
                };
                let Ok(value) = serde_json::from_str::<Value>(&text) else {
                    continue;
                };
                let Some(id) = value.get("id").and_then(Value::as_u64) else {
                    continue;
                };
                let Some(reply) = replies.lock().unwrap().remove(&id) else {
                    continue;
                };
                let result = match value.get("error") {
                    Some(error) => Err(error.to_string()),
                    None => Ok(value.get("result").cloned().unwrap_or(Value::Null)),
                };
                let _ = reply.send(result);
            }
            // The browser is gone: dropping the senders fails every call still waiting.
            replies.lock().unwrap().clear();
        });
        Ok(Arc::new(Cdp {
            outbox,
            pending,
            next_id: AtomicU64::new(1),
        }))
    }

    /// Sends one command, to the browser when `session` is `None`, to a page's session otherwise.
    pub async fn call(&self, session: Option<&str>, method: &str, params: Value) -> Result<Value> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let mut message = json!({ "id": id, "method": method, "params": params });
        if let Some(session) = session {
            message["sessionId"] = json!(session);
        }
        let (reply, answer) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, reply);
        if self
            .outbox
            .send(Message::Text(message.to_string().into()))
            .is_err()
        {
            bail!("the browser connection is closed");
        }
        match tokio::time::timeout(Duration::from_secs(60), answer).await {
            Ok(Ok(Ok(result))) => Ok(result),
            Ok(Ok(Err(error))) => Err(anyhow!("{method} failed: {error}")),
            Ok(Err(_)) => bail!("the browser closed while {method} was running"),
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                bail!("{method} timed out after 60 s")
            }
        }
    }
}
