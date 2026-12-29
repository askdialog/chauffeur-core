//! What is typed stays as typed (docs/adr/what-is-typed-stays-as-typed.md). macOS corrects the words
//! of a web view as it does everywhere, and what is written to an agent is full of names it takes
//! for mistakes. The fields say so themselves (`proseFieldProps`); this is WebKit's own switch.

use objc2_foundation::{NSUserDefaults, ns_string};

/// Off unless the user turned it on, from a field's right click (Spelling and Grammar). WebKit reads
/// it with the first web view: call it before.
pub fn keep() {
    off_by_default(&NSUserDefaults::standardUserDefaults());
}

fn off_by_default(defaults: &NSUserDefaults) {
    let correct = ns_string!("WebAutomaticSpellingCorrectionEnabled");
    if defaults.objectForKey(correct).is_none() {
        defaults.setBool_forKey(false, correct);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use objc2::AllocAnyThread;

    #[test]
    fn words_stay_as_typed_unless_the_user_asked_for_corrections() {
        let suite = ns_string!("com.askdialog.chauffeur.test-typed-words");
        let defaults =
            NSUserDefaults::initWithSuiteName(NSUserDefaults::alloc(), Some(suite)).unwrap();
        let correct = ns_string!("WebAutomaticSpellingCorrectionEnabled");
        defaults.removePersistentDomainForName(suite);
        off_by_default(&defaults);
        assert!(defaults.objectForKey(correct).is_some() && !defaults.boolForKey(correct));
        defaults.setBool_forKey(true, correct);
        off_by_default(&defaults);
        assert!(defaults.boolForKey(correct));
        defaults.removePersistentDomainForName(suite);
    }
}
