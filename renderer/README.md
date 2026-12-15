# studio-render

The native render backend: a draw list in, an H.264 file (or PNGs) out. Rust + Skia (Ganesh on Metal, or Skia's
CPU rasteriser), with ffmpeg subprocesses for decode and encode. It draws what Remotion draws, to within rounding,
several times faster. It is Studio's default engine; `--engine=remotion` renders with Remotion instead.

How close and how fast, per composition: [docs/native-renderer-parity.md](../docs/native-renderer-parity.md).

## Build

It has its own toolchain pin (`rust-toolchain.toml`) and needs `ffmpeg` and `ffprobe` on PATH (the ones Studio
already uses).

    cd renderer
    cargo build --release        # the first build compiles or downloads Skia: minutes
    cargo test

The binary is `renderer/target/release/studio-render`. Studio looks there, or at `$STUDIO_RENDER_BIN`. When it is
missing and no engine was asked for, a render builds it (`cargo build --release` here, with rustup's cargo when there is one: `findCargo` in `src/render/native.ts`) or,
without cargo, renders with Remotion and says how to build it; `--engine=native` fails with the instruction.

A commit that touches `renderer/` runs `cargo fmt --check` and `cargo test` before it lands (`lefthook.yml`,
through `scripts/renderer-check.sh`); other commits skip both. They need the pinned toolchain's cargo first on
PATH, with its `rustfmt` component (`rustup component add rustfmt clippy`, run here); with no cargo, or another
version's, they are skipped with a line saying so. `rustfmt.toml` sets the 120 columns the TypeScript has.
`cargo clippy --all-targets` is not a hook.

## Run

Through Studio, by default:

    motion render <project>                            # also with --fast, --range, --changed
    motion still 12.5 1:31 <project>                   # and clip, filmstrip, compare
    motion render <project> --engine=remotion          # Remotion instead
    STUDIO_ENGINE=remotion motion render <project>     # the same, from the environment
    motion render <project> --engine=native            # native, even with components it does not draw

Without `--engine`, a render whose frames use a component `evaluate()` has no ops for goes to Remotion, with a
warning naming the components. `still`, `clip`, `filmstrip` and `compare` look only at the frames they draw.
`--engine=native` (or `STUDIO_ENGINE=native`) renders natively anyway and leaves those components out.

A `--range` or `--changed` render uses the engine the output was rendered with (recorded in `.built.json`), unless
`--engine` says otherwise. Pieces from the two engines differ by a rounding step at the joins and are not encoded
alike, so `--changed` with the other engine renders in full, and a `--range` with it re-encodes the whole video
around the new piece (`.built.json` keeps naming the engine the rest came from). `scripts/native-range-test.sh`
checks all of this on a real project: the splices against a fresh full render, frame by frame.

By hand:

    npx tsx src/compositor/cli.ts <composition.json> --public-dir <dir> --frames 0-299 --out list.jsonl
    studio-render --drawlist list.jsonl --public <dir> --out out.mp4

    --drawlist <file|->   the draw list (JSONL); - reads it from stdin as it is produced
    --public <dir>        every src in the list resolves under it
    --out <file.mp4>      H.264 + AAC, as the Remotion path encodes
    --png-dir <dir>       frame-<composition frame, 6 digits>.png for each frame (stills, parity checks)
    --scale <k>           output size = layout size × renderScale × k (0.5 for --fast; 1/renderScale for a still)
    --crf <n>             x264 quality (14, as Studio's full renders)
    --encoder x264|vt|lossless   vt is VideoToolbox (fast, larger, not what Remotion writes); lossless for comparisons
    --backend auto|metal|cpu
    --decode ffmpeg|vt    vt: VideoToolbox for the streams it decodes exactly (Metal only); ffmpeg is the default
    --fonts <dir>         Studio's bundled fonts (src/renderer/fonts): the header's `studio:` files
    --no-audio            video only
    --stats <file.json>   where the time went

## How it works

    composition.json ──evaluate()──▶ draw list ──▶ studio-render ──▶ ffmpeg (x264 + AAC) ──▶ mp4
       (TypeScript: src/compositor)                 │  ▲
                                                    ▼  │ raw frames, with their timestamps
                                              ffmpeg decoders (one per run of a source)

All of the composition's meaning stays in TypeScript: `evaluate()` (src/compositor) turns a composition and a time
into a flat list of ops in layout pixels, already eased, cropped and ordered. The renderer knows nothing about
components. The contract is `src/compositor/types.ts`; `src/drawlist.rs` is its mirror. An op is a picture (a
source frame or a still image, cropped into a rounded rect, with opacity, blend, border, shadow, rotation, grade
and blur), a fill (a flat rounded rect), or a caption page (text the renderer lays out, because that needs the
font).

- `lib.rs`: the modules below, shared by the export (`main.rs`) and the preview (`bin/studio-preview/`).
- `main.rs`: the CLI and the frame loop. The list is read a frame at a time, so it can be piped.
- `drawlist.rs`: the ops.
- `decode.rs`: source frames. One ffmpeg per run of a source ("track"), raw planar YUV on a pipe, each frame with
  its timestamp. A frame is asked for by time; a track that is already near it is advanced, otherwise one is
  started at the time. Tracks nobody has read for 45 frames are closed.
- `vt/`: `--decode vt`. ffmpeg still demuxes (`-c copy` to a pipe); a `VTDecompressionSession` decodes, and the
  frame's IOSurface planes are wrapped as Metal textures Skia draws from, with no copy. Offered H.264 8-bit, HEVC
  8- and 10-bit and VP9 without alpha; H.264 above 8 bits (VideoToolbox decodes it wrongly, silently) and alpha
  stay with ffmpeg (`vt::gate`). 10-bit frames are cut to 8 bits by a pass on the GPU, as `decode::narrow` does.
- `gpu.rs`: the surface. On Metal the YUV planes are uploaded as they are and converted in the shader with the
  file's own matrix and range; on the CPU they are converted the same way (bilinear chroma, rounded) before they
  are drawn. The CPU backend records each frame's ops and rasterises several frames at once, one thread each;
  frames reach the encoder in order, a few frames after they are drawn.
- `needs.rs`: what each op needs before it is drawn (a still read once, or a video frame at a time, for its picture
  and its matte). The export's decode demands and the preview's decoders both come from it.
- `draw.rs`: the ops, drawn back to front.
- `smear.rs`, `zoomblur.rs`: a whip's or zoom's smear over the video layer, and the zoom (radial) blur shader a zoom
  and a camera punch share (`shaders/zoom_blur.sksl`, a runtime-shader image filter over one layer).
- `text.rs`: caption layout and drawing.
- `fonts.rs`: the header's font files and fallback chain.
- `encode.rs`: BGRA frames to ffmpeg, which also mixes the sound: each audio entry is one input, trimmed, delayed
  and gained, summed without normalising.

## Matching Remotion

What had to be done a particular way for the frames to match. Each is something Chrome or Remotion does that a
renderer would not do by default.

- **Which frame.** Remotion shows the source frame on screen about a millisecond after the time asked for:
  frame = floor((t + 1 ms) × fps). And it goes by the file's timestamps, not by counting frames, which matters
  for recordings that are not quite constant-rate (several head recordings average 29.967 fps under a nominal
  29.97, and some captures start at 0.033 s). So the renderer picks by `srcTimeMs` against each frame's real
  timestamp; `srcFrame` in the list is advisory.
- **Colour.** No colour management: values are composited as encoded. Each file is converted with its own matrix
  and range (BT.601 when tagged so, or untagged and under 720 lines; otherwise BT.709). 10-bit sources are
  truncated to 8, not rounded. The output is limited-range BT.709 (`yuv420p`, tagged bt709 for matrix, primaries
  and transfer, range tv), what phones and players expect of an HD file. Before 2026-12 it was full-range BT.601
  (`yuvj420p`), as Remotion's is; `--changed` renders such an output in full once (`picture` in `output.built.json`).
- **Grade.** The grade's result is floored, not rounded (a half-level bias in the colour matrix).
- **Scaling.** Bilinear, with mipmaps when a picture is drawn under 0.6 of its size. Destinations keep their
  fractions (no snapping to pixels) with one exception: a picture drawn at exactly its own size is moved to whole
  pixels, as the browser does. Without that, a 1920 px recording in a 1917.4 px region is a quarter-pixel soft
  everywhere.
- **Edges.** A crop's edge samples the source's neighbouring pixels (the browser clips a larger element), and
  rounded corners are anti-aliased clips.
- **Blur.** Motion blur is a Gaussian on the finished layer; ops in one blur group are blurred together. A
  content blur reads beyond the box so the box's edge stays sharp.
- **Shadow and border.** The border is a ring outside the picture; the shadow is cast by the border box and
  painted only outside it.
- **Fonts.** Only the files the header lists (`fonts`, `fontFallback`; `src/fonts.rs`, docs/fonts.md), each
  loaded when first needed: `studio:<file>` from `--fonts`, any other path under `--public`. A character the
  caption's face lacks is looked for along the fallback chain (Studio's default: the bundled Noto Color Emoji, as
  sbix so that CoreText draws it), never in the system's fonts. A header with no `fonts` is from an older Studio:
  the Montserrat files in `--fonts` and the system's fallback, as before. The code pill's face is the first family
  of the component's stack the list has (the bundled JetBrains Mono) at the caption's weight.
- **Captions.** The caption family (Montserrat) from the header's fonts, shaped with HarfBuzz (kerning on). The size comes from fitting the
  longest word at the regular weight, as `fitText` measures it; tokens are unbreakable boxes joined by spaces,
  wrapped greedily and centred; ascent and descent are rounded and the half-leading floored, as Blink does. The
  stroke is painted under the fill. CSS transitions are shown finished. A character Montserrat lacks (an emoji)
  is drawn in the fallback chain's face, in its own colours and without the stroke.
- **Opacity on a group.** Consecutive ops that name the same layer are drawn into one transparent layer, which
  is then put down at the layer's opacity (CSS opacity on a container), so overlapping cards fade as one.
- **Encode.** libx264 CRF 14, preset medium, 90 kHz track timescale, faststart; AAC 320k at 48 kHz stereo, with
  the encoder's priming skipped by an edit list, so sound starts at 0 as in Remotion's files.
- **Stills.** At layout size whatever the renderScale, as Remotion's stills are.

## Preview

`studio-preview` is the same drawing code in a window: `motion preview <project> --engine=native` (or
`STUDIO_ENGINE=native`) compiles the project, evaluates every frame of the composition to a draw list against the
proxies the preview reads (`out/preview.drawlist.jsonl`), and opens it. It plays in real time with the sound,
scrubs, and follows edits: when `script.md` or the deck changes it recompiles and updates the list, and the window
takes the new frames in where it is, playing or not.

    motion preview <project> --engine=native [--preview-proxy] [--scale 0.5] [--width 800]
    studio-preview --drawlist <list> --public <dir> --dump-frames <a,b,c> --png-dir <dir>   (no window)

    space          play / pause (or click the picture)
    ← →            a frame;  shift ← →  a second;  home / end
    the bar        click or drag to scrub (short grains of sound follow the hand)
    y  or  ⌘C      copy "frame 4512 · 2:30.400 · 00:02:30:12" to the clipboard
    c              comment on this frame: type, enter saves, esc cancels
    q, esc, ⌘W     quit

The readout shows the frame number, the time, the timecode, the deck's slide or step and the script's words at the
playhead (the word being said in brackets), and what the compile is doing.

- **The clock is the sound.** The composition's sound is mixed once by ffmpeg with the export's filter graph
  (`encode::audio_graph`) and played through CoreAudio; the frame shown is the one for the sample being heard.
  When drawing falls behind, frames are dropped and the sound goes on. When a frame due is not *decoded*, the
  player never draws a neighbouring picture in its place: it **buffers**, as a video site does: the sound pauses, the
  picture dims under a turning amber mark that says what it waits for (`buffering: decoding 900 … (7 of 12 frames
  ready, 0.3 s)`), and play goes on by itself once 12 frames from there are ready. Play also starts that way when
  the frames ahead are not ready. Paused, a frame not decoded yet is marked on the picture itself ("not this frame
  yet") while a neighbour stands in.
- **A ring of finished frames** (`src/bin/studio-preview/ring.rs`). While playing, the event loop draws each frame
  and the window round it ahead of the clock into one of 8 window-size textures (267 ms at 30 fps), and a presenter
  thread copies each into the layer's drawable when its time comes and asks for it at a refresh
  (`presentDrawable:atTime:`): the last frame's refresh plus its share (4 at 30 fps on 120 Hz), so the cadence
  stays even although the sound clock's estimate steps with each audio buffer (it is smoothed; the presenter
  follows the clock again only when it drifts 3/4 of a refresh). A stall of the event loop or a slow frame shorter
  than the ring is absorbed. With a second preview playing on the same GPU, 894 of 896 frames stayed exactly 4
  refreshes (873 of 898 without the ring, with holds up to 95 ms, Glass). `STUDIO_PREVIEW_RING=0` presents from
  the event loop as before. Paused, scrubbing and buffering draw straight to the window. The presenter thread runs
  at user-interactive priority, ahead of the decoders' threads.
- **A render cache** (`src/bin/studio-preview/cache.rs`, `--cache on|off`, on by default). A worker renders the
  composition a second at a time with `studio-render` itself (the export's renderer and the original sources, not
  the proxies) at background priority (`taskpolicy -b`), into `<out-dir>/preview-cache/<hash>.mp4` (H.264 from the
  hardware encoder, at the preview's size). It starts at the playhead (two seconds ahead of it while playing), goes on
  to the end and wraps, playing or paused. A segment's name hashes everything its pixels come from: the list's
  header, its frames' lines, the size and modified time of every file they read, the scale and the studio-render
  binary. So an edit renders again only the seconds it touched: a two-frame patch renders one second (1.2 s) and keeps
  the other 86 of the short. The player draws a rendered second from its file: its frames become one picture
  filling the frame, decoded like any source, for the playhead's second, the one before and the 6 after (a decoder
  each). Every other frame is drawn live as before, so nothing waits on the cache. The timeline's top edge is the
  render bar, as Resolve's: blue rendered, dark red not yet, light blue rendering now. The readout says `rendered
  N/M s (rendering m:ss)`. A 1-second segment renders in about 0.7 s at background priority on the M5 Pro, so a cold
  short is cached about as fast as it plays. Playing the whole short from the cache: Glass stale 0, held 0, skipped 0,
  the player's own GPU 5% (7% live). Files past 4 GB are removed, oldest first, at startup (never the list's own).
  A second studio-render fails on is drawn live, marked red, and tried again (up to 3 times) once the rest is
  rendered. Test hooks: `STUDIO_PREVIEW_SLOW_DRAW=<ms>` makes each frame drawn live take a random 0–2× that long
  (heavy frames: with 40, live drawing drops 200 of 900 frames; from the cache, none);
  `STUDIO_PREVIEW_CACHE_CHAOS=<percent>` kills that share of segment renders part way and starts each 0–2 s late.
  Measured limits: a rehash (each patch, on the event loop) is 4 ms for the 87 s short and 161 ms for an hour; at
  `--scale 2` (2160×3840) a segment takes 1.4 s, so a cold cache falls behind playback there and live drawing
  covers.
- **The state, at a glance.** The readout starts with a dot and a word: green PLAYING (in real time), red PLAYING
  (dropping frames, for a second after a drop), amber BUFFERING, grey PAUSED; then the playhead and how many
  seconds from it are ready (decoded in a row). The timeline shows the same ready stretch, lighter, from the
  playhead on. `STUDIO_PREVIEW_SLOW_DECODE=<ms>` slows each decoded frame, to see a stall on purpose.
- **Decoding is in the process** (`csrc/previewdec.c`, libavcodec; linked into `studio-preview` only, so it needs
  ffmpeg's libraries and `pkg-config` to build). A process per seek, as the export reads, is too slow to scrub. A
  decoder thread per source keeps the frames around the playhead and reads ahead while playing; frames are picked
  by their timestamps exactly as `decode.rs` picks them.
- **The same pipeline.** The draw list is evaluated with the export's context (`src/render/draw-context.ts`:
  `prepareDraw` shapes the text and makes what the quality asks for, `drawListContext` loads sources, mouth tracks
  and person mattes), and each op's inputs, a still or a video frame for its picture and its matte, come from the
  export's own `needs::op_needs` (`src/needs.rs`), which the window's decoders, read-ahead, cache checks and frame
  images all ask. Each frame is drawn by `draw::Renderer::compose` at the composition's size (1080p), then scaled
  into the window. So a frame the export draws, the preview draws: `tests/preview-parity.test.ts` holds the two
  draw lists to each other frame for frame on a camera move with depth.
- **Heavy card layers are drawn ahead** (`src/bin/studio-preview/ahead.rs`). A photo card's entrance is a dozen
  motion samples, each an opacity layer of blurred stills (the plate, its depth slices, the photo cut out over
  them): some 80 full-frame blurs a frame, 15-40 ms of GPU with the GPU to itself and far more when other apps use
  it, so drawn as each frame comes up the GPU fell behind and the picture held for up to a second while the sound
  went on. Such a run of ops needs no video, so the window draws it before it is due, onto a clear frame-size
  texture, one motion sample per pass and a pass only once the GPU has finished the last (while paused, and in the
  time to spare between frames while playing), keeps it for every later showing (`STUDIO_PREVIEW_AHEAD_MB`, 768 MB
  by default; a card is a few frames of 8 MB), and `Renderer::compose_with` lays it over the frame's video ops. A
  patch drops only the runs of the frames it changed (all of them when a still's file changed).
  Drawn apart, the run's faint samples blend on a clear 8-bit frame rather than over the picture: up to 6/255 from
  drawing in place in an entrance's first frames (about 1 on average), the same elsewhere. `STUDIO_PREVIEW_AHEAD=0`
  draws every frame in place. The export is unchanged (`compose` is `compose_with` with nothing drawn ahead).
- **Telling the video from the machine.** Each play run's stderr line counts frames dropped (not drawn in time)
  and frames *late on screen* (with the ring: shown more than half a refresh later than the run's usual, by the
  drawable's `presentedTime`, or never: a refresh missed; without it, more than a frame and a half after the frame
  was due), with the GPU utilization seen during
  the run and this player's share of it (IOAccelerator's `Device Utilization %` and the process's own
  `accumulatedGPUTime`, sampled once a second, no root). `stats` JSON carries the same (`screen`, `gpu`, `ahead`; `screen.cadence` counts the refreshes between
  consecutive frames by `presentedTime`, the exact measure of an even picture). A
  hidden window's frames are never shown, so they are not counted. In the window, each second of the run with frames
  dropped or late on screen is marked red along the bottom edge (by the composition's seconds, under the bar), and
  the latest is said over the picture with its likely cause (`dropped 7 (drawing)`, `late on screen 12 (GPU 99%,
  other apps)`); an amber `GPU busy (other apps)` badge shows while the GPU is over 85% busy and this player's share
  is under 25%, before anything drops. `STUDIO_PREVIEW_TRACE=1` logs each slow frame, each wait for a drawable, each
  frame late on screen and each long gap in the event loop. `--on-top` keeps the window above other apps' (with
  `--no-focus`: on screen without taking the keyboard).
- **What reached the screen** is measured from outside by `scripts/glass` (README there): `--stamp` draws each
  frame's number as a code Glass reads off the screen, and its report counts the cadence, held, skipped and stale
  frames against the same frames drawn by `--dump-frames`. `just bench --only preview-screen` fails on any stale or
  held frame.
- **What the preview leaves out**, all of it (`QUALITY` in `src/render/draw-context.ts`): it reads the 1080p proxy
  where a full render reads the recording, and draws the person matte compile made (`.accurate` on Apple silicon, else `.balanced`) where a render
  under `STUDIO_MATTE_FINAL=accurate` makes a sharper one first. In the window, `--scale` draws at a fraction of the
  size and `--preview-proxy` decodes a half-size copy. Nothing else differs: the planes of a camera move, its depth
  of field and its motion blur are drawn as rendered.
- **Checking it.** `studio-preview --drawlist <list> --public <dir> --dump-frames 99,348,900 --png-dir <dir>` draws
  those frames as the window would, with no window, waiting for each frame's pictures, and saves them as
  `frame-NNNNNN.png`, the names `studio-render --png-dir` writes, so the two can be diffed. On the pulumi camera demo
  (cam-moves, cam-exits, 15 frames across every move) the preview's frames equal `studio still`'s exactly.
- **An edit re-evaluates only what it changed** (`src/render/preview-list.ts`). The list stays in memory between
  compiles. The old and new compositions are diffed: entry by entry and by index, because an op names its entry's
  index; a continuous video layer frame by frame, by the run and segment each frame draws; a caption phrase page by
  page. Only those frames are evaluated again, and only the lines that came out different go to the window, as
  `preview.drawlist.patch.jsonl` (a `{"patch": {"base", "gen"}}` line and the frames). The window replaces those
  frames in place without stopping, keeps its decoders, uploads and stills, and warms only the new frames. The whole
  list is still written after each patch, carrying its `gen`, so the file is always what a full evaluation gives; a
  window that missed a patch reads it. Anything outside the layers (theme, fonts, size, duration, a layer's
  settings, the layers' order), a source's size or a mouth track evaluates everything again. `tests/preview-list.test.ts`
  holds the incremental list to a full evaluation, frame for frame, across a sequence of edits.
- **Sources are probed once** per file version, in the preview's process; the compile's own ffprobes are kept the
  same way for its recompiles (`src/lib/ffprobe-memo.ts`). A compile marks the cached proxies and pre-cut sound it
  uses by their access time, not their modification time, so a recompile no longer looks like a new file to the
  window (it used to reopen every decoder and drop what they held, a stall of seconds under load).
- **`--preview-proxy`** makes, once per recording, a half-size 8-bit copy with a keyframe every 6 frames
  (`src/render/preview-proxy.ts`), and decodes it in place of the recording, with the composition's crops scaled
  to it. Its picture is softer, not different. It is only for scrubbing: nothing a render reads changes. Its cost,
  measured on delivery-short's 17-minute recording (Dec 2026, i9 laptop at load 200+): 3.3 min to build, 203 MB,
  and no gain in seek time (163 ms random seek p50 either way, the recording's own seek 77 ms either way). The
  1080p proxy already has a keyframe every 6 frames; what a seek waits on is the deck's VP9 over pass and the draw.
  It pays off only where decoding the 1080p proxy is what a seek waits on (a slower machine).

Measured on delivery-short (1080×1920, 112 s, captions, PiP, deck with an over pass) on the i9 laptop at load
average 110–290, Dec 2026: playback 28.6–29.0 fps of 30 with 28–34 frames dropped in 25–30 s and no stall; the
frame on screen is the one for the sound being heard 91% of the time (clock into the shown frame p50 13–19 ms,
p95 42–47 ms); a random seek shows its frame in 164–181 ms (p50), a drag in 183–215 ms, a cached step in
15–17 ms.

A save of the script to the new frame on screen, while playing (delivery-short, Dec 12 2026, same laptop, load
average 7–60; the window's `--script` stats, `reload.shownAt`, against the time of the save):

| edit | before | after |
|---|---|---|
| one cue (`sync 5.66` → `5.9` on a shot: 52 frames change, 1499 evaluated) | 10.6 s | 2.0 s |
| the captions' size (`font=58` → `64`: 3315 of 3365 frames change) | 10.5 s | 2.3 s |

Before, a save was a compile (~5 s), the whole list (3.5 s, most of it probing the 17 sources with ffprobe) and a reload
that showed the first exact frame 1.7–1.8 s after the window saw the list, 1.5 s of it reopening every decoder (the
compile had touched the proxies' mtimes). After, the recompile in the preview's process takes 1.5 s, the patch 140–290
ms (probe 0, diff 5 ms, evaluate 110–250 ms, write 20–33 ms), and the window swaps it in 13–16 ms and shows the frame
20–200 ms later, with no frame dropped. At load 30–130 the same edits took 14–31 s before and 2.0–4.0 s after. The first
recompile of a session is 3–5 s: its ffprobes are not kept yet. What is left of the recompile is mostly the Descript
check (1.2 s of 1.4 s: `descript sync-edits` asks Descript whether the cut changed, a process and a round trip).

### Frame comments

`c` appends one line to `<out>/preview-comments.jsonl` (the script's out dir: `.studio/<script>/out` in a
new-layout project) and saves the frame, as drawn at the composition's size, beside it:

    {"frame": 4512, "time": "2:30.400", "timecode": "00:02:30:12", "tMs": 150400,
     "note": "the PiP covers the diagram's label",
     "png": "preview-comments/f004512-1797118802123.png",
     "words": "… worked on this [data] migration system …", "cue": "slide intro:2",
     "exact": true, "drawlist": "<the list's path>", "at": "2026-12-12T15:40:02Z"}

- `frame` is the composition frame (30 fps; `motion clip <frame>-<frame>` and `motion still <time>` take it), `time`
  and `tMs` the composition time, `timecode` HH:MM:SS:FF.
- `png` is relative to the out dir.
- `words` are the script's words around the playhead from `timeline.json`, with the word being said in brackets
  (or a `|` between two words); `cue` is the last deck slide or step before it. Either may be empty.
- `exact` is false when a picture in the frame had not finished decoding when it was saved (it then shows a
  neighbouring frame).

## Known gaps

See the parity doc for the measured list. In short: Remotion-only overlays (cards, panels, title pills and other
DOM components) have no ops. `evaluate()` reports them under `unsupported` in the list's header; a default render
that would show one goes to Remotion, and `--engine=native` leaves them out of the frame, naming them.

## Environment

- `STUDIO_RENDER_GPU=low`: the integrated GPU instead of the discrete one.
- `STUDIO_RENDER_GPU_CACHE_MB=<n>`: Skia's GPU texture budget (default 1024). Under what a frame's stills and
  videos take, the stills are decoded again every frame.
- `STUDIO_RENDER_THREADS=<n>`: the CPU backend's threads (default: the cores, up to 16). 1 draws frames one at a
  time; the pixels are the same either way.
- `STUDIO_RENDER_NO_SNAP=1`: no whole-pixel snapping of unscaled pictures (to measure what it does).
