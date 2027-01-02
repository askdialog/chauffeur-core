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
    /// Who it comes from, when they are of the team or a guest of theirs, as verified: it does not
    /// close as long as they are.
    team: Mutex<Option<Identity>>,
    closed: AtomicBool,
    reader: AtomicWaker,
    writer: AtomicWaker,
}

impl Connection {
    pub fn protect(&self, team: Option<Identity>) {
        *self.team.lock().unwrap() = team;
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
    /// Oldest first.
    arriving: Mutex<VecDeque<Arriving>>,
}

/// A request of someone outside the team that has not arrived whole.
struct Arriving {
    connection: Arc<Meter>,
    /// What it may come to weigh.
    weight: u64,
    /// Its sender has not said who they are.
    unknown: bool,
}

impl Pressure {
    fn track(&self, meter: &Arc<Meter>) {
        let turn = self.turns.fetch_add(1, SeqCst) + 1;
        if meter.load.turn.swap(turn, SeqCst) == 0 {
            self.connections.lock().unwrap().push(Arc::downgrade(meter));
        }
    }

    /// Holds a request's place until it has arrived whole. A flood fills memory faster than it is
    /// measured: all of them hold an eighth of the limit together. Past it one gives way to the
    /// newest: the oldest of someone unknown, else the oldest.
    fn arrive(&self, connection: &Arc<Meter>, body: u64, unknown: bool) -> Arrival<'_> {
        let most = self.limit.load(SeqCst) / 8;
        let mut arriving = self.arriving.lock().unwrap();
        arriving.push_back(Arriving {
            connection: connection.clone(),
            weight: WEIGHT + body,
            unknown,
        });
        while arriving.len() > 1 && arriving.iter().map(|a| a.weight).sum::<u64>() > most {
            let mut before = arriving.iter().take(arriving.len() - 1);
            let at = before.position(|a| a.unknown).unwrap_or(0);
            if let Some(a) = arriving.remove(at) {
                a.connection.load.close();
            }
        }
        Arrival(self, connection.clone())
    }

    /// Acts on a measure. `team` says whether someone still is of the team, or a guest of theirs.
    fn sample_at(&self, used: u64, limit: u64, now: Instant, team: impl Fn(&Identity) -> bool) {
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
            .filter(|c| c.load.is_open())
            .collect();
        drop(connections);
        open.retain(|c| !c.load.team.lock().unwrap().as_ref().is_some_and(&team));
        let arriving = self.arriving.lock().unwrap();
        let unknown = arriving.iter().filter(|a| a.unknown);
        let first: HashSet<_> = unknown.map(|a| Arc::as_ptr(&a.connection)).collect();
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
        let mut arrived = arriving.iter();
        if let Some(at) = arrived.rposition(|a| Arc::ptr_eq(&a.connection, &self.1)) {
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
                    sample(&service, used, limit);
                }
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    });
}

/// Acts on a measure of the container's memory. Whoever was taken off a share of the team's since, or
/// signed out, closes like anyone else.
pub(super) fn sample(service: &Service, used: u64, limit: u64) {
    service
        .pressure
        .sample_at(used, limit, Instant::now(), |who| {
            service.current(who).is_ok() && priority(service, who)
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

/// Who sends a request, as it proves, and whether it comes from the team or a guest of theirs. The
/// proof is a session, a daemon's token, or the lease in the address of a screen and its files, which
/// load without the page's cookie. A screen's code reads that address and may send it anywhere: only
/// on a member's share does the lease speak for its reader.
async fn identify(
    service: &Service,
    path: &str,
    headers: &HeaderMap,
) -> Result<(Identity, bool), Reject> {
    let mut path = path.split('/').skip(3);
    if let (Some(share), Some("render"), Some(token)) = (path.next(), path.next(), path.next())
        && let Some(reader) = service.renders.identity(share, token)
    {
        service.current(&reader)?;
        let owner = service.share(share)?.owner.email;
        let team = service.member(&owner) && priority(service, &reader);
        return Ok((reader, team));
    }
    let sender = service.viewer_identity(headers).await?;
    let team = priority(service, &sender);
    Ok((sender, team))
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
    let unknown = sender.is_none();
    let team = sender.and_then(|(who, team)| team.then_some(who));
    let protected = team.is_some();
    let connection = request
        .extensions()
        .get::<ConnectInfo<MeterHandle>>()
        .map(|info| info.0.0.clone())
        .filter(|_| pressure.limit.load(SeqCst) != 0);
    if let Some(connection) = &connection {
        connection.load.protect(team);
        pressure.track(connection);
    }
    // A daemon older than 1.0.3 says who it is in its first message alone.
    let unsaid = unknown && route.ends_with("/daemon");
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
    let most = if unknown { UNKNOWN_BODY } else { MAX_JSON };
    let size = request.body().size_hint().upper().unwrap_or(u64::MAX);
    let arrival = connection
        .as_ref()
        .map(|c| pressure.arrive(c, size.min(most as u64), unknown));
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
        pressure.sample_at(81, 100, Instant::now(), |_| true);
        assert!(reader.0.load(SeqCst) && writer.0.load(SeqCst));
    }

    #[test]
    fn lasting_pressure_closes_requests_of_someone_unknown_first_then_the_oldest() {
        const MB: u64 = 1024 * 1024;
        let pressure = Pressure::default();
        let open = connections(&pressure, 8);
        open[0]
            .load
            .protect(Some(Identity::new("carol@example.com", None)));
        // The proxy gives an old connection to someone who just came.
        pressure.track(&open[1]);
        let start = Instant::now();
        let sample = |used, ms| {
            let now = start + Duration::from_millis(ms);
            pressure.sample_at(used * MB, 100 * MB, now, |_| true);
            closed(&open)
        };
        assert!(sample(64, 0).is_empty() && !pressure.busy.load(SeqCst));
        let _arriving = [(4, true), (5, true), (6, false)]
            .map(|(i, unknown)| pressure.arrive(&open[i], 0, unknown));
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
    fn someone_no_longer_of_the_team_or_its_guests_closes_like_anyone_else() {
        let pressure = Pressure::default();
        let open = connections(&pressure, 2);
        for (connection, email) in open.iter().zip(["carol@example.com", "bob@client.org"]) {
            connection.load.protect(Some(Identity::new(email, None)));
        }
        let sample = |left: &str| {
            pressure.sample_at(90, 100, Instant::now(), |who| who.email != left);
            closed(&open)
        };
        assert!(sample("").is_empty());
        assert_eq!(sample("bob@client.org"), [1]);
    }

    #[test]
    fn requests_still_arriving_share_an_eighth_of_the_limit_and_someone_unknown_gives_way_first() {
        let pressure = Pressure::default();
        pressure.sample_at(0, 8 * 4 * (WEIGHT + 1000), Instant::now(), |_| true);
        let open = connections(&pressure, 9);
        let mut arrivals: VecDeque<Arrival> = VecDeque::new();
        let arrive = |i: usize, unknown| pressure.arrive(&open[i], 1000, unknown);
        for (i, unknown) in [(0, false), (1, true), (2, true), (3, false)] {
            arrivals.push_back(arrive(i, unknown));
        }
        assert!(closed(&open).is_empty());
        // One arrived whole: its place is free.
        arrivals.remove(3);
        arrivals.push_back(arrive(4, false));
        assert!(closed(&open).is_empty());
        arrivals.push_back(arrive(5, false));
        assert_eq!(closed(&open), [1]);
        arrivals.push_back(arrive(6, true));
        assert_eq!(closed(&open), [1, 2]);
        arrivals.push_back(arrive(7, false));
        assert_eq!(closed(&open), [1, 2, 6]);
        // No one unknown before it: whoever signs in now still gets in.
        arrivals.push_back(arrive(8, true));
        assert_eq!(closed(&open), [0, 1, 2, 6]);
        // One that takes all the room is alone there, and still arrives.
        arrivals.push_back(pressure.arrive(&open[3], u64::from(u32::MAX), false));
        assert_eq!(closed(&open), [0, 1, 2, 4, 5, 6, 7, 8]);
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
