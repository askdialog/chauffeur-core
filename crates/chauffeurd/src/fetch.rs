//! Files downloaded from where they are published, each of a size and a checksum this version of
//! Chauffeur knows: taken up where the last try stopped, and refused when they are not the ones.
//! Who asks says how far it is, and what to do about a failure.

use std::path::Path;
use std::time::Duration;

use anyhow::Context;
use reqwest::{Client, Response, StatusCode};

/// A download that gives nothing new for this long has lost its connection.
pub const STALLED: Duration = Duration::from_secs(30);
/// What a download leaves free on a disk.
pub const MARGIN: u64 = 500_000_000;
const ONLINE_TIMEOUT: Duration = Duration::from_secs(5);

/// What to say of a download the connection stopped, which whoever started it takes up by itself.
pub const OFFLINE: &str = "No internet connection. It goes on by itself once you are back online.";
pub const WAS_CUT: &str = "The connection was cut. It goes on by itself in a moment.";

/// A file, as it is published.
#[derive(Clone, Debug)]
pub struct Published {
    pub url: String,
    pub size: u64,
    pub sha256: String,
}

impl Published {
    /// The name it is published under.
    pub fn name(&self) -> &str {
        self.url.rsplit('/').next().unwrap_or_default()
    }
}

/// A download whose connection was lost: silent for too long, or closed before the end.
#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct Cut(pub String);

/// What came is not what was published.
#[derive(Debug, thiserror::Error)]
#[error("the download of {0} does not match its published checksum: try again")]
pub struct Altered(String);

/// Downloads `published` to `file`, going on from what an earlier try left there; `Cut` once nothing
/// came for `patience`. `progress` is told how many bytes are there.
pub async fn download(
    http: &Client,
    published: &Published,
    file: &Path,
    patience: Duration,
    mut progress: impl FnMut(u64),
) -> anyhow::Result<()> {
    use tokio::io::AsyncWriteExt;
    let Published { url, size, .. } = published;
    let mut completed = std::fs::metadata(file).map_or(0, |kept| kept.len());
    if completed >= *size {
        return Ok(());
    }
    let mut response = ask(http, url, completed, patience).await?;
    if completed > 0 && response.status() == StatusCode::RANGE_NOT_SATISFIABLE {
        // It has nothing after what is there, and would refuse as much the next time: from the start.
        completed = 0;
        response = ask(http, url, completed, patience).await?;
    }
    let mut response = response.error_for_status()?;
    if response.status() != StatusCode::PARTIAL_CONTENT {
        // The server gives it whole.
        completed = 0;
    }
    let mut kept = if completed > 0 {
        let mut kept = tokio::fs::OpenOptions::new();
        kept.append(true).open(file).await?
    } else {
        tokio::fs::File::create(file).await?
    };
    progress(completed);
    // No more than the file: what would come past its end would fill the disk.
    while completed < *size {
        let chunk = tokio::time::timeout(patience, response.chunk()).await;
        let Some(chunk) = chunk.map_err(|_| lost(url))?? else {
            break;
        };
        kept.write_all(&chunk).await?;
        completed += chunk.len() as u64;
        progress(completed);
    }
    // What is checked next is on the disk: a power cut does not leave it half there.
    kept.flush().await?;
    kept.sync_all().await?;
    anyhow::ensure!(completed >= *size, Cut(format!("{url} stopped too soon")));
    Ok(())
}

/// Asks for a file, from its byte `from` on.
async fn ask(http: &Client, url: &str, from: u64, patience: Duration) -> anyhow::Result<Response> {
    let mut asked = http.get(url);
    if from > 0 {
        asked = asked.header("range", format!("bytes={from}-"));
    }
    tokio::time::timeout(patience, asked.send())
        .await
        .map_err(|_| lost(url))?
        .with_context(|| format!("downloading {url}"))
}

fn lost(url: &str) -> Cut {
    Cut(format!("nothing more came from {url}"))
}

/// Refuses a `file` that is not the one published, and deletes it: the next try starts it over.
pub async fn check(published: &Published, file: &Path) -> anyhow::Result<()> {
    let checksum = {
        let file = file.to_path_buf();
        tokio::task::spawn_blocking(move || crate::update::sha256_of(&file)).await??
    };
    if checksum != published.sha256 {
        let _ = std::fs::remove_file(file);
        return Err(Altered(published.name().into()).into());
    }
    Ok(())
}

/// Whether the internet is there: whatever `site` answers will do.
pub async fn online(http: &Client, site: &str) -> bool {
    let asked = http.head(site).timeout(ONLINE_TIMEOUT);
    asked.send().await.is_ok()
}

/// Whether a download ended on its connection, silent or closed (the machine slept, say), rather
/// than on an answer.
pub fn cut(error: &anyhow::Error) -> bool {
    error.chain().any(|cause| {
        let transport = |error: &reqwest::Error| error.status().is_none();
        cause.is::<Cut>() || cause.downcast_ref().is_some_and(transport)
    })
}

/// What to say when less than `needed` bytes and the margin are `free` in `place`, said after
/// "Not enough space".
pub fn no_room(needed: u64, free: u64, place: &str) -> Option<String> {
    use crate::ollama::size_label;
    let needed = needed + MARGIN;
    (free < needed).then(|| {
        format!(
            "Not enough space{place}: it needs {}, and {} is free. Make some room, then try again.",
            size_label(needed),
            size_label(free)
        )
    })
}
