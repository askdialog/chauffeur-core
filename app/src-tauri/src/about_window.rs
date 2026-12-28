//! About Chauffeur: a small window of the app's own, in the place of macOS's standard panel. It
//! loads the app's `about.html`, told what it shows in its address; it has no Tauri capabilities.

use tauri::Manager;

pub const LABEL: &str = "about";

/// The release notes of this version, where its build is published; none for a build of one's own.
fn release_notes(version: &str) -> Option<String> {
    let repo = option_env!("CHAUFFEUR_RELEASE_REPO").filter(|repo| !repo.is_empty())?;
    // Both editions are published there: their tags tell them apart (chauffeurd's update.rs).
    let tag = match option_env!("CHAUFFEUR_RELEASE_CHANNEL") {
        Some("dialog") => format!("v{version}"),
        _ => format!("core-v{version}"),
    };
    Some(format!("https://github.com/{repo}/releases/tag/{tag}"))
}

fn page_path(name: &str, version: &str, build: &str, notes: Option<&str>) -> String {
    let mut shown = url::form_urlencoded::Serializer::new(String::new());
    shown
        .append_pair("name", name)
        .append_pair("version", version)
        .append_pair("build", build);
    if let Some(notes) = notes {
        shown.append_pair("notes", notes);
    }
    format!("about.html#{}", shown.finish())
}

fn navigation_allowed(url: &tauri::Url) -> bool {
    url.path() == "/about.html"
        && match url.scheme() {
            "tauri" => url.host_str() == Some("localhost"),
            "http" | "https" => matches!(url.host_str(), Some("localhost" | "tauri.localhost")),
            _ => false,
        }
}

pub fn open(app: &tauri::AppHandle) -> tauri::Result<()> {
    if let Some(existing) = app.get_webview_window(LABEL) {
        existing.show()?;
        return existing.set_focus();
    }
    let package = app.package_info();
    let version = package.version.to_string();
    let path = page_path(
        &package.name,
        &version,
        crate::daemon::BUILD,
        release_notes(&version).as_deref(),
    );
    let window = tauri::WebviewWindowBuilder::new(app, LABEL, tauri::WebviewUrl::App(path.into()))
        .title(format!("About {}", package.name))
        .inner_size(320.0, 392.0)
        .resizable(false)
        .minimizable(false)
        .maximizable(false)
        .center()
        // The page's own (`--color-sidebar`), which the title bar takes too.
        .background_color(tauri::window::Color(0x13, 0x13, 0x16, 0xff))
        .on_navigation(navigation_allowed);
    #[cfg(target_os = "macos")]
    let window = window
        .title_bar_style(tauri::TitleBarStyle::Transparent)
        .hidden_title(true);
    window.build().map(|_| ())
}

/// It goes with the main window: left alone, it would keep Chauffeur open with nothing to work in.
pub fn on_window_event(window: &tauri::Window, event: &tauri::WindowEvent) {
    if window.label() == "main"
        && matches!(event, tauri::WindowEvent::Destroyed)
        && let Some(about) = window.get_webview_window(LABEL)
    {
        let _ = about.close();
    }
}

/// The page's own ⌘W and Escape: the menu's ⌘W may be another key, or none.
#[tauri::command]
pub fn close_about_window(window: tauri::WebviewWindow) {
    if window.label() == LABEL {
        let _ = window.close();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_it_shows_rides_in_the_fragment() {
        assert_eq!(
            page_path("Chauffeur", "1.2.3", "1.2.3+0bcd7a5.20261228090000", None),
            "about.html#name=Chauffeur&version=1.2.3&build=1.2.3%2B0bcd7a5.20261228090000"
        );
        assert!(
            page_path(
                "Chauffeur",
                "1.2.3",
                "1.2.3",
                Some("https://example.com/a?b=1&c")
            )
            .ends_with("&notes=https%3A%2F%2Fexample.com%2Fa%3Fb%3D1%26c")
        );
    }

    #[test]
    fn the_window_stays_on_its_page() {
        let allowed = |url: &str| navigation_allowed(&url.parse().unwrap());
        assert!(allowed("tauri://localhost/about.html#version=1.2.3"));
        assert!(allowed("http://localhost:1420/about.html"));
        for url in [
            "tauri://localhost/index.html",
            "https://example.com/about.html",
            "file:///about.html",
        ] {
            assert!(!allowed(url), "{url}");
        }
    }
}
