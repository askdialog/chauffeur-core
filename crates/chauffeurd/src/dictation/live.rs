//! One recognizer per active dictation. The turn covers starting, exchanging
//! batches and reaping, including the handoff to the downloaded executable.
use super::*;
use chauffeur_protocol::client::{
    DictationPreviewParams, DictationPreviewResult, DictationSettled,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::time::timeout;
use uuid::Uuid;

pub(super) const API: &str = if cfg!(target_os = "macos") {
    "libsherpa-onnx-c-api.dylib"
} else {
    "libsherpa-onnx-c-api.so"
};
pub(super) const RUNTIME: &str = if cfg!(target_os = "macos") {
    "libonnxruntime.dylib"
} else {
    "libonnxruntime.so"
};
tokio::task_local! {pub(crate) static CONNECTION:(Uuid,CancellationToken);}
pub(super) type Turn = Arc<tokio::sync::Mutex<Option<Live>>>;
pub(super) struct Live {
    child: tokio::process::Child,
    folder: PathBuf,
    owner: Uuid,
    idle: CancellationToken,
    ready: bool,
}

fn unavailable() -> Error {
    Error::NotFound("Dictation preview is unavailable. Finish dictating to get the text.".into())
}

pub(super) async fn stop(slot: &mut Option<Live>) {
    if let Some(worker) = slot {
        worker.idle.cancel();
        let _ = worker.child.kill().await;
    }
    *slot = None;
}

fn connection() -> (Uuid, CancellationToken) {
    CONNECTION.try_with(Clone::clone).unwrap_or_default()
}

impl Dictation {
    /// Tests use a stand-in installed outside the build folder.
    pub fn use_helper_dir(&self, dir: PathBuf) {
        *self.helper_dir.lock().unwrap() = Some(dir);
    }

    pub async fn preview(&self, params: DictationPreviewParams) -> Result<DictationPreviewResult> {
        if params.audio.len() > 30 * sound::RATE * 2 / 3 * 4 {
            return Err(Error::BadRequest(
                "Send at most 30 seconds for a dictation preview.".into(),
            ));
        }
        let ticket = CancellationToken::new();
        std::mem::replace(&mut *self.waiting.lock().unwrap(), ticket.clone()).cancel();
        let mut slot = tokio::select! {
            biased;
            ()=ticket.cancelled()=>return Err(Error::Unavailable("A newer preview is on the way.".into())),
            slot=self.turn.lock()=>slot,
        };
        let pieces = tokio::task::spawn_blocking(move || preview_audio(&params.audio))
            .await
            .context("preparing a dictation preview")??;
        let folder = self
            .installed()
            .and_then(|path| path.canonicalize().ok())
            .ok_or_else(unavailable)?;
        let (owner, closed) = connection();
        if slot
            .as_ref()
            .is_some_and(|w| !w.ready || w.folder != folder || w.owner != owner)
        {
            stop(&mut slot).await;
        }
        if slot.is_none() {
            let exe = std::env::current_exe().map_err(|_| unavailable())?;
            let custom = self.helper_dir.lock().unwrap().clone();
            let dir = custom
                .as_deref()
                .or_else(|| exe.parent())
                .and_then(|path| path.canonicalize().ok())
                .ok_or_else(unavailable)?;
            let helper = dir.join("chauffeur-dictation");
            if !is_executable(&helper) || !dir.join(API).is_file() || !dir.join(RUNTIME).is_file() {
                return Err(unavailable());
            }
            let tokens = std::fs::read_to_string(folder.join(TOKENS))?;
            let words = words::favoured(&tokens, &self.repo_names()?);
            let given = [unnamed(&self.d().paths.home, words.as_bytes())?];
            let mut command = program(&folder, &given, Some((&helper, &dir)));
            let child = spawn_when_free(|| command.spawn())
                .await
                .map_err(|_| unavailable())?;
            *slot = Some(Live {
                child,
                folder,
                owner,
                idle: CancellationToken::new(),
                ready: false,
            });
        }
        let worker = slot.as_mut().expect("started above");
        worker.idle.cancel();
        worker.idle = CancellationToken::new();
        let idle = worker.idle.clone();
        let idle_timeout = self.waits().idle;
        let shutdown = self.d().shutdown.clone();
        let turn = Arc::downgrade(&self.turn);
        tokio::spawn(async move {
            tokio::select! {
                ()=closed.cancelled()=>{},
                ()=shutdown.cancelled()=>{},
                ()=tokio::time::sleep(idle_timeout)=>{},
                ()=idle.cancelled()=>return,
            }
            if let Some(turn) = turn.upgrade() {
                let mut slot = turn.lock().await;
                if !idle.is_cancelled() {
                    stop(&mut slot).await
                }
            }
        });
        match timeout(Duration::from_secs(5), worker.preview(pieces)).await {
            Ok(Ok(reply)) => Ok(reply),
            _ => {
                stop(&mut slot).await;
                Err(unavailable())
            }
        }
    }
}

struct Pieces {
    cut: usize,
    prefix: Vec<Vec<u8>>,
    tail: Vec<Vec<u8>>,
}
fn preview_audio(audio: &str) -> Result<Pieces> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(audio)
        .map_err(|_| Error::BadRequest("Send base64 audio for a dictation preview.".into()))?;
    let (pairs, rest) = bytes.as_chunks::<2>();
    if !rest.is_empty() {
        return Err(Error::BadRequest(
            "Send 16-bit samples for a dictation preview.".into(),
        ));
    }
    let samples: Vec<_> = pairs.iter().copied().map(i16::from_le_bytes).collect();
    let cut = sound::preview_cut(&samples);
    let voice = |part: &[i16]| {
        sound::spoken(part)
            .into_iter()
            .flatten()
            .map(sound::wav)
            .collect()
    };
    Ok(Pieces {
        cut,
        prefix: voice(&samples[..cut]),
        tail: voice(&samples[cut..]),
    })
}

impl Live {
    async fn preview(&mut self, p: Pieces) -> std::io::Result<DictationPreviewResult> {
        if !self.ready {
            let mut greeting = [0; 6];
            self.child
                .stdout
                .as_mut()
                .expect("piped")
                .read_exact(&mut greeting)
                .await?;
            if &greeting != b"ready\n" {
                return Err(std::io::ErrorKind::InvalidData.into());
            }
        }
        // Interrupted exchanges must never be read as replies to the next call.
        self.ready = false;
        let read = |texts: Vec<String>| words::mended(&texts.join(" ")).into_owned();
        let prefix = read(self.batch(&p.prefix).await?);
        let text = read(self.batch(&p.tail).await?);
        self.ready = true;
        Ok(DictationPreviewResult {
            settled: (p.cut != 0).then_some(DictationSettled {
                samples: p.cut as u32,
                text: prefix,
            }),
            text,
        })
    }

    async fn batch(&mut self, wavs: &[Vec<u8>]) -> std::io::Result<Vec<String>> {
        if wavs.is_empty() {
            return Ok(vec![]);
        }
        let input = self.child.stdin.as_mut().expect("piped");
        let output = self.child.stdout.as_mut().expect("piped");
        input.write_u32_le(wavs.len() as u32).await?;
        for wav in wavs {
            let pcm = &wav[44..];
            input.write_u32_le((pcm.len() / 2) as u32).await?;
            input.write_all(pcm).await?;
        }
        if output.read_u32_le().await? as usize != wavs.len() {
            return Err(std::io::ErrorKind::InvalidData.into());
        }
        let mut texts = vec![];
        for _ in wavs {
            let size = output.read_u32_le().await?;
            if size > 65536 {
                return Err(std::io::ErrorKind::InvalidData.into());
            }
            let mut bytes = vec![0; size as usize];
            output.read_exact(&mut bytes).await?;
            let text = String::from_utf8(bytes).map_err(|_| std::io::ErrorKind::InvalidData)?;
            texts.push(text.trim().to_owned());
        }
        Ok(texts)
    }
}

pub(super) async fn finish(
    slot: &mut Option<Live>,
    folder: &Path,
    batches: &[Vec<Vec<u8>>],
    patience: Duration,
) -> Option<Vec<String>> {
    let worker = slot.as_mut()?;
    let answer = async {
        if !worker.ready || worker.folder != folder || worker.owner != connection().0 {
            return None;
        }
        worker.ready = false;
        let mut texts = vec![];
        for batch in batches {
            texts.extend(timeout(patience, worker.batch(batch)).await.ok()?.ok()?);
        }
        Some(texts)
    }
    .await;
    stop(slot).await;
    answer
}
