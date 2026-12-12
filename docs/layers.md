# Layers behind the person

Any layer can sit behind the person in the recording: an image, an overlay or a stack now; editorial text later.
The person comes from a matte, computed once per recording, and the native renderer cuts them out when it composites
the frame. It does not bake a foreground file. The cutout is the camera's own picture op drawn a second time, so it
follows a PiP, a zoom, a deck region's morph and a fade without any geometry of its own. Native engine only;
Remotion draws these layers in front, and says so at compile.

## Declaring it

Put `behind=person` on any cue. The planner copies it onto the entry as `props.behind: ["person"]`:

```
> [3]: overlay media/layers/idempotent.png pos=full behind=person
> [4]: img photos/plant.png pos=right behind=person
```

- **Format.** `behind=` takes a comma list of matte names (`behind=person,mic`). `person` is the only matte made so far
  (`MATTE_NAMES` in `src/compositor/matte.ts`), and any other name stops the compile (`behindOf` in
  `src/compiler/resolve.ts`).
- **Any op can carry it.** `behind?: string[]` is on picture, fill and caption ops. evaluate() stamps the entry's
  value on every op the entry makes, unless the op already names its own. So a text block can put some lines in
  front (`behind: []`) and some behind (`behind: ["person"]`), as R6 needs for its per-line occlusion.

## Mattes

Each recording gets one named matte (`person`). The design leaves room for `mic` and other objects, from SAM 3 and a
text prompt; each would be another name and another analyser.

- **Analysis.** `scripts/person-matte.swift`, run by `src/tools/matte.ts`:
  - It runs Apple Vision `VNGeneratePersonSegmentationRequest` at `.accurate`, through a `VNSequenceRequestHandler`,
    on every frame of the stretches asked for.
  - ffmpeg decodes, as the renderer does: `-copyts`, and showinfo gives each frame its own timestamp. Frames are
    scaled to 1920 wide for Vision.
  - Vision returns 2016 × 1512 whatever the input's aspect, so the mask is scaled non-uniformly back to 1920 × 1080.
- **Smoothing.** Each pixel takes the median of its value in three consecutive frames. This removes one-frame
  flicker, and an edge that moves steadily stays where this frame has it. An average ([1 2 1]) was tried first. On
  this walking, handheld footage it left a stepped double edge 10–15 px wide, because the silhouette moves between
  frames.
- **Storage.** Grey H.264: `yuv420p`, full range, the matte in luma and neutral chroma, CRF 18, a keyframe every 30
  frames. It costs 125 KB a second at 1080p, about 0.45 GB an hour. Any decoder reads it, VideoToolbox included.
- **Index.** The matte files are numbered frames at a nominal 30 fps. An index ties each matte frame to the
  recording's own timestamp, so the matte follows the picture by time, as R5 asks:
  - The index is `<cache>/analysis/<picture hash>.person.json`, and the matte files are `….person.<n>.mp4` beside it.
  - `matteFrameAt` (`src/compositor/matte.ts`) picks the matte frame the way the picture is picked: the last at or
    before the time, a millisecond late.
- **Cache key.** The key is the picture hash, as the mouth track's is (docs/effects.md): a remux keeps the matte, and
  a new picture gets a new one. The index names its analyser (`apple-vision-person/accurate@1`); a new version
  re-analyses.
- **What is analysed.** Analysis runs only when some entry is marked behind, and only for the stretches of each
  recording that are on screen under such an entry, padded by 0.5 s (`applyMattes` in `src/layers.ts`). It covers
  every picture entry of the recording, the camera and its PiPs. When the cut or the cues grow, only the new
  stretches are analysed, into a new file added to the index; nothing made earlier is re-encoded.
- **Where it runs.** At compile, on a Mac only. Elsewhere compile says why, and the layers are drawn in front.

## How it draws

```
cue behind=person ─▶ entry props.behind ─▶ compile: applyMattes ─▶ picture entries get props.mattes.person (index path)
                                                     │
evaluate(): ops in paint order ─▶ insertOccluders (src/compositor/occlude.ts)
   … camera picture op … [ops marked behind] [occluder = the camera op again + matte frame] … ops above …
                                                     │
studio-render: layers.rs ─▶ save_layer(opacity, blur, blend)
                              picture()       the same call draw.rs makes, so the same crop, dst, clip, grade, look
                              matte, DstIn    luma → alpha in a colour filter; same crop (scaled), clip and rotation
                            restore
```

- **The occluder op** (`OccluderOp` in `src/compositor/types.ts`) is the picture op it belongs to, copied, plus
  `kind: "occluder"` and a `matte: { name, src, srcTimeMs, crop }`.
  - It keeps the picture's source frame, crop, dst, corners, clip, rotation, opacity and effects.
  - It drops the border and the shadow, which are drawn once, under it. A push switch's shared blur group becomes a
    blur of its own.
  - `matte.crop` is the picture's crop scaled into the matte's pixels.
- **Where occluders go.** After each run of consecutive ops marked behind the same mattes, there is one occluder for
  every picture under the run that shows a recording with that matte. Three cases are skipped:
  - a picture the run cannot reach (their rects don't meet);
  - a picture covered by an opaque, unrounded picture between the two (a cutaway): the person is hidden, so nothing
    is cut out;
  - a frame outside what was analysed.
    Ops after the run are drawn over the person, as before.
- **The renderer** (`renderer/src/layers.rs`) draws the picture with draw.rs's own `picture()`, at opacity 1, inside a
  layer that carries the op's opacity, layer blur and blend. It then draws the matte with `DstIn`: luma becomes alpha
  in a colour-matrix filter, on the GPU. The matte goes through the same rotation and clips, mapped by an image
  shader from `matte.crop` to the rect `picture()` used, including its whole-pixel snap. The rect drawn is the clip
  grown by 2 px, so anything the matte does not cover is cleared.
- **The alpha is soft.** The matte's value is used as it is, with no threshold, so hair, glasses arms and motion blur
  keep their partial coverage.
- **The draw.rs hook is small.** `pictures()` asks `layers::demands` for the mattes, one more source each. The draw
  loop has one more match arm. `rect`, `rrect`, `blend_mode`, `unscaled` and `picture` became `pub(crate)`.
- **Effects.** A look or teeth whitening (native-effects) apply to the cutout too, since it is drawn by `picture()`.

## The existing cutout

- **How it works now.**
  - `stack … bg=blur` makes compile run `scripts/generate-mask.py`: MediaPipe's 256 px selfie segmenter, cut at 0.5
    to black or white, then the recording re-encoded as `foreground-<name>.webm`, VP9 with alpha at 2 Mb/s.
  - The planner adds `mask` entries (z 10) over each `bg=blur` interval, and `MaskLayer` plays the webm full frame on
    top.
  - It ignores zooms, PiPs and regions. None of the 20 real compositions uses it (`baseline.md`).
- **On the native engine,** compile marks every `bg: "blur"` entry `behind: ["person"]` (`blurBackdropsBehind`).
  The stack's 30% dim and cards are then under the person, as before, but with the soft Vision matte. The cutout
  follows the camera wherever it is, and comes from the recording itself rather than a 2 Mb/s re-encode. The native
  evaluator never drew `mask` entries; it still counts them in the header's `unsupported`.
- **Remotion keeps the old path unchanged** (`generate-mask.py`, `MaskLayer`), because that is simplest. Retiring it
  goes with retiring Remotion.

## Measured

On 2026-12-12, on the temporal-video head (3840 × 2160 HEVC 10-bit, 29.97 fps), on the Intel i9 with a Radeon Pro
5500M. Load average 50–340, so read the times as upper bounds.

|                                                                  |                                                                |
| ---------------------------------------------------------------- | -------------------------------------------------------------- |
| Analysis, 1 s test (load ~100)                                   | 400 ms a frame wall, 290–370 ms of it in Vision                |
| Analysis, 20 s in 3 stretches, through `ensureMatte` (load ~300) | 631 ms a frame wall, 490 in Vision: 603 frames in 381 s        |
| Per minute of 30 fps footage                                     | **12–19 min**, once per recording, only for the stretches used |
| Matte size                                                       | 125 KB/s at 1080p (0.45 GB an hour)                            |
| 10 s at 720p with an occluder on every frame                     | 6.8 fps end to end (decode, draw, x264), Metal                 |

Vision is about 80% of the analysis. Decoding 4K and the median filter make up most of the rest.

## Limits

- **The person is cut out in front of everything between their picture and the layer marked behind.** For example,
  a deck region's own graphics drawn between the camera and the overlay would be covered. Only a full, opaque
  cutaway is detected. This needs a cue's layer to sit right above the picture, which it does in every real
  composition so far.
- **One matte, `person`.** Vision has no prompt, so a mic, a laptop or a second person is either all in or all out.
  The mic needs SAM 3 and a second name.
- **Vision's matte is per frame.** The median removes one-frame flicker but not slower wobble, and a fast hand gets a
  soft, smeared edge. Its edge is soft but not hair-accurate (R5).
- **macOS only for analysis.** A Linux render box can draw a matte made on a Mac and carried with the project. An
  open-model analyser for Linux (RVM, BiRefNet) would be another analyser name.
- **A sub-pixel step.** On a frame drawn neither at its own size nor at a mip size, the picture is not snapped, and
  neither is the matte.
- **Analysis is slow on this Mac:** 12–19 min per minute of footage. The M3 Pro has not been measured.
