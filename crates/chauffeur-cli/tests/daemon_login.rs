//! `daemon install` and `daemon uninstall`, run for a user whose launchd, systemd and daemon only
//! note that they were called.

use std::os::unix::fs::PermissionsExt;
use std::process::Command;

#[test]
fn a_second_chauffeur_never_reaches_the_launchd_or_systemd_of_the_first() {
    let user = std::env::temp_dir().join(format!("chauffeur-login-{}", std::process::id()));
    std::fs::create_dir_all(&user).unwrap();
    let called = user.join("called");
    for program in ["launchctl", "systemctl", "chauffeurd"] {
        let file = user.join(program);
        let note = format!("#!/bin/sh\necho {program} \"$@\" >> {}\n", called.display());
        std::fs::write(&file, note).unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    for args in [
        &["daemon", "install"][..],
        &["daemon", "uninstall"],
        &["--json", "daemon", "uninstall"],
        &["daemon", "install", "--real-daemon"],
    ] {
        // Without CHAUFFEUR_HOME, its folder is in a HOME that is not the account's, which launchd
        // and systemd do not follow.
        for home in [Some(user.join("second")), None] {
            let output = Command::new(env!("CARGO_BIN_EXE_chauffeur"))
                .env_clear()
                .env("HOME", &user)
                .env("PATH", &user)
                .env("CHAUFFEURD", user.join("chauffeurd"))
                .envs(home.map(|home| ("CHAUFFEUR_HOME", home)))
                .args(args)
                .output()
                .unwrap();
            let said = String::from_utf8([output.stdout, output.stderr].concat()).unwrap();
            assert!(!output.status.success(), "{args:?} went on: {said}");
            assert!(said.contains("cannot start at login"), "{args:?}: {said}");
        }
    }
    assert!(
        !called.exists(),
        "called: {}",
        std::fs::read_to_string(&called).unwrap()
    );
    std::fs::remove_dir_all(&user).unwrap();
}
