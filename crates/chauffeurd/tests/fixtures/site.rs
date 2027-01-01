//! A stand-in for the sites files are published on: it gives them from where it is asked, as they do,
//! and fails as they can.

use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// What it gave, and what it does instead.
#[derive(Default)]
pub struct Served {
    pub downloads: AtomicUsize,
    pub bytes: AtomicUsize,
    /// What was downloaded, and from which byte on.
    pub asked: Mutex<Vec<(String, usize)>>,
    /// Closes the next download halfway.
    pub cuts: AtomicBool,
    /// Ends the next download halfway, as if that were all of it.
    pub ends: AtomicBool,
    /// Says nothing past the half of a download, for as long as it is set.
    pub holds: AtomicBool,
    /// Has nothing to give.
    pub refuses: AtomicBool,
    /// Gives files from their start alone.
    pub never_goes_on: AtomicBool,
}

/// Serves at `listener` what `published` gives for a path.
pub fn serve(
    listener: TcpListener,
    published: impl Fn(&str) -> Vec<u8> + Send + Sync + 'static,
) -> Arc<Served> {
    let served = Arc::new(Served::default());
    let (given, published) = (served.clone(), Arc::new(published));
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let (given, published) = (given.clone(), published.clone());
            std::thread::spawn(move || answer(stream, &given, &*published));
        }
    });
    served
}

fn answer(mut stream: TcpStream, served: &Served, published: &dyn Fn(&str) -> Vec<u8>) {
    let lines = BufReader::new(stream.try_clone().unwrap()).lines();
    let asked: Vec<String> = lines
        .map_while(Result::ok)
        .take_while(|line| !line.is_empty())
        .collect();
    let mut request = asked.first().map_or("", String::as_str).split(' ');
    let (method, path) = (request.next(), request.next().unwrap_or_default());
    let mut refuse = |why: &str| {
        let _ = write!(
            stream,
            "HTTP/1.1 {why}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
    };
    if served.refuses.load(Ordering::SeqCst) {
        return refuse("503 Service Unavailable");
    }
    let from = asked.iter().find_map(|line| {
        line.strip_prefix("range: bytes=")?
            .strip_suffix('-')?
            .parse()
            .ok()
    });
    let status = match from {
        Some(_) => "206 Partial Content",
        None => "200 OK",
    };
    let from: usize = from.unwrap_or(0);
    if from > 0 && served.never_goes_on.load(Ordering::SeqCst) {
        return refuse("416 Range Not Satisfiable");
    }
    let file = match method {
        Some("GET") => published(path),
        _ => Vec::new(),
    };
    let body = &file[from.min(file.len())..];
    let length = body.len();
    let ends = length > 0 && served.ends.swap(false, Ordering::SeqCst);
    let size = match ends {
        true => String::new(),
        false => format!("Content-Length: {length}\r\n"),
    };
    let _ = write!(
        stream,
        "HTTP/1.1 {status}\r\n{size}Connection: close\r\n\r\n"
    );
    if length == 0 {
        return;
    }
    served.asked.lock().unwrap().push((path.to_string(), from));
    served.downloads.fetch_add(1, Ordering::SeqCst);
    let cut = ends || served.cuts.swap(false, Ordering::SeqCst);
    let half = match cut || served.holds.load(Ordering::SeqCst) {
        true => length / 2,
        false => length,
    };
    let give = |mut stream: &TcpStream, part: &[u8]| {
        if stream.write_all(part).is_ok() {
            served.bytes.fetch_add(part.len(), Ordering::SeqCst);
        }
    };
    give(&stream, &body[..half]);
    while served.holds.load(Ordering::SeqCst) {
        std::thread::sleep(Duration::from_millis(5));
    }
    if !cut {
        give(&stream, &body[half..]);
    }
}
