//! A single answer for the phone host. No input events, login names or idle times leave this Mac.

#[cfg(not(target_os = "macos"))]
pub fn at_mac() -> bool {
    false
}

#[cfg(target_os = "macos")]
pub fn at_mac() -> bool {
    use std::os::unix::fs::MetadataExt;

    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGMainDisplayID() -> u32;
        fn CGDisplayIsActive(display: u32) -> u32;
        fn CGEventSourceSecondsSinceLastEventType(state: i32, event: u32) -> f64;
    }

    // kCGEventSourceStateHIDSystemState, kCGAnyInputEventType. These queries take only
    // scalar arguments and neither observe nor synthesize individual input events.
    let idle = unsafe { CGEventSourceSecondsSinceLastEventType(1, u32::MAX) };
    if !(0.0..120.0).contains(&idle) {
        return false;
    }
    let console = std::fs::metadata("/dev/console")
        .ok()
        .map(|file| file.uid());
    // CGDisplayIsActive also excludes a sleeping display. The console device belongs to the
    // foreground user, whereas the idle time and IOConsoleLocked are for the whole machine.
    let awake = unsafe { CGDisplayIsActive(CGMainDisplayID()) != 0 };
    present(idle, awake, console, unsafe { libc::geteuid() }, unlocked())
}

// Only an explicit false counts. A missing property, a different type, or an inaccessible
// registry all leave notifications on. Read it in process, even on a long wait at the Mac.
#[cfg(target_os = "macos")]
fn unlocked() -> bool {
    use std::ffi::{c_char, c_void};
    use std::ptr::null;
    type Ref = *const c_void;
    #[link(name = "IOKit", kind = "framework")]
    unsafe extern "C" {
        fn IORegistryGetRootEntry(port: u32) -> u32;
        fn IORegistryEntryCreateCFProperty(
            entry: u32,
            key: Ref,
            allocator: Ref,
            options: u32,
        ) -> Ref;
        fn IOObjectRelease(entry: u32) -> i32;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        static kCFBooleanFalse: Ref;
        fn CFStringCreateWithCString(allocator: Ref, text: *const c_char, encoding: u32) -> Ref;
        fn CFRelease(value: Ref);
    }
    // SAFETY: the UTF-8 key is NUL terminated. Release each owned reference once. CFBoolean
    // has just two singleton values, so no cast of an unknown registry value is necessary.
    unsafe {
        let root = IORegistryGetRootEntry(0);
        if root == 0 {
            return false;
        }
        let key = CFStringCreateWithCString(null(), c"IOConsoleLocked".as_ptr(), 0x08000100);
        let value = if key.is_null() {
            null()
        } else {
            let value = IORegistryEntryCreateCFProperty(root, key, null(), 0);
            CFRelease(key);
            value
        };
        IOObjectRelease(root);
        if value.is_null() {
            return false;
        }
        let result = value == kCFBooleanFalse;
        CFRelease(value);
        result
    }
}

#[cfg(any(test, target_os = "macos"))]
fn present(idle: f64, awake: bool, console: Option<u32>, owner: u32, unlocked: bool) -> bool {
    (0.0..120.0).contains(&idle) && awake && console == Some(owner) && unlocked
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_recent_input_on_the_owners_awake_unlocked_screen_silences_a_phone() {
        let used = |idle| present(idle, true, Some(501), 501, true);
        assert!(used(0.0));
        assert!(used(119.999));
        assert!(!used(120.0));
        assert!(!used(-1.0));
        assert!(!used(f64::NAN));
        assert!(!present(0.0, false, Some(501), 501, true));
        assert!(!present(0.0, true, Some(502), 501, true));
        assert!(!present(0.0, true, None, 501, true));
        assert!(!present(0.0, true, Some(501), 501, false));
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn other_systems_always_ring() {
        assert!(!at_mac());
    }
}
