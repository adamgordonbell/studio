# Performance baselines

The same benchmark on each machine Studio runs on, so a new machine, a new Studio or a change to a costly path can
be held against numbers. `just bench` runs a fixed list of named cases on copies of the public examples and prints
each case's time, its key `STUDIO_TRACE` stages and a line describing the machine. Where a command's time goes in
general, and why each setting is what it is: [render-performance.md](render-performance.md).

## Running it

```bash
dvc pull -R examples          # the footage: about 80 MB, one take shared by every example
just bench                    # every case
just bench --quick            # a few minutes: compile cold and warm, a deck capture, the 4K, --fast and --range renders
just bench --only matte,render-4k   # some cases (and the ones they need first)
just bench --list             # the cases
just bench --write            # also fill this machine's column in the table below
```

Each case runs on a copy of an example in a temporary folder outside the repo, with its own `STUDIO_CACHE`, so
"cold" means cold for that case only: the real projects and `~/.studio-cache` are never touched. Cases run one after
another; run it on AC power with nothing else heavy running, and read the load average the JSON records beside each
case. A case whose example, footage or tool is missing is skipped with the reason, not failed. Results go to
`out/bench/<stamp>-<host>.json` (every case, its stages, the machine) with the logs and traces beside it in
`out/bench/<stamp>-<host>/`.

`--write` picks the column by the CPU (an Apple M5, the Intel i9 MacBook Pro); on another machine name it:
`--write --column "render box"`. A new machine gets a new column by hand first. Then commit the doc.

## The cases

| Case | What it measures | Why |
|---|---|---|
| `compile-cold` | kubecon-promo's first compile into an empty cache: the 1080p proxy of the 4K take, the pre-cut sound, the composition. Faces come from the committed sidecar | The cost of opening a project for the first time; the proxy is most of it |
| `compile-warm` | The same compile again, nothing changed | The fixed cost every command pays before it does anything |
| `face-detect` | kubecon-promo compiled with its faces sidecar removed: face detection over the cut (MediaPipe, in `.venv`) | Read the `face bounds` stage; the case includes another proxy |
| `deck-capture` | `vertical/layouts` compiled into an empty cache: the Slidev build and the Playwright capture of a 9:16 deck with `<Behind>` and `<Over>` passes and face boxes (`--face-x/y/w/h`, which capture twice) | The browser half of a deck video. The freeze card is left out of the copy: its plate asks Gemini |
| `deck-capture-16x9` | `slides/slides` into an empty cache: a 16:9 deck as the whole frame, with SceneCam moves | The same for a landscape deck |
| `deck-capture-morph` | `morph/showcase` into an empty cache: holes morphing over screen captures | A deck that is in every checkout |
| `matte` | `motion analyse` on kubecon-promo: the person matte of every kept range | Apple Vision, the slowest per-frame step; on Apple silicon through the one pass (`STUDIO_ANALYSIS=separate`: person-matte.swift), on an Intel Mac the integrated GPU or the CPU (below) |
| `matte-mouth` | `motion analyse` on its own copy of kubecon-promo, the take a camera with teeth whitening, empty cache: the compile (proxy, mouth track) and the matte of every kept range | The one pass on Apple silicon (layers.md § One pass); `STUDIO_ANALYSIS=separate just bench --only matte-mouth` times the separate helpers |
| `render-vertical` | `vertical/layouts` rendered natively at 720 × 1280: cut-outs, the behind and over passes, captions, type. The matte is made first, untimed | The vertical layouts' drawing |
| `render-4k` | `kubecon-promo/kubecon-type` rendered natively at 3840 × 2160 with kinetic type | A full-quality render from the 4K recording |
| `render-fast` | The same with `--fast`: from the 1080p proxy, half size | The iteration loop |
| `render-range` | `--range 12-16` into that 4K render | A splice: the range widened to keyframes, the rest stream-copied |
| `render-changed` | One type block's words edited, then `--changed` | What one edit costs after a render |
| `preview-play` | The native preview window, scripted (`studio-preview --script`): 10 s of playback of kubecon-type, frames shown and dropped, draw time | Whether the preview keeps real time. Needs a logged-in GUI session; a window opens without focus |
| `preview-screen` | The preview window from 24 s to the end of kubecon-type, across its cut, read off the screen: the window stamps each frame's number (`--stamp`), `scripts/glass` records what the window server shows, and `--dump-frames` draws the same frames as the reference (`scripts/glass/report.mjs`) | Whether what reaches the screen is smooth and right: refreshes per frame (cadence), frames held, skipped, and **stale** (an old picture shown as a new frame). Fails on any stale, unlike or held frame. Needs Glass.app with Screen Recording (`scripts/glass/build.sh`) |
| `headroom` | `prep headroom` on 3 s of the 4K take (`--range 10-13`) | Vision at 1920 wide, the cap drawn at 4K, the HEVC encode |
| `grade` | `motion grade` on the 4K take, measure only | The lightgrade sampling |
| `lipsync` | `motion lipsync` on the 4K take, measure only | Mouth tracking and the cross-correlation |
| *(pending)* | Camera moves with depth over a room plate, `prep plate`, `prep fill` | Waits for office footage with a clean plate of the room |

## Results

Times are wall clock for the whole command. "skip" has its reason in that run's JSON. Each column is one run of
`just bench` at the commit under the table.

<!-- bench:table (just bench --write fills a column) -->
| Case | Intel MacBook Pro 16" 2019 (i9-9880H, 8c/16t, 64 GB, Radeon Pro 5500M) | Apple M5 (Adam's work Mac) | render box |
|---|---|---|---|
| compile-cold | 14.5 s | 3.7 s | — |
| compile-warm | 2.0 s | 0.6 s | — |
| face-detect | 20.7 s | 5.6 s | — |
| deck-capture | 63.6 s | skip | — |
| deck-capture-16x9 | 81.2 s | skip | — |
| deck-capture-morph | 36.6 s | 10.6 s | — |
| matte | 87.4 s (Intel UHD Graphics 630) | 6.7 s (the GPU) | — |
| matte-mouth | — | 15.2 s | — |
| render-vertical | 36.4 s | skip | — |
| render-4k | 87.9 s | 15.0 s | — |
| render-fast | 24.0 s | 4.7 s | — |
| render-range | 48.3 s | 4.1 s | — |
| render-changed | 37.7 s | 3.6 s | — |
| preview-play | 30 fps, 0 dropped | 29.9 fps, 0 dropped | — |
| headroom | 39.0 s | 5.4 s | — |
| grade | 3.5 s | 1.5 s | — |
| lipsync | 99.1 s | 6.8 s | — |
| commit | fdbdd34e (20261214) | ca5bc34 (20261214) | — |
<!-- /bench:table -->

<!-- bench:machines -->
- **Intel MacBook Pro 16" 2019 (i9-9880H, 8c/16t, 64 GB, Radeon Pro 5500M):** Intel(R) Core(TM) i9-9880H CPU @ 2.30GHz, 8c/16t, 64 GB, GPU Intel UHD Graphics 630+AMD Radeon Pro 5500M, macOS 14.5, Node v23.7.0, rustc 1.100.1, ffmpeg 7.1, encoder x264
- **Apple M5 (Adam's work Mac):** Apple M5 Pro, 18c/18t, 48 GB, GPU Apple M5 Pro, macOS 26.7.1, Node v26.14.0, rustc 1.100.1, ffmpeg 9.1, encoder vt
- **render box:** —
<!-- /bench:machines -->

### Notes on the machines

- **The Intel MacBook Pro's Vision device.** On this Mac the AMD Radeon Pro 5500M can make Vision return noise (after a
  reboot), so Studio's matte helpers fall back to the safe device: the low-power GPU (the Intel UHD 630, whose masks
  match the CPU's at about twice its speed), else the CPU (`useSafeDevice` in `src/tools/helpers/person-matte.swift`;
  [layers.md § When the matte is noise](layers.md)). The `matte` and `headroom` numbers in its column are integrated
  GPU or CPU numbers, not the discrete GPU's; the JSON records the device each run used.
- **The Intel MacBook Pro's run** took 13 minutes, with other work on the machine: the load average was 4 to 16
  at the start of each case, on 16 threads. Its `deck-capture`, `deck-capture-16x9` and `render-vertical` rows
  come from the vertical and slides examples on their branch, before they reached main. Its `preview-play` frame
  rate is the frame interval's (33.3 ms at p50): the preview at that commit took its stats mid-play.
- **The render box** (`just box`, [render-box/README.md](../render-box/README.md)) is a 96-core Linux EC2 machine that
  renders with Remotion. The bench has not been run there: it reads the machine with macOS tools, and Vision and the
  native preview are macOS only, so those cases would skip.

## The preview under stress

Measured on the Apple M5 Pro (2026-12-14) with the native preview on `temporal-short-d-noplug` (87 s, 1080×1920),
judged by Glass (`scripts/glass/check`). Glass's own frame times jitter by ±5 ms; the exact cadence is the
presenter's `presentedTime`.

- **The ring.** Playing the whole short: 2,562 of 2,578 frames exactly 4 refreshes at 120 Hz. With a second preview
  playing on the same GPU, 894 of 896 frames stayed even (873 of 898 when frames were presented from the event loop,
  with holds up to 95 ms).
- **The render cache.** A 1-second segment renders in about 0.7 s at background priority, so a cold short is
  cached about as fast as it plays. The whole short played from the cache: stale, held, skipped and dropped 0; the
  player's own GPU 5% (7% live). A two-frame patch renders one second again (1.2 s) and keeps the other 86.
- **Heavy frames** (`STUDIO_PREVIEW_SLOW_DRAW=40`: live frames take 0–80 ms): live, 200 of 900 frames dropped and
  holds up to 122 ms; from a warm cache, none; from a cold one, none (the worker kept about 2 s ahead), but with
  little margin.
- **4K** (`--scale 2`, 2160×3840): a segment takes 1.4 s, so a cold cache falls behind and live drawing covers;
  cold and warm, Glass held, skipped and stale 0. Cached frames' worst draw 5.6 ms (44 ms live).
- **An hour-long list** (3,615 segments): startup 1 s; a rehash (each patch, on the event loop) 161 ms, 4 ms for the
  short; memory 3.5 GB, the list held in memory, not the cache (+60 MB).
- **Failures** (`STUDIO_PREVIEW_CACHE_CHAOS=30–40`, plus 40 random seeks, plays and steps): no crash, no stale
  frame; killed seconds are drawn live and all are rendered on retry.
- **Picture.** A cached frame against a lossless render of it: SSIM 0.981, PSNR 39.5 dB at 1080×1920 (fine texture a
  little softer at 4× zoom; captions clean); 0.991 and 46.8 dB at 4K. The hardware encoder gives less than the rate
  `encode.rs` asks of it (about 7.5 of 12 Mb/s at 1080×1920, 6 of 50 at 4K): `--encoder vt` exports too.

