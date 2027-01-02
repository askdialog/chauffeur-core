//! Leave room for the team as the container approaches its memory limit.
use crate::{
    Service,
    meter::{Meter, MeterHandle},
};
use axum::{
    extract::{ConnectInfo, Request, State},
    http::StatusCode,
    middleware::Next,
    response::{IntoResponse, Response},
};
use futures_util::task::AtomicWaker;
use std::{
    collections::VecDeque,
    io,
    path::Path,
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicBool, Ordering::SeqCst},
    },
    task::Context,
    time::{Duration, Instant},
};

#[derive(Default)]
pub(crate) struct Connection {
    receiving: AtomicBool,
    tracked: AtomicBool,
    protected: AtomicBool,
    closed: AtomicBool,
    reader: AtomicWaker,
    writer: AtomicWaker,
}

impl Connection {
    pub fn protect(&self, value: bool) {
        self.protected.store(value, SeqCst);
    }
    pub fn reading(&self, cx: &Context<'_>) -> io::Result<()> {
        self.reader.register(cx.waker());
        self.check()
    }
    pub fn writing(&self, cx: &Context<'_>) -> io::Result<()> {
        self.writer.register(cx.waker());
        self.check()
    }
    fn check(&self) -> io::Result<()> {
        if self.closed.load(SeqCst) {
            Err(io::ErrorKind::ConnectionAborted.into())
        } else {
            Ok(())
        }
    }
}

#[derive(Default)]
pub(super) struct Pressure {
    watching: AtomicBool,
    busy: AtomicBool,
    since: Mutex<Option<Instant>>,
    sockets: Mutex<VecDeque<Weak<Meter>>>,
}

impl Pressure {
    #[cfg(test)]
    pub(super) fn watching_for_test(&self) {
        self.watching.store(true, SeqCst);
    }
    fn track(&self, meter: &Arc<Meter>) {
        if !meter.load.tracked.swap(true, SeqCst) {
            self.sockets
                .lock()
                .unwrap()
                .push_back(Arc::downgrade(meter));
        }
    }

    pub(super) fn sample(&self, used: u64, limit: u64) {
        self.sample_at(used, limit, Instant::now());
    }

    fn sample_at(&self, used: u64, limit: u64, now: Instant) {
        let mut sockets = self.sockets.lock().unwrap();
        sockets.retain(|s| s.strong_count() > 0);
        let mut since = self.since.lock().unwrap();
        let percent = 100 * u128::from(used);
        let limit = u128::from(limit);
        if limit == 0 || percent < 65 * limit {
            self.busy.store(false, SeqCst);
            *since = None;
            return;
        }
        if !self.busy.swap(true, SeqCst) {
            tracing::warn!("Reserving memory for the team");
        }
        let start = since.get_or_insert(now);
        let grace = Duration::from_secs(3);
        if percent >= 80 * limit {
            *start = now.checked_sub(grace).unwrap_or(now);
        } else if now.duration_since(*start) < grace {
            return;
        }
        let mut left = sockets
            .iter()
            .filter_map(Weak::upgrade)
            .filter(|s| !s.load.protected.load(SeqCst))
            .count()
            .div_ceil(4);
        for receiving in [true, false] {
            sockets.retain(|entry| {
                let Some(socket) = entry.upgrade() else {
                    return false;
                };
                let load = &socket.load;
                if left == 0
                    || load.protected.load(SeqCst)
                    || load.receiving.load(SeqCst) != receiving
                {
                    return true;
                }
                left -= 1;
                load.closed.store(true, SeqCst);
                load.reader.wake();
                load.writer.wake();
                false
            });
        }
    }
}

fn memory(root: &Path) -> Option<(u64, u64)> {
    let read = |name: &str| std::fs::read_to_string(root.join(name)).ok();
    let limit = read("memory.max")?.trim().parse().ok()?;
    let used: u64 = read("memory.current")?.trim().parse().ok()?;
    let cache = read("memory.stat")?
        .lines()
        .filter_map(|line| {
            let (key, value) = line.split_once(' ')?;
            matches!(key, "active_file" | "inactive_file")
                .then(|| value.parse::<u64>().ok())
                .flatten()
        })
        .sum::<u64>();
    Some((used.saturating_sub(cache), limit))
}

pub(super) fn watch(service: &Arc<Service>) {
    let root = Path::new("/sys/fs/cgroup");
    if memory(root).is_none() || service.pressure.watching.swap(true, SeqCst) {
        return;
    }
    let weak = Arc::downgrade(service);
    std::thread::spawn(move || {
        let mut last_trim = None;
        loop {
            {
                let Some(service) = weak.upgrade() else { break };
                if let Some((used, limit)) = memory(root) {
                    if used > limit / 5
                        && last_trim.is_none_or(|t: Instant| t.elapsed() >= Duration::from_secs(1))
                    {
                        trim();
                        last_trim = Some(Instant::now());
                    }
                    service.pressure.sample(used, limit);
                }
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    });
}

fn trim() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    {
        unsafe extern "C" {
            fn malloc_trim(pad: usize) -> std::ffi::c_int;
        }
        // SAFETY: glibc's thread-safe allocator accepts any size of padding.
        unsafe {
            malloc_trim(0);
        }
    }
}

pub(super) fn priority(service: &Service, reader: &crate::Identity) -> bool {
    service
        .config
        .member_domain
        .as_deref()
        .is_some_and(|domain| {
            reader.hd.as_deref() == Some(domain)
                || service
                    .store
                    .invited_by_member(reader, domain)
                    .unwrap_or(false)
        })
}

fn entry(path: &str) -> bool {
    matches!(
        path,
        "/" | "/health" | "/v1/config" | "/v1/me" | "/v1/session" | "/v1/session/link"
    ) || path.starts_with("/assets/")
        || path.starts_with("/s/")
        || path.starts_with("/w/")
        || path.ends_with("/about")
        || path.ends_with("/sign-in-link")
        || path.ends_with("/mobile-session")
}

pub(super) async fn admit(
    State(service): State<Arc<Service>>,
    mut request: Request,
    next: Next,
) -> Response {
    use axum::body::{Body, HttpBody};
    let meter = request
        .extensions()
        .get::<ConnectInfo<MeterHandle>>()
        .map(|m| m.0.clone());
    if !service.pressure.watching.load(SeqCst) && request.body().is_end_stream() {
        return next.run(request).await;
    }
    let identity = service.viewer_identity(request.headers()).await.ok();
    let protected = identity
        .as_ref()
        .is_some_and(|reader| priority(&service, reader));
    if service.pressure.busy.load(SeqCst)
        && !protected
        && !entry(
            request
                .extensions()
                .get::<axum::extract::MatchedPath>()
                .map_or("", |p| p.as_str()),
        )
    {
        return crate::Reject(
            StatusCode::SERVICE_UNAVAILABLE,
            "Try again in a moment".into(),
        )
        .into_response();
    }
    let receive = identity.is_none() && !request.body().is_end_stream();
    if let Some(m) = &meter {
        m.0.load.protect(protected);
        m.0.load.receiving.store(receive, SeqCst);
        if service.pressure.watching.load(SeqCst) {
            service.pressure.track(&m.0);
        }
    }
    if receive {
        let (parts, body) = request.into_parts();
        let result = tokio::time::timeout(
            Duration::from_secs(10),
            axum::body::to_bytes(body, 16 * 1024),
        )
        .await;
        if let Some(m) = meter {
            m.0.load.receiving.store(false, SeqCst);
        }
        match result {
            Err(_) => return StatusCode::REQUEST_TIMEOUT.into_response(),
            Ok(Err(_)) => return StatusCode::PAYLOAD_TOO_LARGE.into_response(),
            Ok(Ok(bytes)) => request = Request::from_parts(parts, Body::from(bytes)),
        }
    }
    next.run(request).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_a_finite_container_limit_counts() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::write(root.join("memory.current"), "90").unwrap();
        std::fs::write(root.join("memory.max"), "max").unwrap();
        assert_eq!(memory(root), None);
        std::fs::write(root.join("memory.max"), "100\n").unwrap();
        std::fs::write(root.join("memory.stat"), "inactive_file 20\nactive_file 10\n").unwrap();
        assert_eq!(memory(root), Some((60, 100)));
    }
    #[test]
    fn closing_wakes_both_halves_of_an_idle_connection() {
        #[derive(Default)]
        struct Signal(AtomicBool);
        impl std::task::Wake for Signal {
            fn wake(self: Arc<Self>) {
                self.0.store(true, SeqCst);
            }
        }
        let pressure = Pressure::default();
        let meter = Arc::<Meter>::default();
        pressure.track(&meter);
        let reader = Arc::<Signal>::default();
        let writer = Arc::<Signal>::default();
        meter
            .load
            .reading(&Context::from_waker(&reader.clone().into()))
            .unwrap();
        meter
            .load
            .writing(&Context::from_waker(&writer.clone().into()))
            .unwrap();
        pressure.sample(81, 100);
        assert!(reader.0.load(SeqCst));
        assert!(writer.0.load(SeqCst));
    }

    #[test]
    fn sustained_pressure_starts_with_the_oldest_unidentified_body(){
        let p=Pressure::default();
        let sockets:Vec<Arc<Meter>>=(0..4).map(|_|Arc::default()).collect();
        for socket in &sockets {p.track(socket);}
        for socket in &sockets[1..3] { socket.load.receiving.store(true,SeqCst); }
        let start=Instant::now();
        for ms in [0,2999] {
            p.sample_at(65,100,start+Duration::from_millis(ms));
            assert!(sockets.iter().all(|s|s.load.check().is_ok()));
        }
        p.sample_at(65,100,start+Duration::from_secs(3));
        assert!(sockets[1].load.check().is_err());
        assert!(sockets[0].load.check().is_ok());
        assert!(sockets[2].load.check().is_ok());
        p.sample_at(64,100,start+Duration::from_secs(4));
        p.sample_at(66,100,start+Duration::from_secs(5));
        assert!(sockets[2].load.check().is_ok());
    }

    #[test]
    fn shed_oldest_first_until_room_returns() {
        let p = Pressure::default();
        let sockets: Vec<Arc<Meter>> = (0..5).map(|_| Arc::default()).collect();
        sockets[0].load.protect(true);
        for s in &sockets {
            p.track(s);
        }
        p.sample(64, 100);
        assert!(!p.busy.load(SeqCst));
        p.sample(65, 100);
        assert!(p.busy.load(SeqCst));
        assert!(sockets[1].load.check().is_ok());
        p.sample(81, 100);
        assert!(sockets[1].load.check().is_err());
        assert!(sockets[2].load.check().is_ok());
        p.sample(70, 100);
        assert!(sockets[2].load.check().is_err());
        p.sample(64, 100);
        assert!(!p.busy.load(SeqCst));
        assert!(sockets[3].load.check().is_ok());
        assert!(sockets[0].load.check().is_ok());
    }
}
