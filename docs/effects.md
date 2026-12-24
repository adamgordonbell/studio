# Effects: a look and teeth whitening at render

A recording's colour look and its teeth whitening are settings in `studio.yaml`. The native renderer applies them as
shaders where it draws the picture. Nothing is baked into a file, so a change shows at the next still or preview,
with no proxy to rebuild and no footage to re-encode. Native renderer only: Remotion leaves them out and says so.

## Declaring them

Per recording, in `studio.yaml`. The key is a `VIDEO` name of the script (`head`) or a recording as `recordings:`
names it (`launch/head`):

```yaml
effects:
  head:
    grade: { exposure: 0.1, contrast: 1.05, saturation: 1.1, temperature: -0.05, lut: brand/looks/warm.cube }
    teeth: { strength: 0.6 }
```

Values go in `{ … }` on the effect's line, or as `key: value` lines under it. A key Studio doesn't know, or a number
out of range, stops the compile with the reason (`src/effects.ts`).

| `grade:`                |                                                                                                  | default  |
| ----------------------- | ------------------------------------------------------------------------------------------------ | -------- |
| `balance`               | `auto` keeps the measured white balance and levels (`motion grade`, below); `off` is `grade=off` | auto     |
| `exposure`              | stops, in linear light                                                                           | 0        |
| `temperature`, `tint`   | −1..1: warmer (red up, blue down), more magenta (green down); luminance kept                     | 0        |
| `contrast`, `pivot`     | about the pivot, on gamma-encoded values                                                         | 1, 0.435 |
| `saturation`            | Rec. 709 luma kept                                                                               | 1        |
| `lift`, `gamma`, `gain` | a number or `[r, g, b]`: out = (gain × (x + lift × (1 − x)))^(1/gamma)                           | 0, 1, 1  |
| `lut`, `lut_mix`        | a 3D `.cube` file relative to the project, mixed in at 0..1                                      | –, 1     |

| `teeth:`   |                                                                      | default  |
| ---------- | -------------------------------------------------------------------- | -------- |
| `strength` | 0..1. At 0 nothing changes.                                          | required |
| `lift`     | L\* added at strength 1                                              | 12       |
| `cavity`   | L\* under which a pixel is the inside of the mouth and is left alone | 30       |
| `feather`  | px of the source either side of the mouth outline                    | 3        |
| `neutral`  | 0..1: how far whitening goes to a neutral white (below)              | 0        |

The order is fixed: the measured grade, then the look (exposure and white balance, contrast and saturation,
lift/gamma/gain, then the LUT), then teeth. Teeth comes last, as `prep lut` came before `prep whiten`: a warm look
would yellow the teeth again.

## How they flow

```
studio.yaml effects ─▶ compile (src/pipeline.ts) ─▶ composition: props.look, props.teeth on every entry showing
                         │ teeth: ensureMouthTrack     the recording, and on its foreground mask
                         ▼
                .studio/analysis/<picture hash>.mouth.json
                         │
evaluate() (src/compositor) ─▶ picture op effects: [grade, look, teeth{mouth: 32 points in source px}, blur]
                         │
studio-render: effects.rs ─▶ image → grade matrix → look.sksl → teeth.sksl → crop → dst
```

- **Composition.** Compile stamps `props.look` (the look's numbers) and `props.teeth` (strength, lift, cavity,
  feather and `track`, the mouth track's public path) beside `props.grade`, on every picture entry of the recording.
- **Draw list.** `evaluate()` turns them into `look` and `teeth` effects on the picture op (`src/compositor/types.ts`
  `LookEffect`, `TeethEffect`). For teeth it looks up the track at the op's `srcTimeMs` (the same frame pick as the
  picture: by the file's timestamps, a millisecond late) and writes that frame's mouth outline in the source's
  pixels. The outline is a closed curve of 32 points through 8 control points. With no open mouth on that frame
  (no face, mouth closed, outside what was analysed) the teeth effect is left off the op. The renderer never reads
  the track.
- **Renderer.** `renderer/src/effects.rs` builds the picture as one shader chain in source coordinates. A list with
  no look and no teeth draws exactly as before: `draw.rs` calls `effects::shader` and falls back to its own
  `draw_image_rect` when it returns `None`.

## Teeth: analysis and the mask

**Analysis**: `src/tools/mouth.ts` and `src/tools/helpers/mouth-track.swift`.

- Apple Vision `VNDetectFaceLandmarksRequest` runs on every frame, at 960 px wide. It reads the proxy when there is a
  current one: the same timestamps, a quarter of the pixels to decode. ffmpeg decodes with `-copyts`, and showinfo
  gives each frame its own timestamp, as the renderer's decoder does.
- **On Apple silicon** the landmarks come from `src/tools/helpers/analyse-onepass.swift` instead (`src/tools/onepass.ts`): the
  frame decoded and scaled to 1920 wide in hardware, and for a camera the person matte made from the same frames,
  so the background worker has nothing left to do for it ([layers.md § One pass](layers.md#one-pass)). The points
  sit about 3 px (at 4K) from mouth-track's. `STUDIO_ANALYSIS=separate` keeps mouth-track.swift.
- **Vision's inner lip is 6 points and covers only the middle of the mouth.** The corners, where a smile shows teeth,
  are outside it. So the opening takes its corners from the outer lip (10% of the way in) and its upper and lower
  edges from the inner lip.
- A turned head puts one of Vision's outer corners out on the cheek. A corner is held to 1.6 times the other
  corner's reach past the inner lip, and to 0.8 of the inner lip's width. On the temporal-video head the median reach
  is 0.68 and the 90th percentile 0.75.
- A mouth open less than 5% of its width counts as closed and gets no outline.
- The control points are smoothed with a centred Gaussian (σ = 1 frame). The smoothing stops at a frame with no mouth
  or a gap in time.
- **Only what the cut shows is analysed**: its keeps, padded by 1 s, as `prep whiten --keep` did. A cut that grows
  analyses only the new stretches and adds them to the track.
- It runs at compile, only for a recording with `teeth:`, and only on a Mac. Elsewhere compile says why and draws no
  whitening.
- **Cache key.** The track is `<project>/.studio/analysis/<picture hash>.mouth.json` (`out/analysis` links to it, as
  `out/proxies` does), keyed by `pictureHash`, the hash `<video>.grade.json` already uses: a remux keeps it, a new
  picture is a new track. The file names its analyser (`apple-vision-landmarks/mouth-track@3`, or
  `apple-vision-landmarks/onepass-1920@4` from the one pass); a new version, or the other helper, re-analyses. The track never depends on a look or a strength.

**Shader** (`renderer/src/shaders/teeth.sksl`):

- The mask is the outline's signed distance, feathered either side of the edge.
- Within the mask, a pixel is treated as tooth when:
  - its L\* is above `cavity`;
  - it is more yellow than red, b\* − a\* above about 0, which keeps lips (b\* − a\* ≈ 0 to −7) and skin (≈ −10) out
    on this footage;
  - its a\* is under 18–26, which keeps gums out.
- **What it changes**, as `grade-whiten.py` did:
  - b\* loses `strength` of its yellow;
  - a\* loses 0.3 × strength of its red;
  - L\* gains strength × `lift`.
- **`neutral`.** At the default 0 the maths is `grade-whiten.py`'s, unchanged. Near strength 1 that leaves the
  teeth pink-lavender: the yellow goes, but 70% of the red stays (on the temporal-video head, strength 1 takes teeth
  from a\* 13, b\* 18 to a\* 9.7, b\* 0.1, hue 0°). `neutral` scales the red removed from 0.3 to 0.85 × strength,
  and brings b\* down only to 4 × neutral rather than 0: `neutral: 1` at strength 1 gives a\* ≈ 2, b\* ≈ 4 (hue
  60–68°), a clean white. All the red out reads mint beside skin, and a\* and b\* both at 0 blue-grey. Use
  `neutral: 1` from about strength 0.8 up; at 0.6 it is warmer than the default, and either looks fine.
- **Colour alone can't tell these teeth from the pale lower lip:** teeth measure L\* 45–58, a\* 12–15, and the lip
  L\* 50–64, a\* 11–22. The outline does that work, and the gates only keep the edges clean.

## Caching and `--changed`

- Effects are entry props, so `render --changed` sees a changed look or strength as an edited entry. Every stretch
  that shows the recording is re-rendered and nothing else is.
- On a talking-head video that is most of it, as R4 predicted: an effect on every camera frame is a full export. The
  preview, a still or a `--range` is where the change costs nothing.
- The 2 s chunk cache (R4 level 4) hashes the draw list, which now carries the effects and the per-frame outline, so
  it needs nothing more.
- The mouth track is level 2 (analysis), keyed by picture hash and analyser. It is the only thing teeth computes ahead
  of time.

## What the old steps did, and how they map

| Old                                       | What it was                                                                                                                                                                                                                           | Now                                                                                                                                                                                                                                                                    |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `motion grade` / `<video>.grade.json`     | white balance and levels measured once (`lightgrade`), applied at render as a filter                                                                                                                                                  | unchanged: the `grade` op, drawn as before to the pixel. `grade: { balance: off }` is `grade=off`                                                                                                                                                                      |
| `prep whiten` (`scripts/grade-whiten.py`) | grade plus teeth baked into a re-encoded HEVC. MediaPipe lip polygon per frame, Lab whitening (`--strength 0.9`, `--lift 12`), mask smoothed 0.6/0.4 over frames, `--keep` for the cut only, `.keeps.json` re-runs when the cut grows | `teeth: { strength: s, lift: L / s }` gives the same b\*, a\* and L\* changes (the old lift did not scale with strength). The mask differs: the old one took a 40th-percentile L\* threshold per frame; this one takes a fixed `cavity`, plus the yellow-over-red gate |
| `prep lut` (`scripts/apply-lut.py`)       | a Camera Hub `.cube` baked in at an intensity                                                                                                                                                                                         | `grade: { lut: …, lut_mix: 0.5 }`                                                                                                                                                                                                                                      |

**Existing projects render the same.** A project with no `effects:` block gets no new props, so its draw list and
pixels are unchanged. A file that `prep whiten` already whitened (its take record says `whiten: 0.6`) is still
played as it is. Teeth on top of it is refused, with a warning. To move such a project over:

1. Point the take record's `picture.file` back at the raw recording.
2. Drop the `.keeps.json` and its `.parts/`.
3. Add `teeth: { strength: 0.6, lift: 20 }` (the old 0.6 with lift 12).

## Measured (2026-12-12, temporal-video head, Intel i9 + Radeon Pro 5500M, load average 100–150)

|                                                                              |                                                                       |
| ---------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| LUT through `look.sksl` against ffmpeg `lut3d` (trilinear) on the same frame | PSNR 52.4 dB, SSIM 0.998                                              |
| 300 frames at 1080p, no effects                                              | 18.6 ms a frame (draw + readback, decode wait left out), 19.8 fps     |
| …teeth 0.6                                                                   | 22.2 ms (+3.6), 20.0 fps                                              |
| …look with LUT, plus teeth                                                   | 33.0 ms (+14), 17.0 fps                                               |
| Mouth track, from the 1080p proxy                                            | 52–58 ms a frame with decode: 1.6–1.7 min per minute of footage, once |

Wall-clock times on this machine swing with the load. The draw cost is per output frame, and only for frames that
show the recording.

## Limits

- **Native only.** Remotion draws neither effect and prints a warning when a composition has them.
- **Teeth reads the mouth on the picture as it is in the file.** A picture under a content blur (a deck region's) is
  blurred after whitening, which is right. An analysis on one file and a render on a re-timed copy (`.sync.json`
  shifts) both go by the file's own timestamps, so they agree.
- **A head turned far to the side.** Vision's lip landmarks degrade in profile. On the turned-head frame in the
  comparison sheet (source 1960.2 s), a pale patch of cheek at the far mouth corner is lightened. Gating on yaw would
  need the tracker to record it.
- **One face, the largest.** A second person's teeth aren't whitened.
- **Vision only** (macOS). A Linux render box draws teeth only from a track made on a Mac and carried with the
  project. An open-model analyser for Linux would be a second analyser name.
