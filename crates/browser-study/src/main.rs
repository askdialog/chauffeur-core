//! Study prototype, not wired into the daemon and not to merge: one Chromium for every chat, one
//! browser context per chat, driven over raw CDP (docs/shared-browser-study.md).
//!
//! `serve --socket <path> [--chrome <path>]` launches the browser and answers MCP (newline-delimited
//! JSON-RPC) on a Unix socket: each connection is one chat, with its own context, disposed when the
//! connection closes. `mcp --socket <path>` is the stdio server an agent session starts: it only
//! pipes stdio to that socket, as a `chauffeur mcp` shim would to the daemon.

mod cdp;
mod chat;

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;

use anyhow::{Context, Result, bail};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::process::{Child, Command};

use crate::cdp::Cdp;
use crate::chat::Chat;

const DEFAULT_CHROME: &str = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

/// The shared Chrome's flags, those @playwright/mcp launches Chrome with that change memory or
/// behaviour (back-forward cache off above all). bench/lib.mjs launches option 1's Chrome with them too.
pub const CHROME_FLAGS: &[&str] = &[
    "--headless",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-field-trial-config",
    "--disable-background-networking",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-back-forward-cache",
    "--disable-breakpad",
    "--disable-component-extensions-with-background-pages",
    "--disable-component-update",
    "--disable-default-apps",
    "--disable-extensions",
    "--disable-hang-monitor",
    "--disable-renderer-backgrounding",
    "--disable-sync",
    "--disable-features=OptimizationHints,MediaRouter,PaintHolding,LensOverlay,AimEnabled",
    "--metrics-recording-only",
    "--mute-audio",
    "--password-store=basic",
    "--use-mock-keychain",
    "--no-service-autorun",
    "--hide-scrollbars",
    "--remote-debugging-port=0",
];

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let flag = |name: &str| {
        args.iter()
            .position(|a| a == name)
            .and_then(|i| args.get(i + 1))
            .cloned()
    };
    let socket = PathBuf::from(flag("--socket").context("--socket <path> is required")?);
    match args.first().map(String::as_str) {
        Some("serve") => {
            let chrome = flag("--chrome").unwrap_or_else(|| DEFAULT_CHROME.to_owned());
            serve(&socket, &chrome).await
        }
        Some("mcp") => pipe(&socket).await,
        _ => bail!("usage: chauffeur-browser-study serve|mcp --socket <path> [--chrome <path>]"),
    }
}

async fn serve(socket: &Path, chrome: &str) -> Result<()> {
    let profile =
        std::env::temp_dir().join(format!("chauffeur-browser-study-{}", std::process::id()));
    let (mut browser, endpoint) = launch(chrome, &profile).await?;
    let cdp = Cdp::connect(&endpoint).await?;
    let _ = std::fs::remove_file(socket);
    let listener = UnixListener::bind(socket).context("binding the socket")?;
    eprintln!("ready {endpoint}");
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    loop {
        tokio::select! {
            accepted = listener.accept() => {
                let (stream, _) = accepted?;
                tokio::spawn(answer(cdp.clone(), stream));
            }
            _ = browser.wait() => {
                eprintln!("the browser exited: every chat's page is gone");
                break;
            }
            _ = tokio::signal::ctrl_c() => break,
            _ = terminate.recv() => break,
        }
    }
    let _ = browser.kill().await;
    let _ = std::fs::remove_file(socket);
    let _ = std::fs::remove_dir_all(&profile);
    Ok(())
}

async fn launch(chrome: &str, profile: &Path) -> Result<(Child, String)> {
    let mut browser = Command::new(chrome)
        .args(CHROME_FLAGS)
        .arg(format!("--user-data-dir={}", profile.display()))
        .arg("about:blank")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .with_context(|| format!("starting {chrome}"))?;
    let stderr = browser.stderr.take().context("the browser's stderr")?;
    let mut lines = BufReader::new(stderr).lines();
    while let Some(line) = lines.next_line().await? {
        if let Some(endpoint) = line.strip_prefix("DevTools listening on ") {
            let endpoint = endpoint.trim().to_owned();
            // Keep draining stderr so the browser never blocks on a full pipe.
            tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });
            return Ok((browser, endpoint));
        }
    }
    bail!("the browser exited before opening its DevTools socket")
}

/// One connection is one chat: its context opens with the connection and is disposed with it.
async fn answer(cdp: Arc<Cdp>, stream: UnixStream) {
    let (read, mut write) = stream.into_split();
    let chat = match Chat::open(cdp).await {
        Ok(chat) => chat,
        Err(error) => {
            eprintln!("could not open a browser context: {error:#}");
            return;
        }
    };
    let mut lines = BufReader::new(read).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let Ok(request) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let Some(id) = request.get("id").cloned() else {
            continue;
        };
        let result = respond(&chat, &request).await;
        let mut reply = json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string();
        reply.push('\n');
        if write.write_all(reply.as_bytes()).await.is_err() {
            break;
        }
    }
    if let Err(error) = chat.close().await {
        eprintln!("could not dispose a chat's browser context: {error:#}");
    }
}

async fn respond(chat: &Chat, request: &Value) -> Value {
    let params = &request["params"];
    match request["method"].as_str() {
        Some("initialize") => json!({
            "protocolVersion": params["protocolVersion"].as_str().unwrap_or("2025-06-18"),
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "chauffeur-browser-study", "version": "0.0.0" },
        }),
        Some("tools/list") => json!({ "tools": tools() }),
        Some("tools/call") => {
            let name = params["name"].as_str().unwrap_or_default();
            match chat.tool(name, &params["arguments"]).await {
                Ok(content) => json!({ "content": content }),
                Err(error) => json!({
                    "content": [{ "type": "text", "text": format!("### Error\n{error:#}") }],
                    "isError": true,
                }),
            }
        }
        _ => json!({}),
    }
}

fn tools() -> Value {
    let schema = |properties: Value, required: &[&str]| json!({ "type": "object", "properties": properties, "required": required });
    let target = json!({ "type": "string", "description": "Exact target element reference from the page snapshot" });
    json!([
        { "name": "browser_navigate", "description": "Navigate to a URL",
          "inputSchema": schema(json!({ "url": { "type": "string" } }), &["url"]) },
        { "name": "browser_snapshot", "description": "Capture an outline of the current page",
          "inputSchema": schema(json!({}), &[]) },
        { "name": "browser_click", "description": "Click an element of the page",
          "inputSchema": schema(json!({ "target": target, "element": { "type": "string" } }), &["target"]) },
        { "name": "browser_type", "description": "Type text into an editable element",
          "inputSchema": schema(json!({ "target": target, "text": { "type": "string" }, "submit": { "type": "boolean" } }), &["target", "text"]) },
        { "name": "browser_take_screenshot", "description": "Take a screenshot of the viewport",
          "inputSchema": schema(json!({ "scale": { "type": "string" } }), &[]) },
        { "name": "browser_evaluate", "description": "Evaluate a JavaScript function on the page",
          "inputSchema": schema(json!({ "function": { "type": "string" } }), &["function"]) },
        { "name": "browser_tabs", "description": "List this chat's tabs",
          "inputSchema": schema(json!({ "action": { "type": "string" } }), &["action"]) },
    ])
}

/// The per-session stdio server: bytes only, so it costs a few megabytes whatever the pages do.
async fn pipe(socket: &Path) -> Result<()> {
    let stream = UnixStream::connect(socket)
        .await
        .with_context(|| format!("connecting to {}", socket.display()))?;
    let (mut from_broker, mut to_broker) = stream.into_split();
    let upstream = async {
        tokio::io::copy(&mut tokio::io::stdin(), &mut to_broker).await?;
        to_broker.shutdown().await
    };
    let downstream = async {
        let mut stdout = tokio::io::stdout();
        tokio::io::copy(&mut from_broker, &mut stdout).await?;
        stdout.flush().await
    };
    tokio::select! {
        result = upstream => result?,
        result = downstream => result?,
    }
    Ok(())
}
