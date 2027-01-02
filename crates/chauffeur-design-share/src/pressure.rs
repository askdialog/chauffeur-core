//! Room for the team as the container nears its memory limit: who still comes in, and whose
//! connection closes first.

use std::collections::{HashSet, VecDeque};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::SeqCst};
use std::sync::{Arc, Mutex, Weak};
use std::task::Context;
use std::time::{Duration, Instant};

use axum::body::{Body, Bytes, HttpBody};
use axum::extract::{ConnectInfo, MatchedPath, Request, State};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use futures_util::task::AtomicWaker;

use crate::meter::{Meter, MeterHandle};
use crate::{Identity, MAX_JSON, Reject, Service};

/// How long the pressure lasts before connections close, short of `URGENT`.
const GRACE: Duration = Duration::from_secs(3);
/// Percents of the limit: from the first, only the team and its guests get more work done.
const BUSY: u64 = 65;
const URGENT: u64 = 80;
/// What someone unknown may send: a sign-in.
const UNKNOWN_BODY: usize = 16 * 1024;
/// How long a request of someone outside the team may take to arrive.
const ARRIVES: Duration = Duration::from_secs(10);
/// What a request weighs in memory beside its body, its connection included.
const WEIGHT: u64 = 32 * 1024;

/// A connection, by the request it serves: behind the proxy, one person's after another's.
#[derive(Default)]
pub(crate) struct Connection {
    /// The rank of that request among all; 0 before the first.
    turn: AtomicU64,
    /// It comes from the team or a guest of theirs, as verified: it never closes.
    protected: AtomicBool,
    closed: AtomicBool,
    reader: AtomicWaker,
    writer: AtomicWaker,
}

impl Connection {
    pub fn protect(&self, value: bool) {
        self.protected.store(value, SeqCst);
    }

    /// Whether it goes on; closing it wakes whoever waits to read or to write.
    pub fn reading(&self, cx: &Context<'_>) -> bool {
        self.reader.register(cx.waker());
        self.is_open()
    }

    pub fn writing(&self, cx: &Context<'_>) -> bool {
        self.writer.register(cx.waker());
        self.is_open()
    }

    fn is_open(&self) -> bool {
        !self.closed.load(SeqCst)
    }

    pub fn close(&self) {
        self.closed.store(true, SeqCst);
        self.reader.wake();
        self.writer.wake();
    }
}

#[derive(Default)]
pub(super) struct Pressure {
    /// The container's, in bytes; 0 while nothing measures it.
    limit: AtomicU64,
    busy: AtomicBool,
    since: Mutex<Option<Instant>>,
    turns: AtomicU64,
    connections: Mutex<Vec<Weak<Meter>>>,
    /// The requests of people outside the team still arriving, oldest first, and what each may
    /// come to weigh.
    arriving: Mutex<VecDeque<(Arc<Meter>, u64)>>,
}

impl Pressure {
    fn track(&self, meter: &Arc<Meter>) {
        let turn = self.turns.fetch_add(1, SeqCst) + 1;
        if meter.load.turn.swap(turn, SeqCst) == 0 {
            self.connections.lock().unwrap().push(Arc::downgrade(meter));
        }
    }

    /// Holds a request's place until it has arrived whole. A flood fills memory faster than it is
    /// measured: all of them hold an eighth of the limit together, and past it the oldest give way.
    fn arrive(&self, connection: &Arc<Meter>, body: u64) -> Arrival<'_> {
        let most = self.limit.load(SeqCst) / 8;
        let mut arriving = self.arriving.lock().unwrap();
        arriving.push_back((connection.clone(), WEIGHT + body));
        while arriving.len() > 1 && arriving.iter().map(|(_, weight)| weight).sum::<u64>() > most {
            let (oldest, _) = arriving.pop_front().expect("more than one");
            oldest.load.close();
        }
        Arrival(self, connection.clone())
    }

    pub(super) fn sample(&self, used: u64, limit: u64) {
        self.sample_at(used, limit, Instant::now());
    }

    fn sample_at(&self, used: u64, limit: u64, now: Instant) {
        self.limit.store(limit, SeqCst);
        let mut connections = self.connections.lock().unwrap();
        connections.retain(|c| c.strong_count() > 0);
        let mut since = self.since.lock().unwrap();
        if used < limit / 100 * BUSY {
            self.busy.store(false, SeqCst);
            *since = None;
            return;
        }
        if !self.busy.swap(true, SeqCst) {
            tracing::warn!("Reserving memory for the team");
        }
        let since = *since.get_or_insert(now);
        if used < limit / 100 * URGENT && now.duration_since(since) < GRACE {
            return;
        }
        let mut open: Vec<Arc<Meter>> = connections
            .iter()
            .filter_map(Weak::upgrade)
            .filter(|c| !c.load.protected.load(SeqCst) && c.load.is_open())
            .collect();
        let arriving = self.arriving.lock().unwrap();
        let first: HashSet<_> = arriving.iter().map(|(c, _)| Arc::as_ptr(c)).collect();
        open.sort_by_key(|c| (!first.contains(&Arc::as_ptr(c)), c.load.turn.load(SeqCst)));
        // A quarter of them, then memory is measured again.
        for connection in &open[..open.len().div_ceil(4)] {
            connection.load.close();
        }
    }
}

struct Arrival<'a>(&'a Pressure, Arc<Meter>);

impl Drop for Arrival<'_> {
    fn drop(&mut self) {
        let mut arriving = self.0.arriving.lock().unwrap();
        // Most arrive at once: the last ones first.
        if let Some(at) = arriving.iter().rposition(|(c, _)| Arc::ptr_eq(c, &self.1)) {
            arriving.remove(at);
        }
    }
}

/// What the container uses and the kernel could not take back, and its limit; none without one. It
/// takes back the files it keeps at hand and the names it remembers.
fn memory(root: &Path) -> Option<(u64, u64)> {
    let read = |name: &str| std::fs::read_to_string(root.join(name)).ok();
    let limit = read("memory.max")?.trim().parse().ok()?;
    let used: u64 = read("memory.current")?.trim().parse().ok()?;
    let spare: u64 = read("memory.stat")?
        .lines()
        .filter_map(|line| line.split_once(' '))
        .filter(|(what, _)| matches!(*what, "active_file" | "inactive_file" | "slab_reclaimable"))
        .filter_map(|(_, bytes)| bytes.parse::<u64>().ok())
        .sum();
    Some((used.saturating_sub(spare), limit))
}

pub(super) fn watch(service: &Arc<Service>) {
    let root = Path::new("/sys/fs/cgroup");
    let Some((_, limit)) = memory(root) else {
        return;
    };
    if service.pressure.limit.swap(limit, SeqCst) != 0 {
        return;
    }
    let weak = Arc::downgrade(service);
    std::thread::spawn(move || {
        let mut trimmed: Option<Instant> = None;
        loop {
            {
                let Some(service) = weak.upgrade() else { break };
                // What the allocator keeps of a peak is free: given back first, it never counts
                // against anyone.
                if memory(root).is_some_and(|(used, limit)| used > limit / 5)
                    && trimmed.is_none_or(|at| at.elapsed() >= Duration::from_secs(1))
                {
                    trim();
                    trimmed = Some(Instant::now());
                }
                if let Some((used, limit)) = memory(root) {
                    service.pressure.sample(used, limit);
                }
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    });
}

fn trim() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    // SAFETY: glibc takes this call from any thread, whatever the others allocate meanwhile.
    unsafe {
        libc::malloc_trim(0);
    }
}

/// Whether someone is of the team, or a guest named on a share of one of its members.
pub(super) fn priority(service: &Service, who: &Identity) -> bool {
    let Some(domain) = service.config.member_domain.as_deref() else {
        return false;
    };
    who.hd.as_deref() == Some(domain)
        || service
            .store
            .invited_by_member(&who.email, domain)
            .unwrap_or(false)
}

/// What someone not signed in needs to come in: open under pressure too, and the only routes that
/// read a body before knowing who sends it.
fn way_in(route: &str) -> bool {
    matches!(
        route,
        "/" | "/health"
            | "/s/{id}"
            | "/s/{id}/preview.png"
            | "/w/{id}"
            | "/assets/{*path}"
            | "/v1/config"
            | "/v1/me"
            | "/v1/session"
            | "/v1/session/link"
            | "/v1/stop-emails"
    ) || ["/about", "/sign-in-link", "/mobile-session"]
        .iter()
        .any(|end| route.ends_with(end))
}

/// Who sends a request, as it proves: a session, a daemon's token, or the lease in the address of a
/// screen and its files, which load without the page's cookie.
async fn identify(service: &Service, path: &str, headers: &HeaderMap) -> Result<Identity, Reject> {
    let mut path = path.split('/').skip(3);
    if let (Some(share), Some("render"), Some(token)) = (path.next(), path.next(), path.next())
        && let Some(reader) = service.renders.identity(share, token)
    {
        service.current(&reader)?;
        return Ok(reader);
    }
    service.viewer_identity(headers).await
}

/// Under pressure, lets in the team, its guests and whoever is on their way in. At any time, reads the
/// request of anyone else before it goes further: what a sign-in takes from someone unknown, and
/// nothing for the other routes.
pub(super) async fn admit(
    State(service): State<Arc<Service>>,
    route: Option<MatchedPath>,
    request: Request,
    next: Next,
) -> Response {
    let pressure = &service.pressure;
    let route = route.as_ref().map_or("", MatchedPath::as_str);
    let way_in = way_in(route);
    let bodied = !request.body().is_end_stream();
    let sender = match identify(&service, request.uri().path(), request.headers()).await {
        Ok(sender) => Some(sender),
        Err(refusal) if bodied && !way_in => return refusal.into_response(),
        Err(_) => None,
    };
    let protected = sender.as_ref().is_some_and(|who| priority(&service, who));
    let connection = request
        .extensions()
        .get::<ConnectInfo<MeterHandle>>()
        .map(|info| info.0.0.clone())
        .filter(|_| pressure.limit.load(SeqCst) != 0);
    if let Some(connection) = &connection {
        connection.load.protect(protected);
        pressure.track(connection);
    }
    // A daemon older than 1.0.3 says who it is in its first message alone.
    let unsaid = sender.is_none() && route.ends_with("/daemon");
    if pressure.busy.load(SeqCst) && !(protected || way_in || unsaid) {
        return Reject(
            StatusCode::SERVICE_UNAVAILABLE,
            "Try again in a moment".into(),
        )
        .into_response();
    }
    if !bodied || protected {
        return next.run(request).await;
    }
    let most = sender.map_or(UNKNOWN_BODY, |_| MAX_JSON);
    let size = request.body().size_hint().upper().unwrap_or(u64::MAX);
    let arrival = connection
        .as_ref()
        .map(|c| pressure.arrive(c, size.min(most as u64)));
    // A file goes to the disk as it arrives, within its sender's own allowance.
    if request.method() == Method::PUT {
        return next.run(request).await;
    }
    let (parts, body) = request.into_parts();
    let body = match whole(body, most, ARRIVES).await {
        Ok(body) => body,
        Err(refusal) => return refusal.into_response(),
    };
    drop(arrival);
    next.run(Request::from_parts(parts, Body::from(body))).await
}

async fn whole(body: Body, most: usize, within: Duration) -> Result<Bytes, Reject> {
    tokio::time::timeout(within, axum::body::to_bytes(body, most))
        .await
        .map_err(|_| {
            Reject(
                StatusCode::REQUEST_TIMEOUT,
                "This took too long to arrive; try again".into(),
            )
        })?
        .map_err(|_| {
            Reject(
                StatusCode::PAYLOAD_TOO_LARGE,
                format!("This is at most {} KB", most / 1024),
            )
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn connections(pressure: &Pressure, count: usize) -> Vec<Arc<Meter>> {
        let made: Vec<Arc<Meter>> = (0..count).map(|_| Arc::default()).collect();
        for meter in &made {
            pressure.track(meter);
        }
        made
    }

    /// Which connections closed.
    fn closed(connections: &[Arc<Meter>]) -> Vec<usize> {
        (0..connections.len())
            .filter(|&i| !connections[i].load.is_open())
            .collect()
    }

    #[test]
    fn what_the_kernel_takes_back_does_not_count_and_no_limit_is_no_measure() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let write = |name: &str, text: &str| std::fs::write(root.join(name), text).unwrap();
        write("memory.current", "90\n");
        write("memory.max", "max\n");
        write(
            "memory.stat",
            "anon 50\nsock 5\ninactive_file 20\nactive_file 10\nslab_reclaimable 5\n",
        );
        assert_eq!(memory(root), None);
        write("memory.max", "100\n");
        assert_eq!(memory(root), Some((55, 100)));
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
        let meter = &connections(&pressure, 1)[0];
        let (reader, writer) = (Arc::<Signal>::default(), Arc::<Signal>::default());
        let waiting = |signal: &Arc<Signal>| std::task::Waker::from(signal.clone());
        let load = &meter.load;
        assert!(load.reading(&Context::from_waker(&waiting(&reader))));
        assert!(load.writing(&Context::from_waker(&waiting(&writer))));
        pressure.sample(81, 100);
        assert!(reader.0.load(SeqCst) && writer.0.load(SeqCst));
    }

    #[test]
    fn lasting_pressure_closes_requests_still_arriving_first_then_the_oldest() {
        const MB: u64 = 1024 * 1024;
        let pressure = Pressure::default();
        let open = connections(&pressure, 8);
        open[0].load.protect(true);
        // The proxy gives an old connection to someone who just came.
        pressure.track(&open[1]);
        let start = Instant::now();
        let sample = |used, ms| {
            let now = start + Duration::from_millis(ms);
            pressure.sample_at(used * MB, 100 * MB, now);
            closed(&open)
        };
        assert!(sample(64, 0).is_empty() && !pressure.busy.load(SeqCst));
        let _arriving = [4, 5].map(|i| pressure.arrive(&open[i], 0));
        assert!(sample(65, 250).is_empty() && pressure.busy.load(SeqCst));
        assert!(sample(79, 3_249).is_empty());
        assert_eq!(sample(65, 3_250), [4, 5]);
        assert_eq!(sample(65, 3_500), [2, 3, 4, 5]);
        // Room again: the next pressure has its three seconds too.
        assert_eq!(sample(64, 3_750).len(), 4);
        assert!(!pressure.busy.load(SeqCst));
        assert_eq!(sample(79, 6_500).len(), 4);
        assert_eq!(sample(80, 6_750), [2, 3, 4, 5, 6]);
        assert_eq!(sample(95, 7_000), [2, 3, 4, 5, 6, 7]);
        assert_eq!(sample(95, 7_250), [1, 2, 3, 4, 5, 6, 7]);
        // The team's stays, whatever it takes.
        assert_eq!(sample(99, 20_000), [1, 2, 3, 4, 5, 6, 7]);
    }

    #[test]
    fn requests_still_arriving_share_an_eighth_of_the_limit_and_the_oldest_give_way() {
        let pressure = Pressure::default();
        pressure.sample(0, 8 * 4 * (WEIGHT + 1000));
        let open = connections(&pressure, 6);
        let mut arrivals: VecDeque<Arrival> = VecDeque::new();
        for connection in &open[..4] {
            arrivals.push_back(pressure.arrive(connection, 1000));
        }
        assert!(closed(&open).is_empty());
        // One arrived whole: its place is free.
        arrivals.remove(1);
        arrivals.push_back(pressure.arrive(&open[4], 1000));
        assert!(closed(&open).is_empty());
        arrivals.push_back(pressure.arrive(&open[5], 1000));
        assert_eq!(closed(&open), [0]);
        // One that takes all the room is alone there, and still arrives.
        arrivals.push_back(pressure.arrive(&open[1], u64::from(u32::MAX)));
        assert_eq!(closed(&open), [0, 2, 3, 4, 5]);
        arrivals.clear();
        assert!(pressure.arriving.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_request_that_stops_arriving_is_given_up() {
        let silent = Body::from_stream(futures_util::stream::pending::<std::io::Result<Bytes>>());
        let refused = tokio::time::timeout(
            Duration::from_secs(2),
            whole(silent, 1, Duration::from_millis(20)),
        );
        assert_eq!(
            refused.await.unwrap().unwrap_err().0,
            StatusCode::REQUEST_TIMEOUT
        );
    }
}
