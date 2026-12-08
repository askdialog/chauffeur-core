//! A document of the chat in a window of its own, to put on another screen. It is one window,
//! reused for whichever document is opened there, so that it comes back where the user left it.
//! It loads the app's `document.html`, which frames the daemon's preview of the document in a
//! sandboxed frame, as the reader does; it has no Tauri capabilities.

use tauri::Manager;

const LABEL: &str = "document";

/// The daemon's preview of a workspace file: `http://127.0.0.1:<port>/files/…`, nothing else.
fn preview_url(url: &str) -> Option<url::Url> {
    let url = url::Url::parse(url).ok()?;
    (url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port().is_some()
        && url.path().starts_with("/files/")
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none())
    .then_some(url)
}

/// The page's address in the app: the document it shows rides in the fragment, so that a reload
/// keeps it.
fn page_path(url: &url::Url, title: &str) -> String {
    let encode =
        |value: &str| url::form_urlencoded::byte_serialize(value.as_bytes()).collect::<String>();
    format!(
        "document.html#url={}&title={}",
        encode(url.as_str()),
        encode(title)
    )
}

/// The window may only show the app's document page (a document's own links stay in its frame).
fn navigation_allowed(url: &tauri::Url) -> bool {
    url.path() == "/document.html"
        && match url.scheme() {
            "tauri" => url.host_str() == Some("localhost"),
            "http" | "https" => matches!(url.host_str(), Some("localhost" | "tauri.localhost")),
            _ => false,
        }
}

#[tauri::command]
pub fn open_document_window(
    window: tauri::WebviewWindow,
    url: String,
    title: String,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Only the main Chauffeur window can open a document window".into());
    }
    let url = preview_url(&url).ok_or("Not a document preview")?;
    let title: String = title.chars().take(200).collect();
    let app = window.app_handle();
    let path = page_path(&url, &title);
    if let Some(existing) = app.get_webview_window(LABEL) {
        let mut target = existing.url().map_err(|e| e.to_string())?;
        target.set_fragment(path.split_once('#').map(|(_, fragment)| fragment));
        existing.navigate(target).map_err(|e| e.to_string())?;
        existing.set_title(&title).map_err(|e| e.to_string())?;
        if existing.is_minimized().unwrap_or(false) {
            existing.unminimize().map_err(|e| e.to_string())?;
        }
        existing.show().map_err(|e| e.to_string())?;
        return existing.set_focus().map_err(|e| e.to_string());
    }
    tauri::WebviewWindowBuilder::new(app, LABEL, tauri::WebviewUrl::App(path.into()))
        .title(&title)
        .inner_size(1000.0, 1100.0)
        .min_inner_size(400.0, 300.0)
        .background_color(tauri::window::Color(255, 255, 255, 255))
        .on_navigation(navigation_allowed)
        .build()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// After the agent changed a document: the window reloads it if it shows this one.
#[tauri::command]
pub fn refresh_document_window(window: tauri::WebviewWindow, url: String) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Only the main Chauffeur window can refresh the document window".into());
    }
    let url = preview_url(&url).ok_or("Not a document preview")?;
    let Some(document) = window.app_handle().get_webview_window(LABEL) else {
        return Ok(());
    };
    let argument = serde_json::to_string(url.as_str()).map_err(|e| e.to_string())?;
    document
        .eval(format!("window.__chauffeurRefresh?.({argument})"))
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_daemon_preview_opens() {
        assert!(
            preview_url("http://127.0.0.1:41000/files/secret/ws/.chauffeur/artifacts/a/index.html")
                .is_some()
        );
        for url in [
            "https://127.0.0.1:41000/files/s/ws/a.html",
            "http://example.com:41000/files/s/ws/a.html",
            "http://127.0.0.1:41000/media/ws",
            "http://user@127.0.0.1:41000/files/s/ws/a.html",
            "http://127.0.0.1:41000/files/s/ws/a.html#x",
            "javascript:alert(1)",
        ] {
            assert!(preview_url(url).is_none(), "{url}");
        }
    }

    #[test]
    fn the_document_rides_in_the_fragment() {
        let url = preview_url("http://127.0.0.1:41000/files/s/ws/a%20b.html?x=1").unwrap();
        let path = page_path(&url, "Cadre légal & R&D");
        let page = url::Url::parse("tauri://localhost/")
            .unwrap()
            .join(&path)
            .unwrap();
        assert_eq!(page.path(), "/document.html");
        let fields: Vec<(String, String)> =
            url::form_urlencoded::parse(page.fragment().unwrap().as_bytes())
                .map(|(k, v)| (k.into_owned(), v.into_owned()))
                .collect();
        assert_eq!(
            fields,
            [
                (
                    "url".into(),
                    "http://127.0.0.1:41000/files/s/ws/a%20b.html?x=1".into()
                ),
                ("title".into(), "Cadre légal & R&D".into()),
            ]
        );
    }

    #[test]
    fn the_window_stays_on_the_document_page() {
        for allowed in [
            "tauri://localhost/document.html#url=x",
            "http://localhost:1420/document.html",
            "http://tauri.localhost/document.html",
        ] {
            assert!(navigation_allowed(&allowed.parse().unwrap()), "{allowed}");
        }
        for refused in [
            "tauri://localhost/index.html",
            "http://127.0.0.1:41000/files/s/a.html",
            "https://example.com/document.html",
        ] {
            assert!(!navigation_allowed(&refused.parse().unwrap()), "{refused}");
        }
    }
}
