//! Only the list needs inspecting on the way back. Never proxy arbitrary headers,
//! redirects or provider error pages to an agent.
use super::{ConnectionLevel, Hub, Service, Status};
use axum::{
    Json, Router,
    body::{Body, Bytes},
    extract::{Path, State},
    http::{HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::any,
};
use chauffeur_protocol::client::ToolUseInfo;
use futures_util::stream;
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    sync::{Arc, Mutex},
    time::Duration,
};
use subtle::ConstantTimeEq;
use tokio_util::sync::CancellationToken;

#[derive(Default)]
pub(super) struct Permission {
    pub cancel: CancellationToken,
    reads: Mutex<HashSet<String>>,
    sessions: Mutex<HashSet<String>>,
}

type Failure = (StatusCode, &'static str);
const BAD: Failure = (StatusCode::BAD_REQUEST, "Send a single MCP request.");
const UPSTREAM: Failure = (
    StatusCode::BAD_GATEWAY,
    "The tool did not answer. Try again.",
);
const DENIED: Failure = (
    StatusCode::FORBIDDEN,
    "This session has ended. Reopen the chat.",
);
const LIMIT: usize = 8 * 1024 * 1024;

pub(super) async fn listen(hub: &Arc<Hub>) -> crate::Result<String> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(anyhow::Error::from)?;
    let host = listener
        .local_addr()
        .map_err(anyhow::Error::from)?
        .to_string();
    let app = Router::new()
        .route("/{id}", any(proxy))
        .layer(axum::extract::DefaultBodyLimit::max(32 * 1024 * 1024))
        .with_state(Arc::downgrade(hub));
    let shutdown = hub.shutdown.clone();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(shutdown.cancelled_owned())
            .await;
    });
    Ok(host)
}

fn header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name)?.to_str().ok()
}

async fn proxy(
    State(weak): State<std::sync::Weak<Hub>>,
    Path(id): Path<String>,
    method: Method,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Response, Failure> {
    let hub = weak.upgrade().ok_or(DENIED)?;
    if headers.contains_key("origin")
        || headers.get_all("host").iter().count() != 1
        || header(&headers, "host") != hub.host.get().map(String::as_str)
    {
        return Err((StatusCode::FORBIDDEN, "Local MCP clients only."));
    }
    let bearer = header(&headers, "authorization")
        .and_then(|v| v.strip_prefix("Bearer "))
        .ok_or(DENIED)?;
    let (permit, restricted, workspace) = {
        let sessions = hub.sessions.lock().unwrap();
        let session = sessions
            .values()
            .find(|s| bool::from(s.bearer.as_bytes().ct_eq(bearer.as_bytes())))
            .ok_or(DENIED)?;
        (
            session.grants.get(&id).cloned(),
            session.read_only,
            session.workspace.clone(),
        )
    };
    let service = hub.service(&id).map_err(|_| DENIED)?;
    let mut message = match method {
        Method::POST => Some(serde_json::from_slice::<Value>(&body).map_err(|_| BAD)?),
        Method::GET | Method::DELETE => None,
        _ => return Err(BAD),
    };
    if let Some(request) = &mut message {
        if request["jsonrpc"] != "2.0" || !request["method"].is_string() {
            return Err(BAD);
        }
        if request["method"] == "initialize"
            && let Some(cap) = request
                .pointer_mut("/params/capabilities")
                .and_then(Value::as_object_mut)
        {
            for key in ["roots", "sampling", "elicitation"] {
                cap.remove(key);
            }
        }
    }
    let request = message.as_ref().unwrap_or(&Value::Null);
    let list = request["method"] == "tools/list";
    let Some(permit) = permit else {
        return Ok(signed_out(service, request));
    };
    let sid = header(&headers, "mcp-session-id");
    if let Some(sid) = sid
        && !permit.sessions.lock().unwrap().contains(sid)
    {
        return Ok(lost_session());
    }
    let mut replayed = false;
    let response = loop {
        if permit.cancel.is_cancelled() {
            return Ok(signed_out(service, request));
        }
        // A dropped request must not interrupt rotation before the new grant is saved.
        let owner = hub.clone();
        let key = id.clone();
        let signed = tokio::spawn(async move { owner.access(owner.service(&key)?).await });
        let access = match tokio::time::timeout(hub.patience, signed).await {
            Ok(Ok(Ok(value))) => value,
            Ok(Ok(Err(crate::Error::Unauthorized(_)))) => return Ok(signed_out(service, request)),
            _ => return Err(UPSTREAM),
        };
        let tool = service.active();
        if permit.cancel.is_cancelled() || tool.status != Status::On {
            return Ok(signed_out(service, request));
        }
        let read_only = restricted || tool.level == ConnectionLevel::Read;
        if read_only && message.is_some() && !allowed(&permit, request) {
            if request.get("id").is_none() {
                return Ok(StatusCode::ACCEPTED.into_response());
            }
            let message = format!(
                "{} is read-only here. Choose a listed read-only tool.",
                tool.name
            );
            return Ok(Json(json!({"jsonrpc":"2.0","id":request["id"],"error":{"code":-32601,"message":message}})).into_response());
        }
        let mut upstream = hub
            .client
            .request(method.clone(), &service.url)
            .bearer_auth(&access);
        // A tool works as long as it needs to, until the agent hangs up, and the stream the
        // service speaks through has no end.
        if method != Method::GET && request["method"] != "tools/call" {
            upstream = upstream.timeout(hub.patience);
        }
        for key in [
            "accept",
            "mcp-session-id",
            "mcp-protocol-version",
            "last-event-id",
        ] {
            if let Some(value) = headers.get(key) {
                upstream = upstream.header(key, value)
            }
        }
        if request["method"] == "initialize" {
            upstream = upstream.json(request);
        } else if message.is_some() {
            // Inspect the method locally, but preserve argument order and numeric precision.
            upstream = upstream
                .header("content-type", "application/json")
                .body(body.clone());
        }
        let response = tokio::select! {
            _=permit.cancel.cancelled()=>return Ok(signed_out(service,request)),
            result=upstream.send()=>result.map_err(|_|UPSTREAM)?,
        };
        if response.status() != StatusCode::UNAUTHORIZED {
            break response;
        }
        // A fresh token can still lack permission for this particular action.
        // Leave the grant available to every other request and session.
        if replayed {
            let message = format!(
                "{} refused this request. Try another action, or ask the user to reconnect it in Chauffeur, Settings › Connections.",
                tool.name
            );
            let changed = {
                let mut state = service.state.lock().unwrap();
                if state.tool.status == Status::On && state.tool.error.as_ref() != Some(&message) {
                    state.tool.error = Some(message.clone());
                    true
                } else {
                    false
                }
            };
            if changed {
                hub.publish(false);
            }
            return Ok(request_error(request, message));
        }
        // Another request may already have replaced this exact token.
        let mut credentials = service.credentials.lock().await;
        if let Some(current) = credentials.as_mut()
            && current.access.as_ref().is_some_and(|a| a.value == access)
        {
            current.access = None;
        }
        replayed = true;
    };
    let status = response.status();
    if status == StatusCode::NOT_FOUND
        && let Some(sid) = sid
    {
        permit.sessions.lock().unwrap().remove(sid);
        return Ok(lost_session());
    }
    if !status.is_success() {
        return Ok(service_error(response).await);
    }
    if request["method"] == "initialize"
        && let Some(sid) = header(response.headers(), "mcp-session-id")
    {
        permit.sessions.lock().unwrap().insert(sid.to_string());
    }
    if method == Method::DELETE
        && let Some(sid) = header(&headers, "mcp-session-id")
    {
        permit.sessions.lock().unwrap().remove(sid);
    }
    {
        let mut state = service.state.lock().unwrap();
        let mut publish = state.tool.status == Status::On && state.tool.error.take().is_some();
        if request["method"] == "tools/call" {
            state.tool.last_used = Some(ToolUseInfo {
                at: crate::store::now(),
                workspace,
            });
            if state
                .last_event
                .is_none_or(|t| t.elapsed() >= Duration::from_secs(5))
            {
                state.last_event = Some(std::time::Instant::now());
                publish = true;
            }
        }
        drop(state);
        if publish {
            hub.publish(false);
        }
    }
    let mut builder = Response::builder().status(status);
    for key in [
        "content-type",
        "mcp-session-id",
        "mcp-protocol-version",
        "cache-control",
    ] {
        if let Some(value) = response.headers().get(key) {
            builder = builder.header(key, value)
        }
    }
    let body = if list {
        Body::from(tools(response, request, service, &permit, restricted).await?)
    } else {
        let cancel = permit.cancel.clone();
        let chunks = stream::try_unfold((response, cancel), |(mut response, cancel)| async move {
            tokio::select! {
                _=cancel.cancelled()=>Ok(None),
                next = response.chunk() => next
                    .map(|chunk|chunk.map(|bytes|(bytes,(response,cancel))))
                    .map_err(|_|std::io::Error::other("MCP stream interrupted"))
            }
        });
        Body::from_stream(chunks)
    };
    builder.body(body).map_err(|_| UPSTREAM)
}

fn signed_out(service: &Service, request: &Value) -> Response {
    let message = format!(
        "{} is signed out. The user can reconnect it in Chauffeur, Settings › Connections. Go on with what does not need it.",
        service.tool().name
    );
    request_error(request, message)
}

fn request_error(request: &Value, message: String) -> Response {
    let mut reply = json!({"jsonrpc":"2.0","id":request["id"]});
    if request["method"] == "tools/call" {
        reply["result"] = json!({"isError":true,"content":[{"type":"text","text":message}]});
    } else {
        reply["error"] = json!({"code":-32000,"message":message});
    }
    Json(reply).into_response()
}

fn lost_session() -> Response {
    // Clients use this exact MCP error to reinitialize their upstream session.
    (
        StatusCode::NOT_FOUND,
        [("content-type", "application/json")],
        r#"{"jsonrpc":"2.0","id":null,"error":{"code":-32001,"message":"Session not found"}}"#,
    )
        .into_response()
}

async fn service_error(mut response: reqwest::Response) -> Response {
    let status = response.status();
    let retry = response.headers().get("retry-after").cloned();
    let read = async {
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.ok()? {
            if bytes.len() + chunk.len() > 65536 {
                return None;
            }
            bytes.extend_from_slice(&chunk);
        }
        let value: Value = serde_json::from_slice(&bytes).ok()?;
        (value["jsonrpc"] == "2.0" && value["error"].is_object()).then_some(bytes)
    };
    let mut reply = match tokio::time::timeout(Duration::from_secs(10), read).await {
        Ok(Some(bytes)) => (status, [("content-type", "application/json")], bytes).into_response(),
        _ => (status, "The MCP service refused this request.").into_response(),
    };
    if let Some(value) = retry {
        reply.headers_mut().insert("retry-after", value);
    }
    reply
}

fn allowed(permit: &Permission, message: &Value) -> bool {
    match message["method"].as_str() {
        Some("tools/call") => message
            .pointer("/params/name")
            .and_then(Value::as_str)
            .is_some_and(|name| permit.reads.lock().unwrap().contains(name)),
        Some(
            "initialize"
            | "notifications/initialized"
            | "notifications/cancelled"
            | "logging/setLevel"
            | "ping"
            | "tools/list"
            | "resources/list"
            | "resources/templates/list"
            | "resources/read"
            | "prompts/list"
            | "prompts/get"
            | "completion/complete",
        ) => true,
        _ => false,
    }
}

async fn tools(
    mut response: reqwest::Response,
    request: &Value,
    service: &Service,
    permit: &Permission,
    restricted: bool,
) -> Result<Vec<u8>, Failure> {
    let sse = header(response.headers(), "content-type")
        .is_some_and(|s| s.starts_with("text/event-stream"));
    let mut buffer = Vec::new();
    let mut offset = 0;
    while let Some(chunk) = response.chunk().await.map_err(|_| UPSTREAM)? {
        if buffer.len() + chunk.len() > LIMIT {
            return Err(UPSTREAM);
        }
        buffer.extend_from_slice(&chunk);
        if sse {
            while let Some(end) = buffer[offset..]
                .windows(2)
                .position(|w| w == b"\n\n" || w == b"\n\r")
            {
                let end = offset + end;
                if buffer[end + 1] == b'\r' && buffer.get(end + 2) != Some(&b'\n') {
                    break;
                }
                let event = std::str::from_utf8(&buffer[offset..end]).map_err(|_| UPSTREAM)?;
                offset = end + if buffer[end + 1] == b'\r' { 3 } else { 2 };
                let data = event
                    .lines()
                    .filter_map(|line| line.strip_prefix("data:"))
                    .collect::<Vec<_>>()
                    .join("\n");
                if data.trim().is_empty() {
                    continue;
                }
                let value: Value = serde_json::from_str(&data).map_err(|_| UPSTREAM)?;
                if value.get("id") != request.get("id") {
                    continue;
                }
                let Some(result) = filter(data.as_bytes(), service, permit, restricted)? else {
                    buffer.truncate(offset);
                    return Ok(buffer);
                };
                return Ok(format!("event: message\ndata: {result}\n\n").into_bytes());
            }
        }
    }
    let value: Value = serde_json::from_slice(&buffer).map_err(|_| UPSTREAM)?;
    if value.get("id") != request.get("id") {
        return Err(UPSTREAM);
    }
    match filter(&buffer, service, permit, restricted)? {
        Some(result) => Ok(result.into_bytes()),
        None => Ok(buffer),
    }
}

// Borrow the original tool definitions. Serializing their schemas through
// Value would reorder properties before the model sees them.
#[derive(serde::Deserialize, serde::Serialize)]
struct Page<'a> {
    #[serde(borrow)]
    tools: Vec<&'a serde_json::value::RawValue>,
    #[serde(flatten)]
    other: std::collections::BTreeMap<String, Value>,
}

#[derive(serde::Deserialize, serde::Serialize)]
struct Reply<'a> {
    #[serde(borrow)]
    result: Option<Page<'a>>,
    #[serde(flatten)]
    other: std::collections::BTreeMap<String, Value>,
}

fn filter(
    bytes: &[u8],
    service: &Service,
    permit: &Permission,
    restricted: bool,
) -> Result<Option<String>, Failure> {
    if permit.cancel.is_cancelled() {
        return Err(UPSTREAM);
    }
    let mut reply: Reply = serde_json::from_slice(bytes).map_err(|_| UPSTREAM)?;
    if reply.other.get("error").is_some_and(Value::is_object) {
        return Ok(None);
    }
    let page = reply.result.as_mut().ok_or(UPSTREAM)?;
    let read_only = restricted || service.active().level == ConnectionLevel::Read;
    let count = page.tools.len();
    let mut reads = permit.reads.lock().unwrap();
    // A list can span several pages. Only update names on the current page.
    page.tools.retain(|raw| {
        let Ok(tool) = serde_json::from_str::<Value>(raw.get()) else {
            return !read_only;
        };
        let Some(name) = tool["name"].as_str() else {
            return !read_only;
        };
        let read = tool.pointer("/annotations/readOnlyHint") == Some(&Value::Bool(true));
        if read {
            reads.insert(name.into());
        } else {
            reads.remove(name);
        }
        read || !read_only
    });
    if page.tools.len() == count {
        return Ok(None);
    }
    serde_json::to_string(&reply)
        .map(Some)
        .map_err(|_| UPSTREAM)
}
