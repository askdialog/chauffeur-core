//! The microphone beside what is written to an agent starts macOS's own dictation, as pressing Fn
//! twice does: the text comes at the caret as it is said. macOS listens and transcribes, and asks
//! by itself to turn dictation on; Chauffeur hears nothing and sends nothing anywhere.

use objc2::{MainThreadMarker, sel};
use objc2_app_kit::NSApplication;

/// False when macOS does not take the request, or another window than the main one asks: a document's
/// or the About window's page has nothing to dictate.
#[tauri::command]
pub fn start_dictation(window: tauri::WebviewWindow) -> bool {
    let Some(main) = MainThreadMarker::new().filter(|_| window.label() == "main") else {
        return false;
    };
    // SAFETY: the action of the Edit menu's own "Start Dictation…", which takes a nil sender.
    unsafe {
        NSApplication::sharedApplication(main).sendAction_to_from(sel!(startDictation:), None, None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use objc2::ClassType;

    #[test]
    fn this_macos_has_a_dictation_to_start() {
        let method = NSApplication::class().instance_method(sel!(startDictation:));
        assert!(method.is_some());
    }
}
