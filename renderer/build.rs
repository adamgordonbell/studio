// studio-preview's in-process decoder (csrc/previewdec.c) on the system ffmpeg's libraries, found with pkg-config.
// Linked into studio-preview alone: studio-render reads frames from ffmpeg processes and needs no libav.
use std::process::Command;

fn main() {
    println!("cargo:rerun-if-changed=csrc/previewdec.c");
    println!("cargo:rerun-if-changed=build.rs");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        return; // the preview is Mac only (Metal, AppKit)
    }
    let libs = ["libavformat", "libavcodec", "libavutil", "libswscale"];
    let out = Command::new("pkg-config").args(["--cflags", "--libs"]).args(libs).output();
    let flags = match out {
        Ok(o) if o.status.success() => String::from_utf8_lossy(&o.stdout).to_string(),
        _ => panic!("studio-preview needs ffmpeg's libraries and pkg-config (brew install ffmpeg pkg-config)"),
    };
    let mut build = cc::Build::new();
    build.file("csrc/previewdec.c").opt_level(2).warnings(false).cargo_metadata(false);
    let mut link = Vec::new();
    for f in flags.split_whitespace() {
        if let Some(p) = f.strip_prefix("-I") {
            build.include(p);
        } else if f.starts_with("-L") || f.starts_with("-l") {
            link.push(f.to_string());
        }
    }
    build.compile("previewdec");
    let dir = std::env::var("OUT_DIR").unwrap();
    println!("cargo:rustc-link-arg-bin=studio-preview={dir}/libpreviewdec.a");
    for f in link {
        println!("cargo:rustc-link-arg-bin=studio-preview={f}");
    }
}
