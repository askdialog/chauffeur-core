//! Give the phone host one last chance to reach the relay before the network sleeps.
use std::sync::mpsc::Receiver;
use std::time::{Duration, Instant};

// IOKit/IOMessage.h. The first is a question about idle sleep, not a departure.
const CAN_SLEEP: u32 = 0xe0000270;
const WILL_SLEEP: u32 = 0xe0000280;
const POWERED_ON: u32 = 0xe0000300;
const LIMIT: Duration = Duration::from_secs(5);

fn power_message(
    message: u32,
    limit: Duration,
    notify: impl FnOnce(bool) -> Receiver<()>,
    allow: impl FnOnce(),
) {
    match message {
        CAN_SLEEP => allow(),
        WILL_SLEEP => {
            // Bound the wait here, independently of the async runtime and the host's HTTP timeout.
            let start = Instant::now();
            let done = notify(true);
            let _ = done.recv_timeout(limit.saturating_sub(start.elapsed()));
            allow();
        }
        POWERED_ON => {
            notify(false);
        }
        _ => {}
    }
}

#[cfg(target_os = "macos")]
pub(super) fn listen(daemon: std::sync::Weak<crate::Daemon>) {
    let runtime = tokio::runtime::Handle::current();
    if let Err(error) = std::thread::Builder::new()
        .name("mobile-sleep".into())
        .spawn(move || {
            mac::run(mac::Listener {
                daemon,
                runtime,
                connection: 0,
            });
        })
    {
        tracing::warn!(%error, "could not start the sleep listener");
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use std::ffi::c_void;
    use std::ptr;

    type Port = *mut c_void;
    #[link(name = "IOKit", kind = "framework")]
    unsafe extern "C" {
        fn IORegisterForSystemPower(
            context: Port,
            port: *mut Port,
            callback: unsafe extern "C" fn(Port, u32, u32, Port),
            notifier: *mut u32,
        ) -> u32;
        fn IOAllowPowerChange(connection: u32, id: isize) -> i32;
        fn IONotificationPortGetRunLoopSource(port: Port) -> Port;
        fn IODeregisterForSystemPower(notifier: *mut u32) -> i32;
        fn IOServiceClose(connection: u32) -> i32;
        fn IONotificationPortDestroy(port: Port);
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        static kCFRunLoopDefaultMode: Port;
        fn CFRunLoopGetCurrent() -> Port;
        fn CFRunLoopAddSource(run_loop: Port, source: Port, mode: Port);
        fn CFRunLoopRun();
    }

    pub(super) struct Listener {
        pub daemon: std::sync::Weak<crate::Daemon>,
        pub runtime: tokio::runtime::Handle,
        pub connection: u32,
    }

    unsafe extern "C" fn changed(context: Port, _: u32, message: u32, id: Port) {
        // SAFETY: run owns this context until the source is unregistered on this same thread.
        let listener = unsafe { &*context.cast::<Listener>() };
        power_message(
            message,
            LIMIT,
            |sleeping| {
                let (done, receiver) = std::sync::mpsc::channel();
                if let Some(daemon) = listener.daemon.upgrade() {
                    listener.runtime.spawn(async move {
                        daemon.mobile.power_change(sleeping).await;
                        let _ = done.send(());
                    });
                }
                receiver
            },
            || {
                // SAFETY: IOKit supplied this notification id for this connection.
                unsafe {
                    IOAllowPowerChange(listener.connection, id as isize);
                }
            },
        );
    }

    pub(super) fn run(mut listener: Listener) {
        let mut port = ptr::null_mut();
        let mut notifier = 0;
        // SAFETY: IOKit delivers callbacks only on this run loop. All three locals live until
        // deregistration. The notification port owns the run loop source.
        unsafe {
            listener.connection = IORegisterForSystemPower(
                ptr::from_mut(&mut listener).cast(),
                &mut port,
                changed,
                &mut notifier,
            );
            if listener.connection == 0 {
                tracing::warn!("could not register for system sleep");
                return;
            }
            let source = IONotificationPortGetRunLoopSource(port);
            if !source.is_null() {
                CFRunLoopAddSource(CFRunLoopGetCurrent(), source, kCFRunLoopDefaultMode);
                CFRunLoopRun();
            }
            IODeregisterForSystemPower(&mut notifier);
            IOServiceClose(listener.connection);
            IONotificationPortDestroy(port);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn idle_permission_is_immediate_and_wake_does_not_wait_or_acknowledge() {
        let mut allowed = 0;
        power_message(CAN_SLEEP, LIMIT, |_| panic!(), || allowed += 1);
        assert_eq!(allowed, 1);
        let (_pending, receiver) = mpsc::channel();
        power_message(
            POWERED_ON,
            LIMIT,
            |sleeping| {
                assert!(!sleeping);
                receiver
            },
            || panic!(),
        );
    }

    #[test]
    fn closing_the_lid_waits_for_the_host_then_allows_sleep_once() {
        let (sent, received) = mpsc::channel();
        let (ack, allowed) = mpsc::channel();
        let (started, ready) = mpsc::channel();
        let system = std::thread::spawn(move || {
            power_message(
                WILL_SLEEP,
                LIMIT,
                |sleeping| {
                    started.send(sleeping).unwrap();
                    received
                },
                || ack.send(()).unwrap(),
            );
        });
        assert!(ready.recv().unwrap());
        assert_eq!(allowed.try_recv(), Err(mpsc::TryRecvError::Empty));
        sent.send(()).unwrap();
        system.join().unwrap();
        assert_eq!(allowed.iter().count(), 1);
    }

    #[test]
    fn even_a_stalled_or_disconnected_host_cannot_prevent_sleep() {
        assert_eq!(LIMIT, Duration::from_secs(5));
        for stalled in [true, false] {
            let (tx, rx) = mpsc::channel();
            let mut allowed = false;
            let limit = if stalled {
                Duration::ZERO
            } else {
                drop(tx);
                LIMIT
            };
            let start = Instant::now();
            power_message(WILL_SLEEP, limit, |_| rx, || allowed = true);
            assert!(allowed && start.elapsed() < Duration::from_secs(1));
        }
    }
}
