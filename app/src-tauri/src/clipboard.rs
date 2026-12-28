#[cfg(target_os = "macos")]
use objc2_app_kit::{NSPasteboard, NSPasteboardTypeHTML, NSPasteboardTypeString};

#[tauri::command]
pub fn copy_text(plain: String, html: Option<String>) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        write(&NSPasteboard::generalPasteboard(), &plain, html.as_deref())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (plain, html);
        Err("Native clipboard copying is not supported on this platform".into())
    }
}

#[cfg(target_os = "macos")]
fn write(board: &NSPasteboard, plain: &str, html: Option<&str>) -> Result<(), String> {
    use objc2_foundation::NSString;

    board.clearContents();
    if !board.setString_forType(&NSString::from_str(plain), unsafe {
        NSPasteboardTypeString
    }) {
        return Err("macOS refused to copy the text".into());
    }
    if let Some(html) = html
        && !board.setString_forType(&NSString::from_str(html), unsafe { NSPasteboardTypeHTML })
    {
        return Err("macOS refused to copy the HTML".into());
    }
    Ok(())
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    #[test]
    fn copying_plain_text_replaces_both_previous_formats() {
        let board = NSPasteboard::pasteboardWithUniqueName();
        let plain = unsafe { NSPasteboardTypeString };
        let html = unsafe { NSPasteboardTypeHTML };
        write(&board, "one\ntwo", Some("<b>one</b><br>two")).unwrap();
        assert_eq!(board.stringForType(plain).unwrap().to_string(), "one\ntwo");
        assert_eq!(
            board.stringForType(html).unwrap().to_string(),
            "<b>one</b><br>two"
        );
        write(&board, "three", None).unwrap();
        assert_eq!(board.stringForType(plain).unwrap().to_string(), "three");
        assert!(board.stringForType(html).is_none());
    }
}
