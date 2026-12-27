//! How this Mac writes an hour. The web view knows the language of the app, not the clock the user
//! set: in English on a Mac set to France, it writes 11:10 PM where the menu bar says 23:10.

use objc2_foundation::{NSDateFormatter, NSLocale, ns_string};

/// Whether hours are written `23:10` rather than `11:10 PM`.
#[tauri::command]
pub fn twenty_four_hour_clock() -> bool {
    whole_day(&NSLocale::currentLocale())
}

fn whole_day(locale: &NSLocale) -> bool {
    // "j" is the hour as the locale writes it, or as the user's own setting over it does.
    NSDateFormatter::dateFormatFromTemplate_options_locale(ns_string!("j"), 0, Some(locale))
        .is_some_and(|pattern| pattern.to_string().contains(['H', 'k']))
}

#[cfg(test)]
mod tests {
    use super::*;
    use objc2_foundation::NSString;

    #[test]
    fn the_region_says_how_an_hour_is_written_whatever_the_language() {
        let written = |id: &str| {
            whole_day(&NSLocale::localeWithLocaleIdentifier(&NSString::from_str(
                id,
            )))
        };
        assert!(!written("en_US"));
        assert!(written("fr_FR"));
        assert!(written("en_US@rg=frzzzz"));
        assert!(!written("fr_FR@rg=uszzzz"));
    }
}
