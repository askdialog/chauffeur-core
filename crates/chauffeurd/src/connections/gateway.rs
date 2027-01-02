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
    StatusCode::UNAUTHORIZED,
    "This session has ended. Reopen the chat.",
);
const RECONNECT: Failure = (
    StatusCode::UNAUTHORIZED,
    "Reconnect this tool in Chauffeur Settings.",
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
            session.grants.get(&id).cloned().ok_or(DENIED)?,
            session.read_only,
            session.workspace.clone(),
        )
    };
    let service = hub.service(&id).map_err(|_| DENIED)?;
    if let Some(sid) = header(&headers, "mcp-session-id")
        && !permit.sessions.lock().unwrap().contains(sid)
    {
        return Err(DENIED);
    }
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
    // A disconnected HTTP client must not cancel a rotation between receiving
    // the new refresh token and saving it.
    let owner = hub.clone();
    let access = tokio::spawn(async move { owner.access(owner.service(&id)?).await })
        .await
        .map_err(|_| UPSTREAM)?
        .map_err(|e| {
            if matches!(e, crate::Error::Unauthorized(_)) {
                RECONNECT
            } else {
                UPSTREAM
            }
        })?;
    if permit.cancel.is_cancelled() {
        return Err(DENIED);
    }
    let tool = service.active();
    if tool.status != Status::On {
        return Err(RECONNECT);
    }
    let read_only = restricted || tool.level == ConnectionLevel::Read;
    if read_only && message.is_some() && !allowed(&permit, request) {
        let message = format!(
            "{} is read-only here. Choose a listed read-only tool.",
            tool.name
        );
        return Ok(Json(json!({
            "jsonrpc": "2.0",
            "id": request["id"],
            "error": {"code": -32601, "message": message}
        }))
        .into_response());
    }
    let mut upstream = hub
        .client
        .request(method.clone(), &service.url)
        .bearer_auth(&access);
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
    if message.is_some() {
        upstream = upstream.json(request)
    }
    let response = tokio::select! {
        _=permit.cancel.cancelled()=>return Err(DENIED),
        result=upstream.send()=>result.map_err(|_|UPSTREAM)?,
    };
    let status = response.status();
    if status == StatusCode::UNAUTHORIZED {
        let mut credentials = service.credentials.lock().await;
        if let Some(current) = credentials.as_mut()
            && current.access.as_ref().is_some_and(|a| a.value == access)
        {
            current.access = None;
        }
        return Err((status, "The connection needs refreshing. Try again."));
    }
    if !status.is_success() {
        return Err((status, "The MCP service refused this request."));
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
    if request["method"] == "tools/call" {
        service.state.lock().unwrap().tool.last_used = Some(ToolUseInfo {
            at: crate::store::now(),
            workspace,
        });
        hub.publish(false);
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
        let bytes = tokio::time::timeout(
            Duration::from_secs(30),
            tools(response, request, service, &permit, restricted),
        )
        .await
        .map_err(|_| UPSTREAM)??;
        Body::from(bytes)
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
                let result = filter(value, request, service, permit, restricted)?;
                return Ok(format!("event: message\ndata: {result}\n\n").into_bytes());
            }
        }
    }
    let value = serde_json::from_slice(&buffer).map_err(|_| UPSTREAM)?;
    Ok(filter(value, request, service, permit, restricted)?
        .to_string()
        .into_bytes())
}

fn filter(
    mut value: Value,
    request: &Value,
    service: &Service,
    permit: &Permission,
    restricted: bool,
) -> Result<Value, Failure> {
    if value.get("id") != request.get("id") || permit.cancel.is_cancelled() {
        return Err(UPSTREAM);
    }
    let tools = value
        .pointer_mut("/result/tools")
        .and_then(Value::as_array_mut)
        .ok_or(UPSTREAM)?;
    let read_only = restricted || service.active().level == ConnectionLevel::Read;
    let mut reads = permit.reads.lock().unwrap();
    if request.pointer("/params/cursor").is_none() {
        reads.clear()
    }
    tools.retain(|tool| {
        let Some(name) = tool["name"].as_str() else {
            return false;
        };
        let read = tool.pointer("/annotations/readOnlyHint") == Some(&Value::Bool(true));
        if read {
            reads.insert(name.into());
        } else {
            reads.remove(name);
        }
        read || !read_only
    });
    Ok(value)
}
