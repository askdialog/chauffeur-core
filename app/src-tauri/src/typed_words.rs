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
    use objc2::{AllocAnyThread, rc::Retained};
    use objc2_foundation::NSString;
    use std::path::PathBuf;

    /// Preferences in a folder of this run's own, gone at its end, a failed one included: under a
    /// plain name, each run would leave a file among the user's.
    struct Throwaway {
        folder: PathBuf,
        suite: Retained<NSString>,
        defaults: Retained<NSUserDefaults>,
    }

    impl Throwaway {
        fn new() -> Self {
            let name = format!("chauffeur-typed-words-{}", std::process::id());
            let folder = std::env::temp_dir().join(name);
            std::fs::create_dir_all(&folder).unwrap();
            let suite = NSString::from_str(folder.join("preferences").to_str().unwrap());
            let defaults =
                NSUserDefaults::initWithSuiteName(NSUserDefaults::alloc(), Some(&suite)).unwrap();
            Self {
                folder,
                suite,
                defaults,
            }
        }
    }

    impl Drop for Throwaway {
        fn drop(&mut self) {
            self.defaults.removePersistentDomainForName(&self.suite);
            let _ = std::fs::remove_dir_all(&self.folder);
        }
    }

    #[test]
    fn words_stay_as_typed_unless_the_user_asked_for_corrections() {
        let throwaway = Throwaway::new();
        let defaults = &throwaway.defaults;
        let correct = ns_string!("WebAutomaticSpellingCorrectionEnabled");
        off_by_default(defaults);
        assert!(defaults.objectForKey(correct).is_some() && !defaults.boolForKey(correct));
        defaults.setBool_forKey(true, correct);
        off_by_default(defaults);
        assert!(defaults.boolForKey(correct));
    }
}
