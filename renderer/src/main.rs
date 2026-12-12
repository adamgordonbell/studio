//! studio-render: Studio's native render backend. Reads a draw list (JSONL: src/compositor/types.ts), decodes the
//! source frames it names with ffmpeg, draws each output frame with Skia, and writes the video with the
//! composition's sound. See ../README.md.
use studio_render::{draw, drawlist, encode, gpu, overlay, r#type};

use anyhow::{anyhow, bail, Context, Result};
use std::io::{BufRead, BufReader, IsTerminal};
use std::time::Instant;

const USAGE: &str = "studio-render --drawlist <file.jsonl | -> --public <dir> [--out <video.mp4>] [--png-dir <dir>] [--still <frame.png>]
              [--fonts <dir>] [--scale <n>] [--crf <n>] [--encoder x264|lossless|vt] [--backend auto|metal|cpu]
              [--decode ffmpeg|vt] [--no-audio] [--stats <file.json>] [--stamp [--timeline <timeline.json>]]

  --drawlist   the draw list: a header line, then one line per frame (tsx src/compositor/cli.ts); - reads stdin
  --public     the folder the list's src paths are relative to (the project)
  --out        the video: H.264 as Studio's Remotion renders are (CRF 14 unless --crf), with the list's audio
  --png-dir    every frame as <dir>/frame-<number>.png (lossless; with or without --out)
  --still      the list's first frame as one PNG
  --shape      <request.json>: shape editorial type lines (src/compositor/type-shape.ts), JSON on stdout
  --fonts      Studio's bundled fonts (default: src/renderer/fonts beside this package): the header's studio: files,
               or for a list whose header names no fonts, the caption fonts
  --scale      output pixels per layout pixel, on top of the list's renderScale (0.5 for a --fast render)
  --encoder    lossless: x264 RGB at qp 0, no audio, for comparing pixels; vt: VideoToolbox H.264
  --backend    metal (the default on a Mac) or cpu (Skia's rasteriser)
  --decode     ffmpeg (the default), or vt: VideoToolbox, for the streams it decodes exactly (Metal only)
  --stamp      a band under the picture with the frame number, time and timecode (a review render: overlay.rs),
               and the script's words and the deck's cue there from --timeline";

struct Args(Vec<String>);
impl Args {
    fn get(&self, name: &str) -> Option<&str> {
        self.0.iter().position(|a| a == name).and_then(|i| self.0.get(i + 1)).map(String::as_str)
    }
    fn has(&self, name: &str) -> bool {
        self.0.iter().any(|a| a == name)
    }
}

fn default_fonts() -> String {
    // target/release/studio-render → the repo's src/renderer/fonts
    let exe = std::env::current_exe().unwrap_or_default();
    let repo = exe.ancestors().nth(4).map(|p| p.join("src/renderer/fonts"));
    repo.filter(|p| p.is_dir()).map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|| "src/renderer/fonts".into())
}

fn save_png(surface: &mut skia_safe::Surface, path: &str) -> Result<()> {
    let img = surface.image_snapshot();
    let raster = img.make_raster_image(None, None).ok_or_else(|| anyhow!("no raster image"))?;
    let data = raster.encode(None, skia_safe::EncodedImageFormat::PNG, None).ok_or_else(|| anyhow!("png encode"))?;
    std::fs::write(path, data.as_bytes()).with_context(|| format!("writing {path}"))
}

fn cpu_s(who: libc::c_int) -> f64 {
    unsafe {
        let mut ru: libc::rusage = std::mem::zeroed();
        libc::getrusage(who, &mut ru);
        let t = |tv: libc::timeval| tv.tv_sec as f64 + tv.tv_usec as f64 / 1e6;
        t(ru.ru_utime) + t(ru.ru_stime)
    }
}

fn run(a: &Args) -> Result<()> {
    if let Some(req) = a.get("--shape") {
        let fonts = a.get("--fonts").map(str::to_string).unwrap_or_else(default_fonts);
        return r#type::shape_cmd(req, &fonts);
    }
    let list = a.get("--drawlist").ok_or_else(|| anyhow!("missing --drawlist\n\n{USAGE}"))?;
    let public = a.get("--public").ok_or_else(|| anyhow!("missing --public\n\n{USAGE}"))?;
    let input: Box<dyn BufRead> = if list == "-" {
        Box::new(BufReader::new(std::io::stdin()))
    } else {
        Box::new(BufReader::with_capacity(
            1 << 20,
            std::fs::File::open(list).with_context(|| format!("opening {list}"))?,
        ))
    };
    let mut lines = input.lines();
    let first = lines.next().ok_or_else(|| anyhow!("{list}: empty draw list"))??;
    let header: drawlist::Header = serde_json::from_str(&first).context("the draw list's header line")?;

    let scale: f32 = a.get("--scale").map(|s| s.parse()).transpose().context("--scale")?.unwrap_or(1.0);
    let k = header.render_scale * scale;
    // 4:2:0 needs even sizes: a half-size render of an odd layout rounds down
    let even = |n: f32| ((n * k).round() as i32) & !1;
    // a review render's stamp is a band under the picture (overlay.rs)
    let stamp_band = if a.has("--stamp") { overlay::band(header.width, header.height) } else { 0.0 };
    let (w, h) = (even(header.width as f32), even(header.height as f32 + stamp_band));
    let t_all = Instant::now();
    let backend = gpu::Backend::new(a.get("--backend").unwrap_or("auto"))?;
    let backend_name = backend.name();
    let fonts = a.get("--fonts").map(str::to_string).unwrap_or_else(default_fonts);
    let mut r = draw::Renderer::new(backend, public, &fonts, k);
    r.fonts.use_header(&first, public)?;
    // VideoToolbox frames stay on the GPU: the CPU backend has no use for them
    let decode = match a.get("--decode").unwrap_or("ffmpeg") {
        "vt" if !r.backend.on_gpu() => {
            eprintln!("⚠ --decode vt needs the Metal backend; decoding with ffmpeg");
            "ffmpeg"
        }
        other => other,
    };
    r.pool.set_decode(decode)?;
    let mut target = gpu::Target::new(&mut r.backend, w, h)?;

    let total = match (header.from_frame, header.to_frame) {
        (Some(a), Some(b)) => Some((a, b)),
        _ => None,
    };
    let kind = a.get("--encoder").unwrap_or("x264");
    let crf: u32 = a.get("--crf").map(|s| s.parse()).transpose().context("--crf")?.unwrap_or(14);
    let path_of = |s: &str| r.pool.path(s);
    let mut enc = match a.get("--out") {
        None => None,
        Some(out) => {
            let v = encode::VideoSpec { out, kind, crf, w, h, fps: header.fps };
            let audio = match total {
                _ if a.has("--no-audio") => None,
                Some((from, to)) => Some(encode::AudioSpec {
                    tracks: &header.audio,
                    path: &path_of,
                    from_ms: from as f64 / header.fps * 1000.0,
                    to_ms: to as f64 / header.fps * 1000.0,
                }),
                None => {
                    bail!("the draw list's header has no fromFrame/toFrame, which the audio needs (or pass --no-audio)")
                }
            };
            Some(encode::Encoder::start(&v, audio.as_ref())?)
        }
    };
    let png_dir = a.get("--png-dir");
    if let Some(d) = png_dir {
        std::fs::create_dir_all(d)?;
    }
    let still = a.get("--still");
    if enc.is_none() && png_dir.is_none() && still.is_none() {
        bail!("nothing to write: pass --out, --png-dir or --still\n\n{USAGE}");
    }

    let mut stamp = a
        .has("--stamp")
        .then(|| overlay::Stamp::new(a.get("--timeline").map(overlay::Script::load).unwrap_or_default()));
    let tty = std::io::stderr().is_terminal();
    let (mut n, mut draw_s, mut read_s, mut enc_s) = (0u32, 0.0f64, 0.0f64, 0.0f64);
    let mut last_note = Instant::now();
    let count = total.map(|(a, b)| b.saturating_sub(a));
    // A finished frame goes to the encoder and the PNGs. On the CPU backend frames finish a few frames after they
    // are drawn (gpu::Target), still in order.
    let mut first = true;
    let mut write = |frame: u32, surface: &mut skia_safe::Surface| -> Result<()> {
        if let Some(e) = &enc {
            let t = Instant::now();
            let mut buf = e.buffer((w * h * 4) as usize);
            if !gpu::readback(surface, &mut buf) {
                bail!("frame {frame}: readback failed");
            }
            read_s += t.elapsed().as_secs_f64();
            let t = Instant::now();
            e.send(buf)?;
            enc_s += t.elapsed().as_secs_f64();
        }
        if let Some(d) = png_dir {
            save_png(surface, &format!("{d}/frame-{frame:06}.png"))?;
        }
        if let (Some(p), true) = (still, first) {
            save_png(surface, p)?;
        }
        first = false;
        Ok(())
    };
    for line in lines {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let f: drawlist::Frame = serde_json::from_str(&line).with_context(|| format!("draw list line {}", n + 2))?;
        let t = Instant::now();
        r.draw(target.canvas(), &header, &f).with_context(|| format!("frame {}", f.frame))?;
        if let Some(s) = stamp.as_mut() {
            s.draw(target.canvas(), f.frame, header.fps, header.width as f32, header.height as f32, k);
        }
        r.backend.flush();
        draw_s += t.elapsed().as_secs_f64();
        target.finish(f.frame, &mut write)?;
        n += 1;
        if last_note.elapsed().as_secs_f64() >= if tty { 0.5 } else { 10.0 } {
            last_note = Instant::now();
            let fps = n as f64 / t_all.elapsed().as_secs_f64();
            let of = count.map(|c| format!("/{c}")).unwrap_or_default();
            eprint!(
                "{}rendered {n}{of} frames, {fps:.1} fps{}",
                if tty { "\r" } else { "" },
                if tty { "   " } else { "\n" }
            );
        }
    }
    target.drain(&mut write)?;
    if n == 0 {
        bail!("{list}: no frames in the draw list");
    }
    let t = Instant::now();
    if let Some(e) = enc.as_mut() {
        e.finish()?;
    }
    enc_s += t.elapsed().as_secs_f64();
    let wall = t_all.elapsed().as_secs_f64();
    if tty {
        eprintln!();
    }
    eprintln!("rendered {n} frames in {wall:.1} s ({:.1} fps, {backend_name})", n as f64 / wall);

    if let Some(p) = a.get("--stats") {
        let mut load = [0f64; 3];
        unsafe { libc::getloadavg(load.as_mut_ptr(), 3) };
        let ms = |s: f64| (s * 1000.0 / n as f64 * 100.0).round() / 100.0;
        let report = serde_json::json!({
            "size": [w, h], "frames": n, "backend": backend_name, "encoder": if enc.is_some() { kind } else { "none" },
            "wallS": (wall * 100.0).round() / 100.0, "fps": (n as f64 / wall * 100.0).round() / 100.0,
            // on the render thread, per output frame: waiting on the decoders, upload, the draw (with decode and
            // upload inside it), readback, blocked on the encoder's pipe
            "msPerFrame": {"decodeWait": ms(r.pool.stats.wait_s), "upload": ms(r.upload_s), "drawTotal": ms(draw_s), "readback": ms(read_s), "encodeWait": ms(enc_s)},
            "decode": format!("{:?}", r.pool.decode()).to_lowercase(), "ffmpegStarts": r.pool.stats.starts - r.pool.stats.vt_starts, "vtStarts": r.pool.stats.vt_starts, "peakTracks": r.pool.stats.peak_tracks,
            "cpuS": {"self": (cpu_s(libc::RUSAGE_SELF) * 10.0).round() / 10.0, "ffmpeg": (cpu_s(libc::RUSAGE_CHILDREN) * 10.0).round() / 10.0},
            "loadAvg": load,
        });
        std::fs::write(p, serde_json::to_string_pretty(&report)? + "\n")?;
    }
    Ok(())
}

fn main() {
    let args = Args(std::env::args().skip(1).collect());
    if args.0.is_empty() || args.has("--help") || args.has("-h") {
        eprintln!("{USAGE}");
        std::process::exit(if args.0.is_empty() { 2 } else { 0 });
    }
    if let Err(e) = run(&args) {
        eprintln!("✗ studio-render: {e:#}");
        std::process::exit(1);
    }
}
