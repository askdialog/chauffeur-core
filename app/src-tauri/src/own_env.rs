//! The environment of an app built to run beside the user's own Chauffeur (scripts/staging-app.sh):
//! its folders, ports and tools, compiled in. The app sets it before anything reads a variable,
//! and the daemon it starts inherits it.
//!
//! The bundle's `LSEnvironment` would not do: the environment the app is opened from wins over it.
//! `open`, run in a terminal of the user's own Chauffeur, passes on that one's `CHAUFFEUR_HOME`, and
//! this app would drive the user's own daemon.

use std::ffi::OsString;

/// `NAME=value`, one a line. Unset in every other build, which takes its environment as it comes.
const COMPILED_IN: Option<&str> = option_env!("CHAUFFEUR_STAGING_ENV");

/// Replaces the environment's Chauffeur variables with the build's own.
pub fn apply() {
    let Some(own) = COMPILED_IN else { return };
    for (name, value) in changes(own, std::env::vars_os().map(|(name, _)| name)) {
        // SAFETY: called first thing in main, before any other thread exists.
        unsafe {
            match value {
                Some(value) => std::env::set_var(name, value),
                None => std::env::remove_var(name),
            }
        }
    }
}

/// The variables to remove (no value), then to set, in an environment that has those `inherited`.
fn changes(
    own: &str,
    inherited: impl Iterator<Item = OsString>,
) -> Vec<(OsString, Option<OsString>)> {
    let removed = inherited
        .filter(|name| name.as_encoded_bytes().starts_with(b"CHAUFFEUR"))
        .map(|name| (name, None));
    let set = own
        .lines()
        .filter_map(|line| line.split_once('='))
        .map(|(name, value)| (name.into(), Some(value.into())));
    removed.chain(set).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opened_from_the_users_own_chauffeur_it_keeps_none_of_its_variables() {
        let mut env = std::collections::BTreeMap::from(
            [
                ("PATH", "/usr/bin"),
                ("CHAUFFEUR_HOME", "/u/.chauffeur"),
                ("CHAUFFEUR_WORKSPACE_ID", "01a"),
                ("CHAUFFEURD", "/u/target/debug/chauffeurd"),
            ]
            .map(|(name, value)| (OsString::from(name), OsString::from(value))),
        );
        let own = "CHAUFFEUR_HOME=/u/.chauffeur-staging\nCHAUFFEUR_REPOS_DIR=/u/staging/my repos\n";
        for (name, value) in changes(own, env.clone().into_keys()) {
            match value {
                Some(value) => env.insert(name, value),
                None => env.remove(&name),
            };
        }
        let expected = [
            ("CHAUFFEUR_HOME", "/u/.chauffeur-staging"),
            ("CHAUFFEUR_REPOS_DIR", "/u/staging/my repos"),
            ("PATH", "/usr/bin"),
        ]
        .map(|(name, value)| (OsString::from(name), OsString::from(value)));
        assert_eq!(env.into_iter().collect::<Vec<_>>(), expected);
    }
}
