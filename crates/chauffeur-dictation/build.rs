fn main() {
    println!("cargo:rerun-if-changed=recognizer.c");
    println!("cargo:rerun-if-changed=vendor/c-api.h");
    println!("cargo:rustc-link-lib=dl");
    cc::Build::new().file("recognizer.c").compile("recognizer");
}
