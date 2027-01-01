use std::io::Write;
use std::process::{Command, Stdio};

#[test]
fn every_stream_gets_the_length_reward_and_the_same_recognizer_reads_two_batches() {
    let dir = tempfile::tempdir().unwrap();
    let lib = dir.path().join("mock.so");
    assert!(
        Command::new("cc")
            .args(["-shared", "-fPIC", "tests/api.c", "-o"])
            .arg(&lib)
            .status()
            .unwrap()
            .success()
    );
    let mut child = Command::new(env!("CARGO_BIN_EXE_chauffeur-dictation"))
        .arg(lib)
        .args([
            "encoder", "decoder", "joiner", "tokens", "cpu", "4", "words",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut batch = 2u32.to_le_bytes().to_vec();
    for _ in 0..2 {
        batch.extend(1u32.to_le_bytes());
        batch.extend((-16384i16).to_le_bytes());
    }
    child
        .stdin
        .take()
        .unwrap()
        .write_all(&batch.repeat(2))
        .unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success());
    let reply = b"\x02\0\0\0\x02\0\0\0ok\x02\0\0\0ok";
    assert_eq!(
        out.stdout,
        [b"ready\n".as_slice(), &reply.repeat(2)].concat()
    );
}
