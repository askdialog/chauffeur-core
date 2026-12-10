//! A chat's browser: its own browser context (cookies, storage, cache, permissions, tabs) in the
//! shared Chromium, and the tools an agent calls on it. Tool names and arguments follow
//! @playwright/mcp's so the same scenario drives both.

use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow, bail};
use serde_json::{Value, json};

use crate::cdp::Cdp;

pub struct Chat {
    cdp: Arc<Cdp>,
    context: String,
    session: String,
}

/// An outline of the page in the shape of an aria snapshot: roles, names, and a ref on every
/// element a tool can act on. Shadow roots and iframes are not walked (study prototype).
const SNAPSHOT_JS: &str = r#"(() => {
  const refs = (window.__chauffeurRefs = new Map());
  const acting = new Set(['link', 'button', 'textbox', 'checkbox', 'combobox', 'radio', 'tab', 'menuitem']);
  const tags = { A: 'link', BUTTON: 'button', TEXTAREA: 'textbox', SELECT: 'combobox', H1: 'heading', H2: 'heading',
    H3: 'heading', H4: 'heading', IMG: 'img', NAV: 'navigation', MAIN: 'main', P: 'paragraph', LI: 'listitem', TD: 'cell' };
  const roleOf = (el) => {
    if (el.getAttribute('role')) return el.getAttribute('role');
    if (el.tagName === 'INPUT') {
      if (el.type === 'hidden') return null;
      if (['checkbox', 'radio'].includes(el.type)) return el.type;
      if (['submit', 'button', 'reset'].includes(el.type)) return 'button';
      return 'textbox';
    }
    return tags[el.tagName] || null;
  };
  const nameOf = (el) => (el.getAttribute('aria-label') || (el.labels && el.labels[0] && el.labels[0].innerText) ||
    el.getAttribute('alt') || el.getAttribute('placeholder') || el.getAttribute('title') || el.innerText || el.value || '')
    .trim().replace(/\s+/g, ' ').slice(0, 120);
  const out = [];
  let n = 0;
  const walk = (node, depth) => {
    for (const el of node.children) {
      if (out.length >= 4000) return;
      const role = roleOf(el);
      const box = el.getBoundingClientRect();
      if (role && box.width > 0 && box.height > 0) {
        let line = '  '.repeat(depth) + '- ' + role + ' "' + nameOf(el).replace(/"/g, "'") + '"';
        if (acting.has(role)) {
          const ref = 'e' + (++n);
          refs.set(ref, el);
          line += ' [ref=' + ref + ']';
        }
        out.push(line);
        if (!acting.has(role) && !['paragraph', 'heading', 'listitem', 'cell'].includes(role)) walk(el, depth + 1);
      } else {
        walk(el, depth);
      }
    }
  };
  walk(document.body || document.documentElement, 0);
  return '- Page URL: ' + location.href + '\n- Page Title: ' + document.title + '\n' + out.join('\n');
})()"#;

impl Chat {
    pub async fn open(cdp: Arc<Cdp>) -> Result<Chat> {
        let created = cdp
            .call(
                None,
                "Target.createBrowserContext",
                json!({ "disposeOnDetach": false }),
            )
            .await?;
        let context = text(&created, "browserContextId")?;
        let target = cdp
            .call(
                None,
                "Target.createTarget",
                json!({ "url": "about:blank", "browserContextId": context }),
            )
            .await?;
        let target = text(&target, "targetId")?;
        let attached = cdp
            .call(
                None,
                "Target.attachToTarget",
                json!({ "targetId": target, "flatten": true }),
            )
            .await?;
        let session = text(&attached, "sessionId")?;
        let chat = Chat {
            cdp,
            context,
            session,
        };
        chat.page(
            "Emulation.setDeviceMetricsOverride",
            json!({ "width": 1280, "height": 720, "deviceScaleFactor": 1, "mobile": false }),
        )
        .await?;
        Ok(chat)
    }

    /// Disposes the context: its pages, cookies, storage and cache go with it.
    pub async fn close(&self) -> Result<()> {
        self.cdp
            .call(
                None,
                "Target.disposeBrowserContext",
                json!({ "browserContextId": self.context }),
            )
            .await
            .map(drop)
    }

    /// Runs one tool and returns MCP content.
    pub async fn tool(&self, name: &str, args: &Value) -> Result<Vec<Value>> {
        let arg = |key: &str| args.get(key).and_then(Value::as_str);
        // @playwright/mcp names the element `target`; older versions said `ref`.
        let element = || arg("target").or_else(|| arg("ref"));
        match name {
            "browser_navigate" => {
                let url = arg("url").context("browser_navigate needs a url")?;
                let result = self.page("Page.navigate", json!({ "url": url })).await?;
                if let Some(error) = result.get("errorText").and_then(Value::as_str) {
                    bail!("could not open {url}: {error}");
                }
                self.settle().await?;
                self.snapshot_content().await
            }
            "browser_snapshot" => self.snapshot_content().await,
            "browser_click" => {
                let (x, y) = self
                    .center(element().context("browser_click needs a target")?)
                    .await?;
                for kind in ["mouseMoved", "mousePressed", "mouseReleased"] {
                    self.page(
                        "Input.dispatchMouseEvent",
                        json!({ "type": kind, "x": x, "y": y, "button": "left", "clickCount": 1 }),
                    )
                    .await?;
                }
                self.settle().await?;
                self.snapshot_content().await
            }
            "browser_type" => {
                let target = element().context("browser_type needs a target")?;
                self.evaluate(&format!(
                    "(() => {{ const el = window.__chauffeurRefs && window.__chauffeurRefs.get({}); \
                     if (!el) throw new Error('no element has this ref: take a new snapshot'); \
                     el.focus(); if ('select' in el) el.select(); }})()",
                    json!(target)
                ))
                .await?;
                let text = arg("text").unwrap_or_default();
                self.page("Input.insertText", json!({ "text": text }))
                    .await?;
                if args.get("submit").and_then(Value::as_bool) == Some(true) {
                    for kind in ["keyDown", "keyUp"] {
                        self.page(
                            "Input.dispatchKeyEvent",
                            json!({ "type": kind, "key": "Enter", "code": "Enter", "windowsVirtualKeyCode": 13, "text": "\r" }),
                        )
                        .await?;
                    }
                }
                self.settle().await?;
                self.snapshot_content().await
            }
            "browser_take_screenshot" => {
                let shot = self
                    .page("Page.captureScreenshot", json!({ "format": "png" }))
                    .await?;
                Ok(vec![
                    json!({ "type": "image", "mimeType": "image/png", "data": text(&shot, "data")? }),
                ])
            }
            "browser_evaluate" => {
                let function = arg("function").context("browser_evaluate needs a function")?;
                let value = self.evaluate(&format!("({function})()")).await?;
                Ok(vec![
                    json!({ "type": "text", "text": format!("### Result\n{value}") }),
                ])
            }
            "browser_tabs" => {
                let targets = self.cdp.call(None, "Target.getTargets", json!({})).await?;
                let tabs: Vec<String> = targets["targetInfos"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|t| t["type"] == "page" && t["browserContextId"] == self.context)
                    .enumerate()
                    .map(|(i, t)| format!("- {i}: [{}]({})", t["title"], t["url"]))
                    .collect();
                Ok(vec![
                    json!({ "type": "text", "text": format!("### Open tabs\n{}", tabs.join("\n")) }),
                ])
            }
            _ => bail!("unknown tool {name}"),
        }
    }

    async fn page(&self, method: &str, params: Value) -> Result<Value> {
        self.cdp.call(Some(&self.session), method, params).await
    }

    async fn evaluate(&self, expression: &str) -> Result<Value> {
        let result = self
            .page(
                "Runtime.evaluate",
                json!({ "expression": expression, "returnByValue": true, "awaitPromise": true }),
            )
            .await?;
        if let Some(details) = result.get("exceptionDetails") {
            let message = details["exception"]["description"]
                .as_str()
                .or(details["text"].as_str())
                .unwrap_or("the script threw");
            bail!("{message}");
        }
        Ok(result["result"]["value"].clone())
    }

    async fn snapshot_content(&self) -> Result<Vec<Value>> {
        let outline = self.evaluate(SNAPSHOT_JS).await?;
        Ok(vec![
            json!({ "type": "text", "text": format!("### Page\n{}", outline.as_str().unwrap_or_default()) }),
        ])
    }

    async fn center(&self, target: &str) -> Result<(f64, f64)> {
        let point = self
            .evaluate(&format!(
                "(() => {{ const el = window.__chauffeurRefs && window.__chauffeurRefs.get({}); \
                 if (!el) throw new Error('no element has this ref: take a new snapshot'); \
                 el.scrollIntoView({{ block: 'center' }}); const r = el.getBoundingClientRect(); \
                 return [r.x + r.width / 2, r.y + r.height / 2]; }})()",
                json!(target)
            ))
            .await?;
        match (point[0].as_f64(), point[1].as_f64()) {
            (Some(x), Some(y)) => Ok((x, y)),
            _ => Err(anyhow!("could not locate {target}")),
        }
    }

    /// Waits for the document to finish loading, then a short settle as @playwright/mcp does
    /// (500 ms by default) so work started by the action can land.
    async fn settle(&self) -> Result<()> {
        tokio::time::sleep(Duration::from_millis(100)).await;
        let deadline = Instant::now() + Duration::from_secs(30);
        while Instant::now() < deadline {
            // A navigation can destroy the context mid-call: that is a retry, not a failure.
            if let Ok(state) = self.evaluate("document.readyState").await
                && state == "complete"
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        tokio::time::sleep(Duration::from_millis(400)).await;
        Ok(())
    }
}

fn text(value: &Value, key: &str) -> Result<String> {
    value[key]
        .as_str()
        .map(str::to_owned)
        .with_context(|| format!("the browser's answer has no {key}"))
}
