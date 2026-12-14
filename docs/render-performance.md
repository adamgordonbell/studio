# Render Performance

Where a command's time goes, what the numbers are, and why each setting is what it is. How the pipeline reads video, proxies and grades: [architecture.md](architecture.md). Laptop numbers are an M3 Pro (12 cores) unless a section says otherwise. The same benchmark on each machine, run by `just bench`: [performance-baselines.md](performance-baselines.md).

## Where a command's time goes: `STUDIO_TRACE`

`STUDIO_TRACE=1 just motion <command> …` times every stage and every subprocess of that one command (`src/lib/trace.ts`). At exit it prints the slow spans as a tree (`$` marks a subprocess, "own" is time no child accounts for) and writes Chrome trace events to `~/.studio-cache/traces/`, which https://ui.perfetto.dev or speedscope.app draw as a flame chart. `STUDIO_TRACE=<file>` names the file. Subprocesses are timed by wrapping `node:child_process`, so a new `execSync` shows up unmarked; stages are marked with `span()`.

A quick end-to-end check: a short one-camera project into an empty cache, five seconds of frames.

```bash
STUDIO_CACHE=/tmp/trace-cache STUDIO_TRACE=1 studio clip 0-150 <script>
```

Run it again for the warm path. `STUDIO_CACHE` also re-points the project's `.studio` link at that cache: run one ordinary compile afterwards to point it back, or a later render looks for its files in a folder that may be gone. For a cut, `STUDIO_SCRIPT=morph STUDIO_DESCRIPT_SYNC=0 … compile morph`.

What it does not see: time inside a subprocess (a sharded render is one span; for ffmpeg use `samply record ffmpeg …`, for the TypeScript `node --cpu-prof --import tsx src/cli.ts …`), and work Remotion does inside this process (`still` shows as the command's own time).

## The native engine

A render draws with the native renderer unless told `--engine=remotion` ([architecture.md § Render](architecture.md#render)). The command's own steps are the same for both engines (sync, face bounds, deck capture, graphics, pre-cut sound, the composition, input hashing, the encode's settings); what changes is the drawing. `STUDIO_TRACE` shows it as two spans, `draw list` (`evaluate()` for every frame, written to a JSONL file beside the output) and `studio-render` (decode, draw, encode). `studio-render --stats <file.json>` breaks the second down.

Measured so far, all in [native-renderer-parity.md § Full renders](native-renderer-parity.md#full-renders), on a machine shared with other heavy jobs (load average over 100), so the speeds are a floor:

| Render | Native | Remotion |
|---|---|---|
| kubecon-promo, 992 frames, the render call alone | 46 s (22 fps) | 585 s |
| temporal-video `temporal-frame`, 14,981 frames, `studio render`, cold cache | 32 min 39 s in all, 26 min 23 s of it drawing (9.5 fps) | not run |
| pulumi-delivery-as-code `full`, 5,299 frames, `studio render`, cold cache | 13 min 45 s in all, 11 min 6 s drawing (8.0 fps) | not run |
| `--changed` after editing one shot of `temporal-frame` | 516 frames with the keyframe margins, 69 s, spliced by copy | |

At CRF 14 a native render's video comes out at a lower bitrate than Remotion's on the same composition (9.4 against 11.4 Mb/s on kubecon-promo): the same x264 settings on slightly different pixels. The sections below that name `<Video>`, `<OffthreadVideo>`, Chrome or Remotion's compositor are about the Remotion engine, which the preview, `--engine=remotion`, a fallback render and the render box use.

## Reading the recordings

The Remotion renderer plays video with `<Video>` from `@remotion/media` (WebCodecs, in the page, with no whole-file copy); the render box uses `<OffthreadVideo>` (`REMOTION_OFFTHREAD_VIDEO=1`, below). A full render reads each recording; preview, stills, clips and `--fast` read a 1080p proxy where one exists. Measured Nov 25 2026 on 4K h264 camera files (30 Mbps, a keyframe every 4 s) unless a row says otherwise:

| What | Result |
|---|---|
| Preview, 45 s across 4 cuts, raw 4K or 1080p proxy, cold or warm | no stalls (`<OffthreadVideo>` stalled up to 5.4 s at a cut, cold) |
| Single cold frame (still, filmstrip, `explain`) | 1.1–1.2 s from raw 4K; 1.0–1.3 s from a proxy (`<OffthreadVideo>` on raw 4K: 3.4–4.3 s) |
| 40 s render, 4 cuts, from the 1080p proxy | 49 s |
| 40 s render, 4 cuts, from the raw 4K recording | 93 s: a proxy roughly halves a fast render |
| 68-minute 30 Mbps file; 136-minute Riverside file (keyframe every 5 s) | preview no stalls; length and bitrate do not matter |
| Keyframe every 10 s | preview no stalls; stills up to 1.9 s |
| Keyframe every 20 s | preview: four 0.3–0.4 s hitches in 90 s, each at a cut 12 s or more past a keyframe; stills up to 2.5 s |

**Keyframe spacing is the limit, not length or bitrate.** The decoder decodes from the keyframe to the cut, and the tag starts on that about a second before the playhead arrives; cuts landing up to ~12 s past a keyframe were clean. Camera files have a keyframe every 4 s and Riverside's every 5 s. That is why a recording with keyframes more than 10 s apart gets a proxy at its own size (`PROXY_KEY_GAP_S`), and one over 1080p gets a 1080p proxy (`PROXY_SHORT_EDGE`).

**The full-quality render.** From a 4K take on the laptop: about 1.8× real time for a 1080p output and about 4.9× for a 4K output. A 4K HEVC recording is slower: `<Video>` cannot decode HEVC in a render and falls back to `<OffthreadVideo>` (`morph`, 40 s: 88 s from the recording against 37 s from its proxy). Re-encode an HEVC take to h264 if it comes up.

**Picture.** Fine detail kept on a 4K 30 Mbps desk take's full frame, punch-in and slow zoom (`scripts/quality-bench.py --fixture <project>`, against the same render with the lossy steps taken out): 96 / 95 / 95%. The final encode is x264 crf 14 with either engine (18, Remotion's default, for `--fast`), except a native render on Apple silicon, which encodes with VideoToolbox (`h264_videotoolbox` at w × h × 6 bit/s, a keyframe every 0.4 s): on an M5 Pro a 4K render 22 → 15 s and a `--range` splice 11 → 4 s, SSIM 0.994 / PSNR 51.7 dB against the x264 render, the file ~45% larger at 4K. `STUDIO_ENCODER=x264` puts x264 back. Run the bench after changing an encode setting.

**Grade.** The grade filter (`feComponentTransfer`) costs about 15% on a full-quality render from a 4K recording (10 s: 13.8 → 15.9 s) and 0.6 s per 10 s of `--fast`.

**Sound.** A cut recording's sound is one pre-cut WAV, built in about a second: pieces of the recording's sound would each start on an output frame, up to 17 ms from where Descript cut.

**Lip sync.** The shift is applied at render by handing the tag a fractional start: matched a baked-in shift at 10 of 10 frames (47–59 dB). Rounded to a whole output frame, 2 of the 10 differed (a 29.97 fps camera under a 30 fps output).

### The proxy itself

The whole recording at 1080 short edge, `-g 6`, `-fps_mode passthrough`, x264 `-preset veryfast` crf 18 (`src/compiler/proxies.ts`). The encoder settings, timed on a 60 s 4K h264 take:

| | Time | Size | SSIM against the source at 1080 |
|---|---|---|---|
| decode + scale only | 2.5 s | | |
| x264 default preset | 10.2 s | 47 MB | 0.9951 |
| **x264 `-preset veryfast`** | **6.1 s** | 47 MB | 0.9947 |
| x264 `superfast` | 4.6 s | 81 MB | 0.9953 |
| x264 `ultrafast` | 3.6 s | 112 MB | |
| `h264_videotoolbox -q 65 -prio_speed 1` | 7.0 s | 20 MB | 0.9896 |

The faster presets double the file, which is what made a `-g 1` proxy slower to render (below); the hardware encoder is slower than `veryfast` and worse. What is left is decode and scale, so the next step for a long recording is building the proxy in pieces by time range, not a faster encoder.

A keyframe on every frame (`-g 1`) was slower than `-g 6` (131 s against 122 s for the same render) and 111 MB against 46 MB: with `-g 6` a seek decodes at most 5 frames. No other spacing was tried.

A recording's content hash names its proxy and its pre-cut sound; it is remembered by mtime and size (`out/proxies/source-hashes.json`), since hashing a 5 GB recording took ~10 s per command.

## What a command costs before it renders

- **The renderer's bundle is built once** (`src/render/bundle.ts`) into `~/.studio-cache/bundles/<key>/`, keyed by a hash of `src/`, `package-lock.json` and `remotion.config.ts`, with a copy per project whose `public` links to the project. A one-frame `remotion render` is 1.0 s from it, against 3.0 s bundling each time. An edit under `src/` is a new bundle (3 s, once); bundles unused for a week go when a new one is built. `STUDIO_BUNDLE_CACHE=0` bundles each time.
- **tsx and Remotion are started directly**, not through `npx`, and heavy imports are made where they are used: `explain` 0.19 s, `compile` 0.26 s, `still` 1.00 s on a 60 s one-camera script. It is a fixed cost per command.
- **The Descript check.** A project that follows a Descript composition runs `descript sync-edits` before every command (`syncFromDescript`): 0.45–0.5 s with the cut unchanged, most of an `explain` or `compile`. `STUDIO_DESCRIPT_SYNC=0` skips it.

## Partial renders

`render --range s-e` re-renders one time range and splices it into the previous output; `--changed` works the ranges out by diffing `output.built.json` against the current build (`src/changed.ts`). Windows closer than 3 s merge, each widens to the old output's keyframes (x264's default GOP, ~8 s, in either engine), and the rest of the video is stream-copied with only the audio re-encoded; a frame-count or cadence mismatch falls back to a full encode. A range render reads what the output it splices into was rendered from (recordings or proxies). On a 9½-minute video: re-anchoring one click took 67 s end to end (deck reassembly ~22 s, Remotion ~20 s, splice ~10 s); `--changed` with nothing to do takes 1.3 s. Details and limits: [deck-spec.md § Range renders](deck-spec.md#range-renders).

## AAC priming

Remotion's AAC starts with 2048 samples of encoder priming, and since 4.0.545 its MP4s carry the edit list that skips them (`@remotion/renderer` `aac-priming.js`). Studio does not remux the audio. If a Remotion upgrade changes this, `just motion avsync` shows it: a render whose audio sits 42.7 ms off the source at every point is a priming problem. `ffprobe -v trace <file> 2>&1 | grep 'edit list'` shows the skip on stream 1.

## Motion blur

The moving transitions (push/slide switches, PiP entrance/exit, panel slide-ins, a `<Hole>` morph) are blurred along their direction of travel with an SVG `feGaussianBlur` through CSS `filter` (`src/renderer/motion-blur.tsx`), only on frames where something moves. It adds about 30 ms per moving frame (≈0.3 s per 300 ms switch) and nothing to still frames. `@remotion/motion-blur` (10 samples) cost ~0.4 s per moving frame and sat ~0.7 frame ahead of the unblurred timing; it is not used.

## The render box

A 96-core `c7i.24xlarge` (`render-box/`). The settings and why, from measurements made while the box read 1080p and 2160p proxies (Nov 17–18 2026); its speed reading the recordings is being measured again ([render-box/README.md](../render-box/README.md), Known gaps).

| Setting | Why |
|---|---|
| Remotion's temp dir in RAM (`TMPDIR=/dev/shm/...`) | every rendered frame is written there; at 4K the gp3 volume sat at its 125 MB/s cap. A 20 s slice: 315 s → 70 s |
| 8 processes × 8 tabs (`STUDIO_RENDER_SHARDS`, `STUDIO_RENDER_CONCURRENCY`) | one Remotion process tops out on one thread (the encoder's colour conversion) while the box sits ~88% idle. A 60 s 4K slice: 1 × 32 155 s, 2 × 16 101 s, 4 × 16 76 s, 8 × 8 74 s, 12 × 6 75 s. Joined output against one process: 54 dB, same frame count |
| `REMOTION_OFFTHREAD_VIDEO=1` | `<Video>` decodes in every tab, in software on a box with no GPU: 529 s against 65 s for the same slice |
| Each shard's frame cache = an equal part of 40% of RAM (`shardCacheBytes`) | on a 39-minute render, 8 processes at 16 GB each reached 150 of 185 GB |

Sharded renders (`STUDIO_RENDER_SHARDS=N`, `src/render/remotion.ts`) render N muted frame ranges plus one audio-only (WAV) render in parallel, each on its own server port, stream-copy the pieces together and encode the audio once with ffmpeg. Both settings default off on the laptop, which has no idle cores to split across. Frame rendering stays linear on a long video (~22 frames/s per process over 39 minutes); the serial stages there are face bounds (~4 min for 39 minutes, one process) and the AAC encode of the whole audio (~1.5 min).

### Remotion's compositor

`<OffthreadVideo>` (the box, and `<Video>`'s fallback for HEVC) decodes through Remotion's Rust compositor (`packages/compositor/` in the Remotion repo): a long-lived process with an LRU frame cache that routes each request to the thread whose last decode is within 5 s of it, and seeks only for a frame behind its position or more than a second ahead. Unpatched, it downloads the whole source file from the render's own server into its temp folder once per render process, before the first frame of it (`downloadAsset` in `@remotion/renderer`); Studio patches that out (below). A 4K recording with keyframes seconds apart is its slow case: 552 s for a 60 s clip in February, against 308 s from a 4K copy with a keyframe every 6 frames and 43 s from a 1080p one. That is the case to watch on the box.


#### One copy of each recording per process: patched out

`patches/@remotion+renderer+<version>.patch` (applied by `patch-package` on `npm install`) makes `downloadAsset` hand the compositor the file itself when the page asks for one from the render's public folder, which Studio names in `STUDIO_PUBLIC_DIR` (`src/render/remotion.ts`). Anything else still downloads as before. Without it, a long recording on a sharded render costs one full copy per process before any frame of it renders, in `/dev/shm` on the box. A 46-minute 4K recording (13.9 GB, H.264) copied 26 GB in the first 35 s at 2 processes; at 6 processes the six copies stalled at 20 GB between them, every tab's first frame hit the 120 s `delayRender` timeout, and the render failed. That was the "many processes stall on a long 4K recording" seen on the box (a 40 GB re-encode stalled the same way). Remotion knows the full download (issue #2561) and points to `@remotion/media`'s `<Video>`, which reads by range, instead of changing `<OffthreadVideo>`; the patch has to be re-checked when Remotion is upgraded.

The same 60 s slice of that recording at 4K on an m7i.12xlarge (48 vCPU), `--range`, each run from cold, whole command / Remotion's part:

| processes × tabs | unpatched | patched |
|---|---|---|
| 2 × 16 | 338 s / 257 s | |
| 4 × 12 | 261 s / 183 s | 220 s / 142 s |
| 6 × 8 | fails (stall) | 234 s / 133 s |
| 8 × 8 | | 208 s / 130 s |

Each run spends about 80 s outside Remotion, whatever the setting, almost none of it compile (1.5 s, cached): it is the cost of `--range` on a long video, copying the previous output (17 s), re-encoding its audio (17 s) and about 38 s no span accounts for. A full render doesn't pay it. The "8 × 8" runs on a 60 s slice were 6 processes: a shard gets at least 300 frames (`MIN_SHARD_FRAMES`).

Where the time goes inside Remotion, 8 × 8 on a 120 s slice (3,600 frames in 253 s, 14 frames/s, the box 73% busy), CPU by program from `top` every 10 s:

| program | cores | per frame |
|---|---|---|
| Chrome (paint, the grade filter, overlays, screenshot) | 24.4 | ~1.7 CPU-s |
| Remotion's compositor (decoding the camera, deck and overlay) | 4.4 | ~0.3 CPU-s |
| node | 3.2 | ~0.2 CPU-s |
| ffmpeg (the encode) | 2.9 | ~0.2 CPU-s |

The same 14 frames/s as 6 processes: the box is near its limit, and Chrome is 70% of it. Decoding and encoding, the parts any renderer has to do, are about a quarter. A composition that is only videos (the deck, the camera in its hole, the over layer) needs no browser: the native engine draws it without Chrome ([§ The native engine](#the-native-engine)), but the box still renders with Remotion.

## Prep and face detection

**`prep whiten`** (`scripts/grade-whiten.py`) is bound by the hardware HEVC encoder (`hevc_videotoolbox -q 65 -prio_speed 1`, 86 fps at 4K). With `--keep`, frames outside the cut are one encoded black frame copied, each keep is its own cached piece (`OUTPUT.parts/`), and a re-edit encodes only the frames no piece covers: on a 379 s take with 173 s kept, 292 s → 96 s for a first run; a re-edit with 20.5 s new took 17 s. Decode, face landmarks and encode overlap on reader and writer threads. `--no-whiten` on a 10 s preview is 3.6 s against 4.0 s: what is left is the 4K encode.

**The person matte (and the mouth track) in one pass** (`scripts/analyse-onepass.swift`, Apple silicon): the matte alone for the worker and a render's needs, both for a camera with teeth whitening. One hardware decode for both, segmentation and landmarks on two threads at once, the matte encoded by VideoToolbox. On the 33 s 4K kubecon-promo take: 9.6 s, 15 CPU-s and 0.27 GB against 18.5 + 4.7 s, 72 CPU-s and 8.7 GB for `person-matte.swift` and `mouth-track.swift`; `just bench --only matte-mouth` (cold compile, then `analyse`) 15.2–15.9 s against 26.1–26.3 s. The matte alone from the proxy: a camera's whole cut 11.1–11.4 s against 16.2–16.3 s, `just bench --only matte` 6.4–6.8 s against 8.6–8.8 s. What it writes, and where it does not run: [layers.md § One pass](layers.md#one-pass). x264 was the largest CPU cost left (about 16 CPU-s of the 32); VideoToolbox's matte is within 0.07/255 of it.

**Face detection** (`scripts/generate-face-bounds.py`): ffmpeg scales the sampled frames to 640 px, the same code reads a whole file or only a cut's keeps, and spans are read in 60 s pieces a few at a time. 5 minutes of 4K at 5 samples a second: 11.0 s (decoding every frame alone is 7.9 s). Keyframe-only sampling would be 3× faster and would change which frames are sampled.

## Depth

The depth video (`studio analyse --depth`, [layers.md § Depth video](layers.md#depth-video)) and a photo card's depth map on Apple silicon run Depth Anything V2 Small through Core ML. Measured on an M-series Mac, the 33.5 s 4K kubecon take (1005 frames):

| | Wall | Per frame |
|---|---|---|
| Depth video, first run (helper and model compiled before) | 14.0 s, 72 fps | model 11.3 ms; decode, scale, smoothing and the 924 × 520 encode the rest |
| of which measuring the stretch (33 keyframes of the proxy) | about 1 s | |
| Again, nothing new | 0.6 s | |
| Photo card depth map, one 4K still (Core ML) | 0.3 s | |
| The same still by `scripts/depth-map` (Base, torch on the CPU) | 34 s | |

- **The model.** The F16 package on `.cpuAndGPU`: 11.2 ms a frame in the model. `.all` lands on the GPU too (the same 11.2 ms), `.cpuAndNeuralEngine` is 19.2 ms and `.cpuOnly` 46.5 ms (5 s of the take each; `depth-video --units`).
- **Decode.** AVAssetReader (VideoToolbox) and VTPixelTransferSession, 160 MB of memory. Reading the 4K recording itself is about as fast (71 fps): the model is the limit. It reads the proxy when there is one, which also has keyframes to sample.
- **Measuring the stretch** seeks to keyframes only. Seeking to the instant decoded the GOP before it, and the kubecon take's keyframes are 8 s apart: 7.6 s for 33 samples, against 1 s.
- **The encode** is not the limit: libx264 `medium` and `ultrafast` take the same wall time at 924 × 520.

## Dead ends

- **Pre-extracted JPEG frames** (`<Img>` per frame instead of a video tag): no faster (94 s against 96 s). Chrome's paint and screenshot dominate a frame, not the video decode.
- **Partitioned rendering** (`REMOTION_PARTITIONED_RENDERING=true`, each tab a contiguous chunk): no faster (46 s against 43 s). It disables parallel encoding, which costs what the better sequentiality gains.
- **More `<OffthreadVideo>` threads** on the box (16, 32): no change.
- **64 tabs** on the box: slower than 32, with timed-out frames and `ERR_INSUFFICIENT_RESOURCES` at 1024 open files.

## Not built

1. **Frames that are the same as the one before.** A full-screen slide with no camera renders the same picture for seconds; the composition says where nothing moves. Count them in a real video before building anything. (The general form, a frame cache keyed by a hash of each frame's inputs, was weighed and set aside for `--changed`.)
2. **Long recordings: the serial stages.** Face bounds and the proxy split by time range and joined by stream copy (no B-frames, `-copyts`, `inpoint 0`), and the AAC encode overlapped with the frame render.
3. **`ffprobe` again on files that have not changed**, each compile: 0.05–0.1 s on the fixtures. Remember them by mtime and size, as the proxy probe does.
4. **Per-shard times in the trace**, to say whether the pieces of a sharded render are even.
5. **24 fps** for talking-head videos would cut 20% of frames.
6. **The native engine on the render box.** The box renders with Remotion (`STUDIO_ENGINE=remotion` in its job environment): it has no Rust toolchain, and the native renderer has not been tried there. Chrome is 70% of a 4K render's CPU on the box, and the native engine has no Chrome.
