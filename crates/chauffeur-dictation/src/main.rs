//! A single dictation. The C translation unit uses the original 2.0.4 declarations,
//! so neither model layout nor function signatures are duplicated in Rust.
use std::ffi::{CString, c_char, c_int};

unsafe extern "C" {
    fn recognize(args: *const *const c_char, check: c_int) -> c_int;
}

fn main() {
    let args: Result<Vec<_>, _> = std::env::args_os()
        .skip(1)
        .map(|arg| CString::new(arg.as_encoded_bytes()))
        .collect();
    let Ok(args) = args else {
        std::process::exit(1)
    };
    let check = args.len() == 1;
    if !check && args.len() != 8 {
        std::process::exit(1)
    }
    let pointers: Vec<_> = args.iter().map(|arg| arg.as_ptr()).collect();
    // SAFETY: strings and their pointer array live through this synchronous call.
    std::process::exit(unsafe { recognize(pointers.as_ptr(), check.into()) })
}
