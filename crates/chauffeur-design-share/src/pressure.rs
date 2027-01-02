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
    time::Duration,
};

#[derive(Default)]
pub(crate) struct Connection {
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
    draining: AtomicBool,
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
        let mut sockets = self.sockets.lock().unwrap();
        sockets.retain(|s| s.strong_count() > 0);
        let percent = 100 * u128::from(used);
        let limit = u128::from(limit);
        if limit == 0 || percent < 65 * limit {
            self.busy.store(false, SeqCst);
            self.draining.store(false, SeqCst);
            return;
        }
        if percent > 65 * limit && !self.busy.swap(true, SeqCst) {
            tracing::warn!("Reserving memory for the team");
        }
        if percent > 80 * limit {
            self.draining.store(true, SeqCst);
        }
        if self.draining.load(SeqCst) {
            // Release the oldest quarter, then measure again before closing more.
            let mut left = sockets
                .iter()
                .filter_map(Weak::upgrade)
                .filter(|s| !s.load.protected.load(SeqCst))
                .count()
                .div_ceil(4);
            sockets.retain(|entry| {
                let Some(socket) = entry.upgrade() else {
                    return false;
                };
                if left == 0 || socket.load.protected.load(SeqCst) {
                    return true;
                }
                left -= 1;
                socket.load.closed.store(true, SeqCst);
                socket.load.reader.wake();
                socket.load.writer.wake();
                false
            });
        }
    }
}

fn memory(root: &Path) -> Option<(u64, u64)> {
    let read = |name: &str| std::fs::read_to_string(root.join(name)).ok();
    let limit = read("memory.max")?.trim().parse().ok()?;
    let used: u64 = read("memory.current")?.trim().parse().ok()?;
    // Clean, inactive file pages can be reclaimed as the process needs room.
    let cache = read("memory.stat")
        .and_then(|s| {
            s.lines()
                .find_map(|line| line.strip_prefix("inactive_file ")?.parse::<u64>().ok())
        })
        .unwrap_or(0);
    Some((used.saturating_sub(cache), limit))
}

pub(super) fn watch(service: &Arc<Service>) {
    let root = Path::new("/sys/fs/cgroup");
    if memory(root).is_none() || service.pressure.watching.swap(true, SeqCst) {
        return;
    }
    let weak = Arc::downgrade(service);
    std::thread::spawn(move || {
        loop {
            {
                let Some(service) = weak.upgrade() else { break };
                if let Some((used, limit)) = memory(root) {
                    service.pressure.sample(used, limit);
                }
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    });
}

tokio::task_local! { static CURRENT: Option<MeterHandle>; }
pub(super) fn prioritize() {
    let _ = CURRENT.try_with(|current| {
        if let Some(m) = current {
            m.0.load.protect(true)
        }
    });
}

fn team_share(service: &Service, path: &str) -> bool {
    let mut parts = path.trim_start_matches('/').split('/');
    let kind = match parts.next() {
        Some("v1") => parts.next(),
        other => other,
    };
    let Some(id) = parts.next() else { return false };
    match kind {
        Some("shares" | "s") => service
            .store
            .share(id)
            .ok()
            .flatten()
            .is_some_and(|s| service.member(&s.owner.email)),
        Some("workspace-shares" | "w") => service
            .store
            .workspace_share(id)
            .ok()
            .flatten()
            .is_some_and(|s| service.member(&s.owner.email)),
        _ => false,
    }
}

async fn priority(
    service: &Service,
    path: &str,
    headers: &axum::http::HeaderMap,
    busy: bool,
) -> bool {
    if path == "/health" {
        return true;
    }
    let Some(domain) = service.config.member_domain.as_deref() else {
        return false;
    };
    if team_share(service, path) {
        return true;
    }
    if let Ok(reader) = service.reviewer_identity(headers) {
        let page_resource = path.starts_with("/assets/") || matches!(path, "/v1/config" | "/v1/me");
        if reader.hd.as_deref() == Some(domain)
            || (page_resource
                && service
                    .store
                    .invited_by_member(&reader, domain)
                    .unwrap_or(false))
        {
            return true;
        }
    }
    // Normally the route verifies the token and marks the connection itself.
    busy && service
        .bearer(headers)
        .await
        .is_ok_and(|id| id.hd.as_deref() == Some(domain))
}

pub(super) async fn admit(
    State(service): State<Arc<Service>>,
    request: Request,
    next: Next,
) -> Response {
    if !service.pressure.watching.load(SeqCst) {
        return next.run(request).await;
    }
    let meter = request
        .extensions()
        .get::<ConnectInfo<MeterHandle>>()
        .map(|m| m.0.clone());
    let busy = service.pressure.busy.load(SeqCst);
    let protected = priority(&service, request.uri().path(), request.headers(), busy).await;
    if busy && !protected {
        return crate::Reject(
            StatusCode::SERVICE_UNAVAILABLE,
            "Try again in a moment".into(),
        )
        .into_response();
    }
    if let Some(m) = &meter {
        m.0.load.protect(protected);
        service.pressure.track(&m.0);
    }
    CURRENT.scope(meter, next.run(request)).await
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
        std::fs::write(root.join("memory.stat"), "inactive_file 30\n").unwrap();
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
    fn shed_oldest_first_until_room_returns() {
        let p = Pressure::default();
        let sockets: Vec<Arc<Meter>> = (0..5).map(|_| Arc::default()).collect();
        sockets[0].load.protect(true);
        for s in &sockets {
            p.track(s);
        }
        p.sample(65, 100);
        assert!(!p.busy.load(SeqCst));
        p.sample(80, 100);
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
