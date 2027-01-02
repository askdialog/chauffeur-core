#![cfg(target_os = "linux")]

use std::os::unix::fs::PermissionsExt;
use std::process::Command;

#[test]
fn doctor_reports_each_mobile_credentials_store_without_printing_the_key() {
    let user = std::env::temp_dir().join(format!("chauffeur-doctor-{}", uuid::Uuid::now_v7()));
    let config = user.join(".config/chauffeur");
    std::fs::create_dir_all(&config).unwrap();
    let key = config.join("mobile-relay-token");
    std::fs::write(&key, "file-value").unwrap();
    std::fs::set_permissions(&key, std::fs::Permissions::from_mode(0o600)).unwrap();
    let tool = user.join("secret-tool");
    std::fs::write(
        &tool,
        "#!/bin/sh\n[ \"$3\" = chauffeur-office ] || exit 1\necho keyring-value\n",
    )
    .unwrap();
    std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_chauffeur"))
        .env_clear()
        .env("HOME", &user)
        .env("PATH", &user)
        .arg("doctor")
        .output()
        .unwrap();
    std::fs::remove_dir_all(&user).unwrap();
    let report = String::from_utf8(output.stdout).unwrap();
    assert!(
        report.contains("mobile relay credential: file readable only by you (0600)"),
        "{report}"
    );
    assert!(
        report.contains("Google sign-in: system keyring"),
        "{report}"
    );
    assert!(
        report.contains("Secret Service: system keyring available"),
        "{report}"
    );
    assert!(!report.contains("-value"));
}
