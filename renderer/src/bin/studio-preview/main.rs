//! studio-preview: a native window that plays a composition's draw list in real time, drawn by the export's own
//! code (studio_render::draw), with the sound as the clock. `motion preview --engine=native` starts it and
//! rewrites the list on each recompile; the player reloads it and keeps the playhead. See ../../../README.md
//! § Preview.
#[cfg(target_os = "macos")]
mod ahead;
#[cfg(target_os = "macos")]
mod app;
#[cfg(target_os = "macos")]
mod audio;
#[cfg(target_os = "macos")]
mod bench;
#[cfg(target_os = "macos")]
mod cache;
#[cfg(target_os = "macos")]
mod gpuload;
#[cfg(target_os = "macos")]
mod list;
#[cfg(target_os = "macos")]
mod media;
#[cfg(target_os = "macos")]
mod ring;
#[cfg(target_os = "macos")]
mod testhooks;
#[cfg(target_os = "macos")]
mod ui;

#[cfg(not(target_os = "macos"))]
fn main() {
    eprintln!("✗ studio-preview runs on macOS only (Metal and AppKit)");
    std::process::exit(1);
}

const USAGE: &str =
    "studio-preview --drawlist <file.jsonl> --public <dir> [--out-dir <dir>] [--timeline <timeline.json>]
               [--status <file>] [--proxies <map.json>] [--fonts <dir>] [--scale <k>] [--width <points>]
               [--volume 0..1] [--threads n] [--title <text>] [--no-focus] [--on-top] [--stamp] [--cache on|off]
               [--script <commands>]
               [--dump-frames <a,b,c> --png-dir <dir>]

  --drawlist  the whole composition's draw list (tsx src/compositor/cli.ts); reloaded when it changes
  --public    the folder the list's src paths are relative to
  --out-dir   where frame comments go: preview-comments.jsonl and preview-comments/*.png (default: the list's folder)
  --timeline  timeline.json, for the script's words and the deck's cues at the playhead
  --status    a one-line file the compile writes (compiling…, failed: …), shown in the window
  --proxies   JSON {src: file}: decode these files in place of the list's (smaller preview proxies)
  --scale     draw at this fraction of the composition's size (default 1: what the export draws)
  --on-top    keep the window above other apps' windows (with --no-focus: on screen without taking the keyboard)
  --stamp     draw each frame's number as a code at the window's bottom right, for scripts/glass to read off the
              screen (which frame was shown, for how long)
  --cache     on (the default): render the composition ahead, a second at a time, with studio-render at
              background priority into <out-dir>/preview-cache, and play the seconds rendered from there (cache.rs);
              off: draw every frame live
  --script    a scripted session for measuring (bench.rs), e.g. \"wait 2000; play; wait 10000; stats s.json; quit\"
  --dump-frames  no window: draw these composition frames as the window draws them and save them to --png-dir as
              frame-NNNNNN.png (studio-render --png-dir's names), then exit

keys: space play/pause · ←/→ a frame · shift ←/→ a second · home/end · y (or ⌘C) copy frame and time
      · c comment (type, enter saves) · q, esc or ⌘W quit · click the bar to scrub, the picture to play";

/// Keys the player understands (the scripted session presses them too).
#[derive(Clone, Debug, PartialEq)]
pub enum K {
    Space,
    Left,
    Right,
    Home,
    End,
    Esc,
    Enter,
    Backspace,
    Text(String),
}

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use winit::event::{ElementState, MouseButton, WindowEvent};
    use winit::event_loop::{ActiveEventLoop, ControlFlow, EventLoop};
    use winit::keyboard::{Key, NamedKey};
    use winit::platform::macos::{ActivationPolicy, EventLoopBuilderExtMacOS};
    use winit::window::WindowId;

    impl winit::application::ApplicationHandler<()> for app::App {
        fn resumed(&mut self, el: &ActiveEventLoop) {
            if let Err(e) = self.open_window(el) {
                eprintln!("✗ studio-preview: window: {e:#}");
                el.exit();
            }
        }
        fn user_event(&mut self, _: &ActiveEventLoop, _: ()) {
            self.woke = true; // a decoder cached a wanted frame, or a reload or the sound is ready
        }
        fn window_event(&mut self, el: &ActiveEventLoop, _: WindowId, ev: WindowEvent) {
            match ev {
                WindowEvent::CloseRequested => self.quit = true,
                WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } => self.resized(),
                WindowEvent::RedrawRequested => self.dirty = true,
                // hidden (behind other windows, minimised): its frames are not shown, so none is late on screen
                WindowEvent::Occluded(o) => self.occluded = o,
                WindowEvent::ModifiersChanged(m) => {
                    self.shift = m.state().shift_key();
                    self.cmd = m.state().super_key();
                }
                WindowEvent::CursorMoved { position, .. } => self.on_mouse_move(position.x, position.y),
                WindowEvent::MouseInput { state, button: MouseButton::Left, .. } => {
                    self.on_mouse(state == ElementState::Pressed)
                }
                WindowEvent::KeyboardInput { event, .. } if event.state == ElementState::Pressed => {
                    let k = match &event.logical_key {
                        Key::Named(NamedKey::Space) => Some(K::Space),
                        Key::Named(NamedKey::ArrowLeft) => Some(K::Left),
                        Key::Named(NamedKey::ArrowRight) => Some(K::Right),
                        Key::Named(NamedKey::Home) => Some(K::Home),
                        Key::Named(NamedKey::End) => Some(K::End),
                        Key::Named(NamedKey::Escape) => Some(K::Esc),
                        Key::Named(NamedKey::Enter) => Some(K::Enter),
                        Key::Named(NamedKey::Backspace) => Some(K::Backspace),
                        // with ⌘ held the text is empty on some layouts: the key itself
                        Key::Character(c) if self.cmd => Some(K::Text(c.to_lowercase())),
                        _ => event.text.as_ref().map(|t| K::Text(t.to_string())),
                    };
                    if let Some(k) = k {
                        self.on_key(k);
                    }
                }
                _ => {}
            }
            if self.quit {
                el.exit();
            }
        }
        fn about_to_wait(&mut self, el: &ActiveEventLoop) {
            let next = self.tick();
            if self.quit {
                el.exit();
            }
            el.set_control_flow(match next {
                Some(at) => ControlFlow::WaitUntil(at),
                None => ControlFlow::Wait,
            });
        }
        fn exiting(&mut self, _: &ActiveEventLoop) {
            self.finish();
        }
    }

    struct Args(Vec<String>);
    impl Args {
        fn get(&self, k: &str) -> Option<&str> {
            // the last one given wins: a wrapper (the bench's) can add flags after its caller's
            self.0.iter().rposition(|a| a == k).and_then(|i| self.0.get(i + 1)).map(|s| s.as_str())
        }
        fn has(&self, k: &str) -> bool {
            self.0.iter().any(|a| a == k)
        }
        fn num(&self, k: &str, d: f64) -> anyhow::Result<f64> {
            self.get(k)
                .map(|v| v.parse::<f64>().map_err(|_| anyhow::anyhow!("{k}: not a number")))
                .transpose()
                .map(|v| v.unwrap_or(d))
        }
    }

    fn default_fonts() -> String {
        // target/release/studio-preview → the repo's src/renderer/fonts
        let exe = std::env::current_exe().unwrap_or_default();
        let repo = exe.ancestors().nth(4).map(|p| p.join("src/renderer/fonts"));
        repo.filter(|p| p.is_dir())
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| "src/renderer/fonts".into())
    }

    pub fn run() -> anyhow::Result<()> {
        let a = Args(std::env::args().skip(1).collect());
        if a.0.is_empty() || a.has("--help") || a.has("-h") {
            eprintln!("{USAGE}");
            std::process::exit(if a.0.is_empty() { 2 } else { 0 });
        }
        let drawlist = a.get("--drawlist").ok_or_else(|| anyhow::anyhow!("missing --drawlist\n\n{USAGE}"))?.to_string();
        let public = a.get("--public").ok_or_else(|| anyhow::anyhow!("missing --public\n\n{USAGE}"))?.to_string();
        let out_dir = a.get("--out-dir").map(str::to_string).unwrap_or_else(|| {
            std::path::Path::new(&drawlist)
                .parent()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|| ".".into())
        });
        let proxies = match a.get("--proxies") {
            Some(p) => {
                serde_json::from_str(&std::fs::read_to_string(p)?).map_err(|e| anyhow::anyhow!("--proxies {p}: {e}"))?
            }
            None => Default::default(),
        };
        let bench = a.get("--script").map(bench::Bench::parse).transpose()?;
        let cfg = app::Config {
            drawlist,
            public,
            fonts: a.get("--fonts").map(str::to_string).unwrap_or_else(default_fonts),
            out_dir,
            timeline: a.get("--timeline").map(str::to_string),
            status: a.get("--status").map(str::to_string),
            proxies,
            scale: a.num("--scale", 1.0)? as f32,
            width: a.num("--width", 800.0)?,
            focus: !a.has("--no-focus"),
            on_top: a.has("--on-top"),
            volume: a.num("--volume", 1.0)? as f32,
            threads: a.num("--threads", 0.0)? as i32,
            title: a.get("--title").unwrap_or("Studio preview").to_string(),
            stamp: a.has("--stamp"),
            // a --dump-frames run draws the list's own frames
            cache: a.get("--cache").unwrap_or("on") != "off" && !a.has("--dump-frames"),
        };
        let dump = a.get("--dump-frames").map(|v| {
            v.split(',')
                .filter(|s| !s.trim().is_empty())
                .map(|s| s.trim().parse::<u32>())
                .collect::<Result<Vec<_>, _>>()
        });
        let mut b = EventLoop::<()>::with_user_event();
        if let Some(frames) = dump {
            let frames = frames.map_err(|_| anyhow::anyhow!("--dump-frames: frame numbers, comma separated"))?;
            let dir = a.get("--png-dir").ok_or_else(|| anyhow::anyhow!("--dump-frames needs --png-dir"))?.to_string();
            b.with_activation_policy(ActivationPolicy::Prohibited);
            let el = b.build()?;
            let mut app = app::App::new(cfg, None, el.create_proxy())?;
            app.audio.pause();
            return app.dump(&frames, &dir);
        }
        if !cfg.focus {
            // a measuring run: no Dock icon, never takes the keyboard
            b.with_activation_policy(ActivationPolicy::Accessory).with_activate_ignoring_other_apps(false);
        }
        let el = b.build()?;
        let mut app = app::App::new(cfg, bench, el.create_proxy())?;
        app.stats.t0 = Some(std::time::Instant::now());
        el.run_app(&mut app)?;
        Ok(())
    }
}

#[cfg(target_os = "macos")]
fn main() {
    if let Err(e) = mac::run() {
        eprintln!("✗ studio-preview: {e:#}");
        std::process::exit(1);
    }
}
