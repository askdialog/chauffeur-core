//! What the user says to an agent, recorded from the system's default microphone for the daemon to
//! write down (docs/adr/dictation-where-one-writes.md). The microphone opens on their press, never by
//! itself, for one recording at a time; the sound stays in memory. It closes once they are done, once
//! they no longer see the window that shows it hears or its page is gone, and after five minutes in any
//! case.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine;
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{ErrorKind, FromSample, Sample, SampleFormat, SizedSample};
use tauri::ipc::Channel;
use tauri::{Manager, WebviewWindow};

use crate::sound;

/// A microphone left open by mistake closes by itself. Within what `dictation.transcribe` takes.
const LONGEST: Duration = Duration::from_secs(5 * 60);
/// Between two levels told to the page, each about the sound since the last one.
const BEAT: Duration = Duration::from_millis(80);
/// For the main thread to say whether the user sees the window.
const ANSWER: Duration = Duration::from_millis(500);
/// A main thread silent for this long is stuck, and the user can no longer end anything.
const SILENCE: Duration = Duration::from_secs(3);

/// Why the microphone did not open.
#[derive(serde::Serialize, Debug, PartialEq)]
#[serde(tag = "why", content = "detail", rename_all = "snake_case")]
pub enum Refusal {
    /// The system does not let Chauffeur hear it.
    Denied,
    NoMicrophone,
    /// Given up, or asked again, before it opened.
    GivenUp,
    Failed(String),
}

impl From<cpal::Error> for Refusal {
    fn from(error: cpal::Error) -> Self {
        match error.kind() {
            ErrorKind::PermissionDenied => Self::Denied,
            ErrorKind::DeviceNotAvailable | ErrorKind::HostUnavailable => Self::NoMicrophone,
            _ => Self::Failed(error.to_string()),
        }
    }
}

/// What the page is told while it records.
#[derive(serde::Serialize, Debug, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Heard {
    /// How loud it is, from 0 to 1.
    Level(f32),
    /// The microphone closed by itself. What was said waits for `stop_recording`.
    Over(Ending),
}

#[derive(serde::Serialize, Debug, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Ending {
    TooLong,
    MicrophoneGone,
    /// The user no longer sees the window, where the page shows that it hears, or nothing tells that
    /// they do.
    Hidden,
}

/// One channel, at the microphone's own rate.
struct Sound {
    samples: Vec<f32>,
    rate: u32,
    /// The microphone was unplugged, or is no longer what it was when it opened.
    cut: bool,
}

impl Sound {
    fn at(rate: u32) -> Self {
        Self {
            samples: Vec::new(),
            rate,
            cut: false,
        }
    }

    /// Nothing is kept past the longest: a driver that gives more than it should would fill the
    /// memory before the clock closes it.
    fn hears(&mut self, samples: impl IntoIterator<Item = f32>) {
        let room = self.most() - self.samples.len();
        self.samples.extend(samples.into_iter().take(room));
    }

    fn most(&self) -> usize {
        LONGEST.as_secs() as usize * self.rate as usize
    }
}

/// It hears from `start` on, and closes once dropped.
trait Microphone: Send {
    fn start(&self) -> Result<(), Refusal>;
}

impl Microphone for cpal::Stream {
    fn start(&self) -> Result<(), Refusal> {
        Ok(self.play()?)
    }
}

/// A microphone that does not hear yet, and where what it hears will be.
struct Ready {
    sound: Arc<Mutex<Sound>>,
    microphone: Box<dyn Microphone>,
}

struct Recording {
    sound: Arc<Mutex<Sound>>,
    /// None once it closed by itself.
    microphone: Option<Box<dyn Microphone>>,
    since: Instant,
    /// When the user was last known to see its window.
    seen: Instant,
    /// The samples the page was told the level of.
    told: usize,
}

/// The one recording, and the number of the press it came from: a microphone that took a while to
/// get ready does not start if the user gave up, or pressed again, meanwhile.
#[derive(Default)]
struct Current {
    press: u64,
    recording: Option<Recording>,
}

#[derive(Default)]
pub struct Recorder(Mutex<Current>);

impl Recorder {
    /// Ends whatever was recorded, which is lost, and returns the number of the press that follows.
    fn press(&self) -> u64 {
        let mut current = self.0.lock().unwrap();
        current.recording = None;
        current.press += 1;
        current.press
    }

    /// The microphone closes at once, and what was said is forgotten.
    pub fn cancel(&self) {
        self.press();
    }

    /// Whether the user still waits for the microphone they pressed.
    fn awaits(&self, press: u64) -> bool {
        self.0.lock().unwrap().press == press
    }

    /// The microphone hears from now on, if the user still waits for it. They cannot give it up
    /// between the two: `press` waits for the answer, then closes what just started.
    fn start(&self, press: u64, ready: Ready) -> Result<(), Refusal> {
        let mut current = self.0.lock().unwrap();
        if current.press != press {
            return Err(Refusal::GivenUp);
        }
        ready.microphone.start()?;
        let now = Instant::now();
        current.recording = Some(Recording {
            sound: ready.sound,
            microphone: Some(ready.microphone),
            since: now,
            seen: now,
            told: 0,
        });
        Ok(())
    }

    /// What to tell the page that recorded since `press`; none once it has nothing more to hear.
    /// `seen`: whether the user sees its window, as the main thread says; none when it does not answer.
    fn beat(&self, press: u64, now: Instant, seen: Option<bool>) -> Option<Heard> {
        let mut current = self.0.lock().unwrap();
        if current.press != press {
            return None;
        }
        let recording = current.recording.as_mut()?;
        recording.microphone.as_ref()?;
        let (level, cut, full) = {
            let sound = recording.sound.lock().unwrap();
            let level = sound::loudness(&sound.samples[recording.told..]);
            recording.told = sound.samples.len();
            (level, sound.cut, sound.samples.len() == sound.most())
        };
        if seen == Some(true) {
            recording.seen = now;
        }
        let ending = if cut {
            Ending::MicrophoneGone
        } else if seen == Some(false) || now.duration_since(recording.seen) >= SILENCE {
            Ending::Hidden
        } else if full || now.duration_since(recording.since) >= LONGEST {
            Ending::TooLong
        } else {
            return Some(Heard::Level(level));
        };
        recording.microphone = None;
        Some(Heard::Over(ending))
    }

    /// What was said from a point on, for the model and counted in its samples. The microphone goes on.
    fn since(&self, from: u32) -> Result<Vec<u8>, String> {
        let (samples, rate) = {
            let current = self.0.lock().unwrap();
            let recording = current
                .recording
                .as_ref()
                .ok_or("nothing is being recorded")?;
            let sound = recording.sound.lock().unwrap();
            let first = sound::heard_at(from, sound.rate).min(sound.samples.len());
            // Copied, and no more than that: the microphone waits meanwhile, and would lose what it hears.
            (sound.samples[first..].to_vec(), sound.rate)
        };
        Ok(sound::for_the_model(&samples, rate))
    }

    /// The microphone closes, and what was said is given, for the model.
    fn stop(&self) -> Result<Vec<u8>, String> {
        let recording = self.0.lock().unwrap().recording.take();
        let Recording {
            sound, microphone, ..
        } = recording.ok_or("nothing was being recorded")?;
        drop(microphone);
        let sound = sound.lock().unwrap();
        Ok(sound::for_the_model(&sound.samples, sound.rate))
    }
}

/// Opens the default microphone, once the system lets Chauffeur hear it: macOS asks the user the
/// first time. `heard` follows it until it closes.
#[tauri::command]
pub async fn start_recording(window: WebviewWindow, heard: Channel<Heard>) -> Result<(), Refusal> {
    from_main(&window).map_err(Refusal::Failed)?;
    let app = window.app_handle().clone();
    let press = app.state::<Recorder>().press();
    if !allowed().await {
        return Err(Refusal::Denied);
    }
    // They may have given up while macOS asked them.
    if !app.state::<Recorder>().awaits(press) {
        return Err(Refusal::GivenUp);
    }
    // Off the async threads: a Bluetooth headset takes a second to answer, to get ready as to start.
    let ready = aside(get_ready).await??;
    if seen(&window).await == Some(false) {
        return Err(Refusal::GivenUp);
    }
    let recorder = app.clone();
    aside(move || recorder.state::<Recorder>().start(press, ready)).await??;
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(BEAT).await;
            // The page closes it too, but a page out of sight may be put to sleep.
            let seen = seen(&window).await;
            let Some(beat) = (app.state::<Recorder>()).beat(press, Instant::now(), seen) else {
                return;
            };
            if heard.send(beat).is_err() {
                return app.state::<Recorder>().cancel();
            }
        }
    });
    Ok(())
}

/// Gives what was said from a point on, as `dictation.preview` takes it, and goes on recording.
#[tauri::command]
pub async fn read_recording(window: WebviewWindow, from: u32) -> Result<String, String> {
    sound_of(&window, move |recorder| recorder.since(from)).await
}

/// Closes the microphone and gives what it heard, as `dictation.transcribe` takes it.
#[tauri::command]
pub async fn stop_recording(window: WebviewWindow) -> Result<String, String> {
    sound_of(&window, Recorder::stop).await
}

/// A sound as the daemon takes it. Off the async threads, which minutes of it would hold.
async fn sound_of(
    window: &WebviewWindow,
    take: impl FnOnce(&Recorder) -> Result<Vec<u8>, String> + Send + 'static,
) -> Result<String, String> {
    from_main(window)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let sound = take(&app.state::<Recorder>())?;
        Ok(base64::engine::general_purpose::STANDARD.encode(sound))
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Closes the microphone and forgets what it heard. Off the main thread: a device may take a while.
#[tauri::command(async)]
pub fn cancel_recording(window: WebviewWindow) {
    if from_main(&window).is_ok() {
        window.state::<Recorder>().cancel();
    }
}

/// A document's or the About window's page has nothing to record.
fn from_main(window: &WebviewWindow) -> Result<(), String> {
    (window.label() == "main")
        .then_some(())
        .ok_or_else(|| "only the main Chauffeur window records".into())
}

async fn aside<T: Send + 'static>(run: impl FnOnce() -> T + Send + 'static) -> Result<T, Refusal> {
    tauri::async_runtime::spawn_blocking(run)
        .await
        .map_err(|error| Refusal::Failed(error.to_string()))
}

/// Closes the microphone of a page or a window that is gone. Off the main thread, which would
/// wait for one that is starting.
fn close(app: &tauri::AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || app.state::<Recorder>().cancel());
}

/// Nothing is left to stop it once its window is closed.
pub fn on_window_event(window: &tauri::Window, event: &tauri::WindowEvent) {
    if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed) {
        close(window.app_handle());
    }
}

/// Nor once its page is loaded again, as Tauri does on a Mac when its process dies.
pub fn on_page_load(webview: &tauri::Webview, page: &tauri::webview::PageLoadPayload<'_>) {
    if webview.label() == "main" && page.event() == tauri::webview::PageLoadEvent::Started {
        close(webview.app_handle());
    }
}

/// On Linux, a page whose process died leaves a blank window, where nothing says that it hears.
#[cfg(target_os = "linux")]
pub fn follow_page(app: &tauri::AppHandle) {
    use webkit2gtk::WebViewExt;

    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let app = app.clone();
    let result = window.with_webview(move |webview| {
        let page = webview.inner();
        page.connect_web_process_terminated(move |_, _| close(&app));
    });
    if let Err(error) = result {
        eprintln!("chauffeur: could not follow the page that dictates: {error}");
    }
}

/// Whether the user sees the window; none when the main thread, which alone can tell, does not answer.
async fn seen(window: &WebviewWindow) -> Option<bool> {
    (tokio::time::timeout(ANSWER, in_sight(window)).await).ok()
}

/// Whether any of the window can be seen: not hidden, in the Dock, on another desktop, entirely
/// behind other windows, nor behind the lock screen.
#[cfg(target_os = "macos")]
async fn in_sight(window: &WebviewWindow) -> bool {
    use objc2_app_kit::{NSWindow, NSWindowOcclusionState};

    let (answer, answered) = tokio::sync::oneshot::channel();
    let asked = window.with_webview(move |webview| {
        // SAFETY: the window this page is in, alive on the main thread, where this runs.
        let window = unsafe { webview.ns_window().cast::<NSWindow>().as_ref() };
        let state = window.map(NSWindow::occlusionState);
        let _ = answer.send(state.is_some_and(|it| it.contains(NSWindowOcclusionState::Visible)));
    });
    asked.is_ok() && answered.await.unwrap_or(false)
}

/// Whether the window is the one the user writes in. Linux tells neither that another covers it nor,
/// under Wayland, that it is minimized: what they left may be out of their sight.
#[cfg(not(target_os = "macos"))]
async fn in_sight(window: &WebviewWindow) -> bool {
    let window = window.clone();
    // Off the async threads: it waits for the main thread, however long that takes.
    let asked = tauri::async_runtime::spawn_blocking(move || window.is_focused());
    matches!(asked.await, Ok(Ok(true)))
}

fn get_ready() -> Result<Ready, Refusal> {
    let device = cpal::default_host()
        .default_input_device()
        .ok_or(Refusal::NoMicrophone)?;
    let config = device.default_input_config()?;
    let sound = Arc::new(Mutex::new(Sound::at(config.sample_rate())));
    let stream = match config.sample_format() {
        SampleFormat::F32 => listen::<f32>(&device, config.into(), &sound),
        SampleFormat::F64 => listen::<f64>(&device, config.into(), &sound),
        SampleFormat::I8 => listen::<i8>(&device, config.into(), &sound),
        SampleFormat::I16 => listen::<i16>(&device, config.into(), &sound),
        SampleFormat::I24 => listen::<cpal::I24>(&device, config.into(), &sound),
        SampleFormat::I32 => listen::<i32>(&device, config.into(), &sound),
        SampleFormat::I64 => listen::<i64>(&device, config.into(), &sound),
        SampleFormat::U8 => listen::<u8>(&device, config.into(), &sound),
        SampleFormat::U16 => listen::<u16>(&device, config.into(), &sound),
        SampleFormat::U24 => listen::<cpal::U24>(&device, config.into(), &sound),
        SampleFormat::U32 => listen::<u32>(&device, config.into(), &sound),
        SampleFormat::U64 => listen::<u64>(&device, config.into(), &sound),
        // One bit per sample, as a player of records gives it: no microphone does.
        other => {
            return Err(Refusal::Failed(format!(
                "its sound comes as {other}, which Chauffeur does not read"
            )));
        }
    }?;
    Ok(Ready {
        sound,
        microphone: Box::new(stream),
    })
}

fn listen<T>(
    device: &cpal::Device,
    config: cpal::StreamConfig,
    sound: &Arc<Mutex<Sound>>,
) -> Result<cpal::Stream, cpal::Error>
where
    T: SizedSample,
    f32: FromSample<T>,
{
    let (heard, broken) = (sound.clone(), sound.clone());
    device.build_input_stream(
        config,
        move |samples: &[T], _| {
            let samples = samples.iter().map(|&sample| f32::from_sample(sample));
            let one = sound::one_channel(samples, config.channels);
            heard.lock().unwrap().hears(one);
        },
        move |error| {
            // A hiccup, or a route that changed without stopping it, loses nothing.
            if !matches!(
                error.kind(),
                ErrorKind::Xrun | ErrorKind::DeviceChanged | ErrorKind::RealtimeDenied
            ) {
                broken.lock().unwrap().cut = true;
            }
        },
        None,
    )
}

/// Without it, macOS opens the microphone all the same, and gives silence.
#[cfg(target_os = "macos")]
async fn allowed() -> bool {
    use objc2_av_foundation::{AVCaptureDevice, AVMediaTypeAudio};

    let (answer, answered) = tokio::sync::oneshot::channel();
    {
        // SAFETY: a constant of AVFoundation's, there on every macOS that has the framework.
        let Some(audio) = (unsafe { AVMediaTypeAudio }) else {
            return false;
        };
        let answer = Mutex::new(Some(answer));
        let told = block2::RcBlock::new(move |allowed: objc2::runtime::Bool| {
            if let Some(answer) = answer.lock().unwrap().take() {
                let _ = answer.send(allowed.as_bool());
            }
        });
        // SAFETY: audio is one of the two kinds of media it takes. Answered at once, without asking
        // the user, when they were asked before.
        unsafe { AVCaptureDevice::requestAccessForMediaType_completionHandler(audio, &told) };
    }
    answered.await.unwrap_or(false)
}

/// Linux has no such question: what it refuses, it refuses when the microphone opens.
#[cfg(not(target_os = "macos"))]
async fn allowed() -> bool {
    true
}

/// System Settings, on who may hear the microphone: macOS asks once, then only the user can change it there.
#[cfg(target_os = "macos")]
#[tauri::command]
pub fn open_microphone_settings() -> Result<(), String> {
    std::process::Command::new("/usr/bin/open")
        .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone")
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc;

    /// A microphone without a device: it hears what the test says, and tells once it starts and
    /// once it is closed.
    #[derive(Clone)]
    struct Fake {
        sound: Arc<Mutex<Sound>>,
        started: Arc<AtomicBool>,
        closed: Arc<AtomicBool>,
    }

    struct Device {
        fake: Fake,
        /// What happens as it starts.
        starting: Box<dyn Fn() + Send>,
    }

    impl Microphone for Device {
        fn start(&self) -> Result<(), Refusal> {
            self.fake.started.store(true, Ordering::Relaxed);
            (self.starting)();
            Ok(())
        }
    }

    impl Drop for Device {
        fn drop(&mut self) {
            self.fake.closed.store(true, Ordering::Relaxed);
        }
    }

    impl Fake {
        fn ready() -> (Self, Ready) {
            Self::ready_with(|| ())
        }

        fn ready_with(starting: impl Fn() + Send + 'static) -> (Self, Ready) {
            let fake = Self {
                sound: Arc::new(Mutex::new(Sound::at(16_000))),
                started: Arc::default(),
                closed: Arc::default(),
            };
            let ready = Ready {
                sound: fake.sound.clone(),
                microphone: Box::new(Device {
                    fake: fake.clone(),
                    starting: Box::new(starting),
                }),
            };
            (fake, ready)
        }

        fn hears(&self, samples: &[f32]) {
            self.sound.lock().unwrap().hears(samples.iter().copied());
        }

        fn started(&self) -> bool {
            self.started.load(Ordering::Relaxed)
        }

        fn closed(&self) -> bool {
            self.closed.load(Ordering::Relaxed)
        }
    }

    fn recording() -> (Recorder, u64, Fake) {
        let recorder = Recorder::default();
        let (microphone, ready) = Fake::ready();
        let press = recorder.press();
        recorder.start(press, ready).unwrap();
        (recorder, press, microphone)
    }

    #[test]
    fn what_was_said_is_given_once_and_the_microphone_closes() {
        let (recorder, press, microphone) = recording();
        microphone.hears(&[0.0, 1.0, -1.0]);
        assert!(!microphone.closed());
        assert_eq!(recorder.stop(), Ok(vec![0, 0, 0xff, 0x7f, 0x01, 0x80]));
        assert!(microphone.closed());
        assert_eq!(recorder.beat(press, Instant::now(), Some(true)), None);
        assert!(recorder.stop().is_err());
    }

    #[test]
    fn what_was_said_since_a_point_is_given_while_the_microphone_goes_on() {
        let (recorder, press, microphone) = recording();
        assert_eq!(recorder.since(0), Ok(vec![]));
        microphone.hears(&[0.0, 1.0, -1.0]);
        assert_eq!(recorder.since(0), Ok(vec![0, 0, 0xff, 0x7f, 0x01, 0x80]));
        assert_eq!(recorder.since(2), Ok(vec![0x01, 0x80]));
        assert_eq!(recorder.since(9), Ok(vec![]));
        // It still hears, and what was said is given whole in the end.
        microphone.hears(&[1.0]);
        let level = recorder.beat(press, Instant::now(), Some(true));
        assert!(matches!(level, Some(Heard::Level(_))));
        assert_eq!(recorder.since(3), Ok(vec![0xff, 0x7f]));
        assert_eq!(recorder.stop().map(|sound| sound.len()), Ok(8));
        assert!(recorder.since(0).is_err());
    }

    #[test]
    fn a_point_is_counted_as_the_model_does_whatever_the_microphone() {
        let (recorder, _, microphone) = recording();
        *microphone.sound.lock().unwrap() = Sound::at(48_000);
        microphone.hears(&[0.5; 48]);
        assert_eq!(recorder.since(10).map(|sound| sound.len()), Ok(6 * 2));
    }

    #[test]
    fn given_up_it_closes_and_nothing_is_kept() {
        let (recorder, press, microphone) = recording();
        microphone.hears(&[0.5; 100]);
        recorder.cancel();
        assert!(microphone.closed());
        assert_eq!(recorder.beat(press, Instant::now(), Some(true)), None);
        assert!(recorder.stop().is_err());
    }

    #[test]
    fn one_given_up_while_it_got_ready_never_hears() {
        let recorder = Recorder::default();
        let (microphone, ready) = Fake::ready();
        let press = recorder.press();
        assert!(recorder.awaits(press));
        recorder.cancel();
        assert!(!recorder.awaits(press));
        assert_eq!(recorder.start(press, ready), Err(Refusal::GivenUp));
        assert!(!microphone.started());
        assert!(microphone.closed());
    }

    /// A headset takes a second to start: the user gives up in the middle of it.
    #[test]
    fn one_given_up_as_it_starts_closes_at_once() {
        let recorder = Arc::new(Recorder::default());
        let (starting, started) = mpsc::channel();
        let (go_on, waits) = mpsc::channel::<()>();
        let (microphone, ready) = Fake::ready_with(move || {
            starting.send(()).unwrap();
            waits.recv().unwrap();
        });
        let press = recorder.press();
        let starts = std::thread::spawn({
            let recorder = recorder.clone();
            move || recorder.start(press, ready)
        });
        started.recv().unwrap();
        // Giving up waits for it, and comes after.
        assert!(recorder.0.try_lock().is_err());
        let gives_up = std::thread::spawn({
            let recorder = recorder.clone();
            move || recorder.cancel()
        });
        go_on.send(()).unwrap();
        assert_eq!(starts.join().unwrap(), Ok(()));
        gives_up.join().unwrap();
        assert!(microphone.closed());
        assert!(recorder.stop().is_err());
    }

    #[test]
    fn out_of_sight_it_closes_by_itself_and_what_was_said_can_still_be_taken() {
        let (recorder, press, microphone) = recording();
        microphone.hears(&[0.0, 1.0]);
        let hidden = || recorder.beat(press, Instant::now(), Some(false));
        assert_eq!(hidden(), Some(Heard::Over(Ending::Hidden)));
        assert!(microphone.closed());
        assert_eq!(hidden(), None);
        assert_eq!(recorder.stop().map(|sound| sound.len()), Ok(4));
    }

    #[test]
    fn a_main_thread_that_no_longer_answers_closes_it_after_a_while() {
        let (recorder, press, microphone) = recording();
        microphone.hears(&[0.0, 1.0]);
        let start = Instant::now();
        let at = |second, seen| {
            let now = start + Duration::from_secs(second);
            recorder.beat(press, now, seen)
        };
        // Busy for a moment, it cuts nobody off, however often that happens.
        for busy in [2, 5, 8] {
            assert!(matches!(at(busy, None), Some(Heard::Level(_))));
            assert!(matches!(at(busy + 1, Some(true)), Some(Heard::Level(_))));
        }
        assert!(!microphone.closed());
        assert_eq!(at(12, None), Some(Heard::Over(Ending::Hidden)));
        assert!(microphone.closed());
        assert_eq!(recorder.stop().map(|sound| sound.len()), Ok(4));
    }

    #[test]
    fn a_device_that_gives_too_much_does_not_fill_the_memory() {
        let (recorder, press, microphone) = recording();
        let most = microphone.sound.lock().unwrap().most();
        assert_eq!(most, 5 * 60 * 16_000);
        microphone.hears(&vec![0.1; most - 1]);
        let now = || recorder.beat(press, Instant::now(), Some(true));
        assert!(matches!(now(), Some(Heard::Level(_))));
        microphone.hears(&[0.1; 1000]);
        assert_eq!(microphone.sound.lock().unwrap().samples.len(), most);
        assert_eq!(now(), Some(Heard::Over(Ending::TooLong)));
        assert!(microphone.closed());
    }

    #[test]
    fn a_second_recording_takes_the_place_of_the_first() {
        let (recorder, first, microphone) = recording();
        let second = recorder.press();
        assert!(microphone.closed());
        let (other, ready) = Fake::ready();
        recorder.start(second, ready).unwrap();
        assert_eq!(recorder.beat(first, Instant::now(), Some(true)), None);
        assert!(!other.closed());
    }

    #[test]
    fn the_page_is_told_how_loud_it_is_since_it_was_last_told() {
        let (recorder, press, microphone) = recording();
        let level = || match recorder.beat(press, Instant::now(), Some(true)) {
            Some(Heard::Level(level)) => level,
            other => panic!("{other:?}"),
        };
        assert_eq!(level(), 0.0);
        microphone.hears(&[0.5, -0.5, 0.5]);
        assert!(level() > 0.5);
        microphone.hears(&[0.0; 3]);
        assert_eq!(level(), 0.0);
    }

    #[test]
    fn left_open_it_closes_by_itself_and_what_was_said_can_still_be_taken() {
        let (recorder, press, microphone) = recording();
        microphone.hears(&[0.0, 1.0]);
        let later = Instant::now() + LONGEST;
        assert_eq!(
            recorder.beat(press, later, Some(true)),
            Some(Heard::Over(Ending::TooLong))
        );
        assert!(microphone.closed());
        assert_eq!(recorder.beat(press, later, Some(true)), None);
        assert_eq!(recorder.stop().map(|sound| sound.len()), Ok(4));
    }

    #[test]
    fn a_microphone_unplugged_ends_it_with_what_it_heard() {
        let (recorder, press, microphone) = recording();
        microphone.hears(&[0.0, 1.0]);
        microphone.sound.lock().unwrap().cut = true;
        assert_eq!(
            recorder.beat(press, Instant::now(), Some(true)),
            Some(Heard::Over(Ending::MicrophoneGone))
        );
        assert!(microphone.closed());
        assert_eq!(recorder.stop().map(|sound| sound.len()), Ok(4));
    }

    #[test]
    fn a_refusal_says_what_the_user_can_do_about_it() {
        let refusal = |kind: ErrorKind| Refusal::from(cpal::Error::from(kind));
        assert_eq!(refusal(ErrorKind::PermissionDenied), Refusal::Denied);
        assert_eq!(
            refusal(ErrorKind::DeviceNotAvailable),
            Refusal::NoMicrophone
        );
        assert_eq!(
            refusal(ErrorKind::DeviceBusy),
            Refusal::Failed(ErrorKind::DeviceBusy.to_string())
        );
    }

    /// As `app/src/lib/native.ts` reads them.
    #[test]
    fn the_page_reads_what_it_is_told() {
        use serde_json::{json, to_value};
        assert_eq!(
            to_value(Heard::Level(0.5)).unwrap(),
            json!({ "level": 0.5 })
        );
        assert_eq!(
            to_value(Heard::Over(Ending::TooLong)).unwrap(),
            json!({ "over": "too_long" })
        );
        assert_eq!(
            to_value(Heard::Over(Ending::MicrophoneGone)).unwrap(),
            json!({ "over": "microphone_gone" })
        );
        assert_eq!(
            to_value(Heard::Over(Ending::Hidden)).unwrap(),
            json!({ "over": "hidden" })
        );
        assert_eq!(
            to_value(Refusal::NoMicrophone).unwrap(),
            json!({ "why": "no_microphone" })
        );
        assert_eq!(
            to_value(Refusal::Failed("busy".into())).unwrap(),
            json!({ "why": "failed", "detail": "busy" })
        );
    }
}
