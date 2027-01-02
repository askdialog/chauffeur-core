//! What a connection may have received of a message it has not finished. An idle connection holds
//! nothing: past the first 64 KB of a message, reading waits for a place, and gives it back once
//! the message is dealt with.

use std::io;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, ready};
use std::time::{Duration, Instant};

use axum::extract::connect_info::Connected;
use axum::serve::{IncomingStream, Listener};
use futures_util::future::BoxFuture;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::Sleep;
use tokio_tungstenite::tungstenite::protocol::frame::{
    FrameHeader,
    coding::{Data, OpCode},
};

use crate::{Identity, Room, Service};

/// What a message may weigh before it needs a place.
const FREE: usize = 64 * 1024;
/// How long a message waits for its place, and how long it may then take to arrive.
const WAIT: Duration = Duration::from_secs(120);
const ARRIVE: Duration = Duration::from_secs(120);

type Place = Option<Room>;
type Ask = Arc<dyn Fn() -> BoxFuture<'static, Option<Place>> + Send + Sync>;

#[derive(Default)]
pub struct Meter {
    pub(crate) load: crate::pressure::Connection,
    since: AtomicUsize,
    chunks: std::sync::atomic::AtomicBool,
    ask: Mutex<Option<Ask>>,
    held: Mutex<Option<Place>>,
}

#[derive(Clone)]
pub struct MeterHandle(pub Arc<Meter>);

/// Gives the place back when the message has been dealt with.
pub(crate) struct Taken(Arc<Meter>);

impl Drop for Taken {
    fn drop(&mut self) {
        self.0.since.store(0, Ordering::Relaxed);
        *self.0.held.lock().unwrap() = None;
    }
}

impl MeterHandle {
    /// Before it says who it is, a connection sends a hello and nothing larger.
    pub(crate) fn hello_only(&self) {
        self.0.since.store(0, Ordering::Relaxed);
        *self.0.ask.lock().unwrap() = Some(Arc::new(|| Box::pin(async { None })));
    }

    pub(crate) fn free(&self) {
        self.0.load.protect(true);
        self.0.chunks.store(true, Ordering::Relaxed);
        *self.0.ask.lock().unwrap() = None;
    }

    pub(crate) fn bound(&self, service: &Arc<Service>, identity: &Identity, mb: u32) {
        self.0.chunks.store(true, Ordering::Relaxed);
        let (service, identity) = (service.clone(), identity.clone());
        self.0.since.store(0, Ordering::Relaxed);
        *self.0.ask.lock().unwrap() = Some(Arc::new(move || {
            let (service, identity) = (service.clone(), identity.clone());
            Box::pin(async move {
                let until = Instant::now() + WAIT;
                loop {
                    match service.account_room(&identity, mb).await {
                        Ok(room) => return Some(room),
                        Err(_) if Instant::now() < until => {}
                        Err(_) => return None,
                    }
                }
            })
        }));
    }

    pub(crate) fn received(&self) -> Taken {
        Taken(self.0.clone())
    }
}

// Keep the socket codec’s reusable input buffer small. It assembles continuations
// into an owned message whose storage goes away with that message.
#[derive(Default)]
struct Chunks {
    header: Vec<u8>,
    pending: usize,
    payload: usize,
    continuation: Option<(FrameHeader, u64)>,
}

impl Chunks {
    fn next(&mut self, mut header: FrameHeader, length: u64) -> io::Result<()> {
        // A multiple of four preserves the position in the frame mask.
        let chunk = length.min(FREE as u64);
        if length > chunk {
            if !matches!(
                header.opcode,
                OpCode::Data(Data::Text | Data::Binary | Data::Continue)
            ) {
                return Err(io::ErrorKind::InvalidData.into());
            }
            self.continuation = Some((
                FrameHeader {
                    opcode: OpCode::Data(Data::Continue),
                    ..header.clone()
                },
                length - chunk,
            ));
            header.is_final = false;
        }
        self.header.clear();
        header
            .format(chunk, &mut self.header)
            .map_err(io::Error::other)?;
        self.pending = self.header.len();
        self.payload = chunk as usize;
        Ok(())
    }

    fn read(
        &mut self,
        mut io: Pin<&mut TcpStream>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if self.pending == 0 && self.payload == 0 {
            if let Some((header, length)) = self.continuation.take() {
                self.next(header, length)?;
            } else {
                loop {
                    let mut byte = [0];
                    let mut part = ReadBuf::new(&mut byte);
                    ready!(io.as_mut().poll_read(cx, &mut part))?;
                    if part.filled().is_empty() {
                        return Poll::Ready(Ok(()));
                    }
                    self.header.push(byte[0]);
                    if let Some((header, length)) =
                        FrameHeader::parse(&mut io::Cursor::new(&self.header))
                            .map_err(io::Error::other)?
                    {
                        self.next(header, length)?;
                        break;
                    }
                }
            }
        }
        if self.pending > 0 {
            let start = self.header.len() - self.pending;
            let n = self.pending.min(buf.remaining());
            buf.put_slice(&self.header[start..start + n]);
            self.pending -= n;
            if self.pending == 0 {
                self.header.clear();
            }
        } else {
            let n = self.payload.min(buf.remaining());
            let mut part = ReadBuf::new(buf.initialize_unfilled_to(n));
            ready!(io.poll_read(cx, &mut part))?;
            let filled = part.filled().len();
            self.payload -= filled;
            buf.advance(filled);
        }
        Poll::Ready(Ok(()))
    }
}

pub struct Metered {
    chunks: Chunks,
    io: TcpStream,
    meter: Arc<Meter>,
    waiting: Option<BoxFuture<'static, Option<Place>>>,
    until: Option<Pin<Box<Sleep>>>,
    stalled: Option<Pin<Box<Sleep>>>,
}

impl AsyncRead for Metered {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = &mut *self;
        this.meter.load.reading(cx)?;
        let late = || Poll::Ready(Err(io::ErrorKind::TimedOut.into()));
        if this.meter.since.load(Ordering::Relaxed) > FREE {
            let ask = this.meter.ask.lock().unwrap().clone();
            if let Some(ask) = ask {
                if this.meter.held.lock().unwrap().is_none() {
                    let waiting = this.waiting.get_or_insert_with(|| ask());
                    let place = ready!(waiting.as_mut().poll(cx));
                    this.waiting = None;
                    let Some(place) = place else { return late() };
                    *this.meter.held.lock().unwrap() = Some(place);
                    this.until = Some(Box::pin(tokio::time::sleep(ARRIVE)));
                }
                if let Some(until) = &mut this.until
                    && until.as_mut().poll(cx).is_ready()
                {
                    return late();
                }
            }
        }
        let before = buf.filled().len();
        if this.meter.chunks.load(Ordering::Relaxed) {
            ready!(this.chunks.read(Pin::new(&mut this.io), cx, buf))?;
        } else {
            ready!(Pin::new(&mut this.io).poll_read(cx, buf))?;
        }
        this.meter
            .since
            .fetch_add(buf.filled().len() - before, Ordering::Relaxed);
        Poll::Ready(Ok(()))
    }
}

impl Metered {
    fn progress(
        &mut self,
        cx: &mut Context<'_>,
        result: Poll<io::Result<usize>>,
    ) -> Poll<io::Result<usize>> {
        if result.is_ready() {
            self.stalled = None;
            return result;
        }
        let timer = self
            .stalled
            .get_or_insert_with(|| Box::pin(tokio::time::sleep(Duration::from_secs(60))));
        if timer.as_mut().poll(cx).is_ready() {
            return Poll::Ready(Err(io::ErrorKind::TimedOut.into()));
        }
        result
    }
}

impl AsyncWrite for Metered {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        self.meter.load.writing(cx)?;
        let result = Pin::new(&mut self.io).poll_write(cx, buf);
        self.progress(cx, result)
    }
    // Without these two, hyper copies every response whole before sending it.
    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        self.meter.load.writing(cx)?;
        let result = Pin::new(&mut self.io).poll_write_vectored(cx, bufs);
        self.progress(cx, result)
    }
    fn is_write_vectored(&self) -> bool {
        self.io.is_write_vectored()
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.io).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.io).poll_shutdown(cx)
    }
}

/// The service's listener: each connection knows its meter.
pub struct MeteredListener(pub TcpListener);

impl Listener for MeteredListener {
    type Io = Metered;
    type Addr = std::net::SocketAddr;
    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        let (io, addr) = Listener::accept(&mut self.0).await;
        let metered = Metered {
            chunks: Chunks::default(),
            io,
            meter: Arc::default(),
            waiting: None,
            until: None,
            stalled: None,
        };
        (metered, addr)
    }
    fn local_addr(&self) -> io::Result<Self::Addr> {
        self.0.local_addr()
    }
}

impl Connected<IncomingStream<'_, MeteredListener>> for MeterHandle {
    fn connect_info(stream: IncomingStream<'_, MeteredListener>) -> Self {
        MeterHandle(stream.io().meter.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncReadExt;

    #[test]
    fn large_messages_leave_only_small_frames_in_the_socket() {
        let header = FrameHeader {
            opcode: OpCode::Data(Data::Text),
            mask: Some([1, 2, 3, 4]),
            ..FrameHeader::default()
        };
        let mut chunks = Chunks::default();
        chunks.next(header.clone(), FREE as u64 + 7).unwrap();
        let parse = |bytes: &[u8]| {
            FrameHeader::parse(&mut io::Cursor::new(bytes))
                .unwrap()
                .unwrap()
        };
        let (first, length) = parse(&chunks.header);
        assert_eq!(length, 65536);
        assert!(!first.is_final);
        assert_eq!(first.mask, header.mask);
        let (rest, size) = chunks.continuation.take().unwrap();
        chunks.next(rest, size).unwrap();
        let (last, length) = parse(&chunks.header);
        assert_eq!(length, 7);
        assert!(last.is_final);
        assert_eq!(last.opcode, OpCode::Data(Data::Continue));
        assert_eq!(last.mask, first.mask);
    }

    #[tokio::test]
    async fn a_message_uses_a_place_only_until_it_is_processed() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let _client = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let (mut io, _) = Listener::accept(&mut MeteredListener(listener)).await;
        let handle = MeterHandle(io.meter.clone());
        let pool = Arc::new(tokio::sync::Semaphore::new(1));
        let copy = pool.clone();
        *handle.0.ask.lock().unwrap() = Some(Arc::new(move || {
            let copy = copy.clone();
            Box::pin(async move { Some(Some((copy.acquire_owned().await.unwrap(), None))) })
        }));
        assert_eq!(pool.available_permits(), 1);
        handle.0.since.store(FREE + 1, Ordering::Relaxed);
        assert!(
            tokio::time::timeout(Duration::from_millis(20), io.read_u8())
                .await
                .is_err()
        );
        assert_eq!(pool.available_permits(), 0);
        drop(handle.received());
        assert_eq!(pool.available_permits(), 1);
        assert_eq!(handle.0.since.load(Ordering::Relaxed), 0);
        handle.hello_only();
        handle.0.since.store(FREE + 1, Ordering::Relaxed);
        assert!(
            tokio::time::timeout(Duration::from_secs(1), io.read_u8())
                .await
                .unwrap()
                .is_err()
        );
    }

    #[tokio::test]
    async fn write_progress_restarts_the_stall_timer() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let _client = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let (mut io, _) = Listener::accept(&mut MeteredListener(listener)).await;
        let mut cx = Context::from_waker(std::task::Waker::noop());
        assert!(io.progress(&mut cx, Poll::Pending).is_pending());
        assert!(io.stalled.is_some());
        assert!(io.progress(&mut cx, Poll::Ready(Ok(10))).is_ready());
        assert!(io.stalled.is_none());
        io.stalled = Some(Box::pin(tokio::time::sleep(Duration::ZERO)));
        tokio::time::sleep(Duration::from_millis(10)).await;
        assert!(matches!(
            io.progress(&mut cx, Poll::Pending),
            Poll::Ready(Err(_))
        ));
    }
}
