//! A stand-in for the program that writes dictations down, which the tests compile: on macOS a script
//! would not do, for what runs there may start no interpreter. For each sound, a line of JSON whose text
//! is how many samples it holds. Having no environment, it is told to do otherwise by files beside the
//! model.

use std::io::Write;
use std::net::TcpStream;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

fn main() {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    if arguments.len() == 8 {
        return preview(&arguments);
    }
    let option = |name: &str| {
        let mut found = arguments
            .iter()
            .filter_map(|given| given.strip_prefix(name));
        found.next().unwrap_or_else(|| panic!("no {name}"))
    };
    let folder = Path::new(option("--tokens=")).parent().unwrap();
    for file in ["--encoder=", "--decoder=", "--joiner="] {
        assert!(Path::new(option(file)).is_file());
    }
    let told = |what: &str| std::fs::read_to_string(folder.join(what)).ok();
    let words = std::fs::read_to_string(option("--hotwords-file=")).unwrap();
    if told("fails").is_some() {
        eprintln!("cannot do with {words}");
        std::process::exit(255);
    }
    if told("hangs").is_some() {
        std::thread::sleep(Duration::from_secs(60));
    }
    let mut sounds: Vec<&String> = arguments
        .iter()
        .filter(|given| !given.starts_with("--"))
        .collect();
    if told("skips-the-last").is_some() {
        sounds.pop();
    }
    for sound in sounds {
        let started = now();
        let wav = std::fs::read(sound).unwrap();
        let mut text = samples(&wav).to_string();
        if let Some(this) = told("says") {
            text = this;
        }
        if told("says-how-loud").is_some() {
            text = loudest(&wav).to_string();
        }
        if told("says-when").is_some() {
            std::thread::sleep(Duration::from_millis(50));
            text = format!("{started}-{}", now());
        }
        // A file out of its reach, then an address.
        if let Some(reach) = told("says-what-it-has") {
            let (file, address) = reach.split_once('\n').unwrap();
            let environment = std::env::vars_os().count();
            let reads = std::fs::read(file).is_ok();
            let writes = std::fs::write(folder.join("written"), "").is_ok();
            let connects = TcpStream::connect(address.trim()).is_ok();
            text = format!(
                "environment {environment}, files {}, reads {reads}, writes {writes}, \
                 connects {connects}, in front {}",
                files_not_given(&arguments),
                in_front()
            );
        }
        if told("says-its-words").is_some() {
            text = words.clone();
        }
        if told("says-its-command").is_some() {
            text = arguments.join(" ");
        }
        // As the real one writes it: what else it gives is of no use to a dictation.
        println!(
            r#"{{"lang": "", "emotion": "", "text": {text:?}, "timestamps": [0.08], "words": []}}"#
        );
        std::io::stdout().flush().unwrap();
    }
}

/// How many files it has open that its command does not name, its input and outputs left out.
fn files_not_given(arguments: &[String]) -> usize {
    let open: Vec<String> = std::fs::read_dir("/dev/fd")
        .unwrap()
        .map(|file| file.unwrap().file_name().into_string().unwrap())
        .collect();
    let given = |number: &String| {
        let path = format!("/dev/fd/{number}");
        arguments.iter().any(|argument| argument.ends_with(&path))
    };
    let program = std::env::current_exe().unwrap();
    let others = open.iter().filter(|number| {
        let path = format!("/dev/fd/{number}");
        // Closed since, it is the one the list was read from.
        let there = std::fs::metadata(&path).is_ok();
        // What runs the programs of another processor (Rosetta, on Linux) holds each one open.
        let itself = std::fs::read_link(&path).is_ok_and(|file| file == program);
        number.parse::<u32>().unwrap() > 2 && there && !itself && !given(number)
    });
    others.count()
}

/// How many samples a WAV file holds, its header being right.
fn samples(wav: &[u8]) -> usize {
    let number = |at: usize| u32::from_le_bytes(wav[at..at + 4].try_into().unwrap()) as usize;
    assert_eq!((&wav[..4], &wav[8..16]), (&b"RIFF"[..], &b"WAVEfmt "[..]));
    assert_eq!((number(4), number(40)), (wav.len() - 8, wav.len() - 44));
    assert_eq!((number(24), number(28)), (16_000, 32_000));
    number(40) / 2
}

fn loudest(wav: &[u8]) -> u16 {
    let samples = wav[44..].chunks_exact(2);
    let sizes = samples.map(|two| i16::from_le_bytes([two[0], two[1]]).unsigned_abs());
    sizes.max().unwrap()
}

/// Whether macOS runs it as it runs the app in front.
#[cfg(target_os = "macos")]
fn in_front() -> bool {
    unsafe extern "C" {
        static mach_task_self_: u32;
        fn task_policy_get(
            task: u32,
            flavor: u32,
            policy: *mut i32,
            count: *mut u32,
            default: *mut i32,
        ) -> i32;
    }
    let (mut role, mut count, mut default) = (0, 1, 0);
    let asked = unsafe { task_policy_get(mach_task_self_, 1, &mut role, &mut count, &mut default) };
    asked == 0 && role == 1
}

#[cfg(not(target_os = "macos"))]
fn in_front() -> bool {
    false
}

fn now() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_micros()
}

fn preview(args: &[String]) {
    use std::io::Read;
    let folder = Path::new(&args[4]).parent().unwrap();
    let words = std::fs::read_to_string(&args[7]).unwrap();
    assert!(words.contains("r e b a s e"));
    assert_eq!(std::env::vars_os().count(), 0);
    let mut input = std::io::stdin().lock();
    let mut out = std::io::stdout().lock();
    out.write_all(b"ready\n").unwrap();
    out.flush().unwrap();
    let mut bytes = [0; 4];
    while input.read_exact(&mut bytes).is_ok() {
        let count = u32::from_le_bytes(bytes);
        if folder.join("bad").exists() {
            out.write_all(&0u32.to_le_bytes()).unwrap();
            out.flush().unwrap();
            return;
        }
        out.write_all(&bytes).unwrap();
        for _ in 0..count {
            input.read_exact(&mut bytes).unwrap();
            let n = u32::from_le_bytes(bytes);
            input.read_exact(&mut vec![0; n as usize * 2]).unwrap();
            let text = format!("la scie {} {n}", std::process::id());
            out.write_all(&(text.len() as u32).to_le_bytes()).unwrap();
            out.write_all(text.as_bytes()).unwrap();
        }
        out.flush().unwrap();
    }
}
