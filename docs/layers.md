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

`collage` ([image-collage.md](image-collage.md)) goes behind by itself (`behind=none` brings it in front), and places
its images by the matte.

- **Format.** `behind=` takes a comma list of matte names (`behind=person,mic`), or `none` (in front, for a verb that goes behind by default). `person` is the only matte made so far
  (`MATTE_NAMES` in `src/compositor/matte.ts`), and any other name stops the compile (`behindOf` in
  `src/compiler/resolve.ts`).
- **Any op can carry it.** `behind?: string[]` is on picture, fill and caption ops. evaluate() stamps the entry's
  value on every op the entry makes, unless the op already names its own. So a text block can put some lines in
  front (`behind: []`) and some behind (`behind: ["person"]`), as R6 needs for its per-line occlusion.

A camera move with depth (`camera push`, [parallax.md](parallax.md)) uses the same matte: it asks for it
over the windows it is drawn in, and a layer behind the person sits between its room plane and its person plane.

A deck lays things behind the person too ([deck-spec.md § Layers in a hole](deck-spec.md#layers-in-a-hole-behind-and-hole-cutout)):
its `<Behind>` pass is a layer marked behind the person (`deck-behind`, z 2.6), and a `<Hole cutout>` draws the
camera in its hole as the person alone above a line. With the camera in a deck's hole the draw order is:

| Order | What                                                                                                          | z   | Op                                                                 |
| ----- | ------------------------------------------------------------------------------------------------------------- | --- | ------------------------------------------------------------------ |
| 1     | the deck's slide (its video)                                                                                  | 0   | picture                                                            |
| 2     | the camera in its hole: the room; trimmed below the cut line, or only decoded where the whole hole is cut out | 2.5 | picture (`decodeOnly` when cut out)                                |
| 3     | the deck's `<Behind>` pass                                                                                    | 2.6 | picture, `behind: ["person"]`                                      |
| 4     | the person: the camera's op again through its matte                                                           |     | occluder (`insertOccluders`, or `cutHoles` when nothing is behind) |
| 5     | Studio's graphics, the deck's `<Over>` pass (6), captions (7)                                                 | 3+  | as before                                                          |

`cutHoles` (`src/compositor/cutout.ts`) runs after `insertOccluders`, so the picture it trims or turns decode-only is
the one the occluder was copied from, and a cut-out with a behind pass still draws the person once.

## Mattes

Each recording gets one named matte (`person`). The design leaves room for `mic` and other objects, each another
name and another analyser (§ Future directions: SAM 2 or EdgeTAM, Apache-2.0; SAM 3's licence rules it out).

- **Analysis.** `src/tools/helpers/person-matte.swift`, run by `src/tools/matte.ts`:
  - It runs Apple Vision `VNGeneratePersonSegmentationRequest` through a `VNSequenceRequestHandler`, on every frame
    of the stretches asked for, at the quality level asked for (§ Quality).
  - ffmpeg decodes, as the renderer does: `-copyts`, and showinfo gives each frame its own timestamp. Frames are
    scaled to 1920 wide for Vision. Compile reads the recording's proxy where one is made (the same timestamps, a
    quarter of the pixels to decode), else the recording.
  - Vision returns its mask at its own size whatever the input's aspect (2016 × 1512 at `.accurate`, 512 × 384 at
    `.balanced`, 256 × 192 at `.fast`), so the mask is scaled non-uniformly back to 1920 × 1080.
  - On Apple silicon `src/tools/helpers/analyse-onepass.swift` makes it instead (§ One pass): the same output from a hardware
    decode, in about half the time; for a camera with teeth whitening, with the mouth track from the same frames.
- **Smoothing.** Each pixel takes the median of its value in three consecutive frames. This removes one-frame
  flicker, and an edge that moves steadily stays where this frame has it. An average ([1 2 1]) was tried first. On
  this walking, handheld footage it left a stepped double edge 10–15 px wide, because the silhouette moves between
  frames.
- **Kept to the person.** After the median, what is detached from the person goes (`gate()` in both helpers): at a
  quarter of the size the matte's pixels over half are split into connected regions, the largest is kept with any
  other at least 15% of its size (a second person), and the kept regions, grown by 24 px and softened, scale the
  matte. It removes Vision's background ghosts (a passer-by, patches of background at 10–40%) and specks, in about
  2 ms a frame. On 9 street clips at `.accurate`, the worst frame's ghost fell from 1.6% of the person's area to
  0.46% (RVM resnet50, GPL, left 1.4%); nothing attached to the person changes.
- **Storage.** Grey H.264: `yuv420p`, full range, the matte in luma and neutral chroma, CRF 18 (VideoToolbox at
  `-q:v 65` from the one pass), a keyframe every 30 frames. It costs 125 KB a second at 1080p, about 0.45 GB an hour. Any decoder reads it, VideoToolbox included.
- **Index.** The matte files are numbered frames at a nominal 30 fps. An index ties each matte frame to the
  recording's own timestamp, so the matte follows the picture by time, as R5 asks:
  - The index is `<cache>/analysis/<picture hash>/person.<quality>.json`, in the recording's analysis store
    ([architecture.md § The analysis store](architecture.md#the-analysis-store)), and the matte files are
    `person.<quality>.<n>.mp4` beside it.
  - `matteFrameAt` (`src/compositor/matte.ts`) picks the matte frame the way the picture is picked: the last at or
    before the time, a millisecond late.
- **Cache key.** The key is the picture hash, as the mouth track's is (docs/effects.md): a remux keeps the matte, and
  a new picture gets a new one. Each quality level has its own index, which names its analyser
  (`apple-vision-person/accurate@2`; @2 is the gate above); a new version re-analyses.
- **What is analysed.** A camera's matte is made for every kept range of its cut, padded by 0.5 s, whatever the
  layout, by the analysis store's background worker. Compile records the keeps and the stretches the layout draws
  through the matte (`applyMattes` in `src/layers.ts`); the worker makes those stretches first. A recording that is
  not a camera gets a matte only for the stretches on screen under an entry marked behind, as before. When the cut
  grows, only the new stretches are analysed, into a new file added to the index; nothing made earlier is
  re-encoded. A layout edit never starts analysis on a camera, since what it draws is already kept.
- **Where it runs.** On a Mac only: in the background after compile, and in the foreground before `render`,
  `still`, `clip`, `filmstrip` or `compare` when what they draw is not made yet (and before a final render, when
  `.accurate` is asked for). The preview never waits: until a stretch is made it draws the plain picture there.
  Elsewhere it says why, and the layers are drawn in front.
- **Noise check.** Every mask is checked before it is used, and every chunk once more after it is written
  (§ When the matte is noise).

## One pass

On Apple silicon the person matte is made by `src/tools/helpers/analyse-onepass.swift` (`src/tools/onepass.ts`): the matte
alone wherever person-matte.swift made it (the worker, a render's needs, `.accurate` for a final render), and for a
recording that wants the mouth track too (a camera with `teeth:` in studio.yaml, docs/effects.md) both from one
decode, at compile, where the mouth track is made.

- **What it does.** AVFoundation decodes each stretch once, in hardware, and VideoToolbox scales it to the matte's
  1920 × 1080 BGRA. Segmentation (a `VNSequenceRequestHandler` per stretch, as above) and face landmarks run on two
  threads on the same frame at once; a third checks each mask for noise, scales it, takes the median of three and
  encodes. The frame stays in flight until its mask is checked, so a mask of noise is made again on the safe device
  (and the rest of the run moves there), as person-matte does. It writes what the two helpers write: the matte, its
  `{"t"}` lines and summary on stdout, and mouth-track's lines in a file.
- **When.** `analysisMode`: on `darwin`/`arm64`, unless `STUDIO_ANALYSIS=separate`; `STUDIO_ANALYSIS=onepass` asks
  for it elsewhere. The matte alone goes through `matteChunk`, ensureMatte's default; when the one pass cannot run
  (no swiftc aside, which stops both), it is person-matte.swift for that chunk. For the mouth track, compile asks for the mouth track's missing stretches (the keeps padded by 1 s) and the matte over
  the parts of them it lacks, under the analysis lock, so the worker finds them done. When the lock is busy, the
  matte covers them already or the recording is not a camera, the one pass makes the landmarks alone. When the one
  pass cannot run (Intel, no swiftc, a source it cannot read as ffmpeg does, any failure), compile runs
  `mouth-track.swift` as before and the worker makes the matte. A file the one pass refuses (below) is noted in its
  store (`onepass-unsupported.json`, keyed by the file read, its size and mtime) and goes straight to the separate
  helpers from then on, until it changes.
- **Timestamps.** The frames carry ffmpeg's `-copyts` times, the renderer's. AVFoundation gives the same times for a
  file whose one edit only hides the encoder's delay (every ffmpeg or camera MP4 tried, the proxies included), and
  for a file that starts late (`-output_ts_offset 10`: its empty edit's frame is dropped). It does not for an edit
  list that trims into a frame (a `-ss … -c copy` remux: frames 2 ms early and one more of them), more than one
  edit, or a rotated picture, so the helper checks the track's edits and the first frames' times against ffmpeg's
  and exits 3 for those, and the separate helpers run. A stretch is read from a second before it: the reader stamps
  the frame it cuts into with the cut's time, and that frame then falls outside the stretch. (The separate helpers
  get no frames at all for `--range` on a file that starts late: their `-ss` counts from the start, their filter in
  absolute time.)
- **What differs from the separate helpers**, on the 33 s 4K kubecon-promo take, `.balanced`, every frame:
  - The matte: the same 1005 frames at the same times; 0.67/255 mean absolute difference, at the edges (the
    hardware scaler in place of ffmpeg's area scale and its BT.601 conversion); 1% of the person's area on the
    other side of the half-coverage cut. From the 1080p proxy (compile's input) through `ensureMatte`: 0.55/255.
  - The matte's encoder: VideoToolbox (`h264_videotoolbox -q:v 65`, keyframe every 30 frames, no B-frames, full
    range) in place of x264 CRF 18. Against x264 on the same masks: 0.07/255 mean, 1.5/255 on the band 8 px either
    side of the edge, 0.05% of the person's area across the cut; 30% smaller. `STUDIO_MATTE_ENCODER=x264` keeps x264.
  - The mouth: the same frames, all with lips in both; the lip points 3.0 px apart at 4K on average (median 2.8,
    95th percentile 5.3; the face is 840 px tall), because the landmarks see 1920 wide where mouth-track gives them
    960. The opening's control points after smoothing: 2.2 px mean.
  - Face boxes from Vision are not MediaPipe's (64 px right, 34 px down, 0.95× the size), so face bounds stay on
    `generate-face-bounds.py`.
- **Caches.** The matte keeps its analyser (`apple-vision-person/<level>@2`): its difference from person-matte's is
  under 1/255 and only at the edges, the median and the noise check are the same, so chunks from either sit in one
  index and nothing made before is made again. The mouth track's points move by a few px, so a one-pass track is
  `apple-vision-landmarks/onepass-1920@4` and the separate one stays `mouth-track@3`: a track made by the other is
  made again whole, never extended (on Apple silicon, landmarks alone go through the one pass too, so a recording's
  track stays one kind).
- **Cost** (M5 Pro; the whole 4K take, `.balanced`; peak memory footprint as `time -l` reports it):

  |                                     | Wall      | CPU (user + sys) | Peak memory |
  | ----------------------------------- | --------- | ---------------- | ----------- |
  | person-matte.swift                  | 18.5 s    | 53 s             | 8.7 GB      |
  | mouth-track.swift                   | 4.7 s     | 19 s             | 2.2 GB      |
  | analyse-onepass.swift, x264         | 10.6–11 s | 32 s             | 0.27 GB     |
  | analyse-onepass.swift, VideoToolbox | 9.6–9.8 s | 15–16 s          | 0.27 GB     |

  End to end (`just bench --only matte-mouth`: kubecon-promo as a camera with teeth, a cold compile with its proxy,
  then `motion analyse`): 26.1–26.3 s with the separate helpers (`STUDIO_ANALYSIS=separate`), 15.2–15.9 s in one
  pass. Compile takes longer the first time, since it makes the matte too (9.5 s in its `mouth track` stage against
  4.2 s), and `analyse` then has nothing left to do (0.5 s against 17.2 s). The matte alone, from the 1080p
  proxy: a camera's whole cut (34 s in four 10 s pieces, `motion analyse`) 11.1–11.4 s against 16.2–16.3 s;
  `just bench --only matte` (13.7 s of needs in three stretches, where each run's start-up counts) 6.4–6.8 s
  against 8.6–8.8 s.
- **The VideoToolbox matte after compositing.** kubecon-masked (type behind the head) rendered natively from a
  VideoToolbox matte and from an x264 one, the masks the same: the two renders are 67.2 dB PSNR (Y) and SSIM
  0.99987 apart, which is the render's own encoder; stills (PNG) at 2.5 and 10.5 s differ by at most 10/255 on
  140–240 px, in a faint band along the head's edge over the type, and are identical where no matte is drawn.

## Quality

Vision has three levels. **`.accurate` is the default on Apple silicon, `.balanced` elsewhere**: compile makes it,
and previews, stills, clips and renders draw it. On Apple silicon Vision runs on the Neural Engine and `.accurate`
costs about 31 ms a frame (`.balanced` 11); on an Intel Mac it is 3× `.balanced`'s time, below. Elsewhere `.accurate` is
opt-in for a final render: with `STUDIO_MATTE_FINAL=accurate`, a
full-quality native render first makes `.accurate` over the same stretches (`finalMattes` in `src/tools/matte.ts`,
from `nativeRender`), then draws it. Both are cached. Whatever draws takes the best level made that covers the
stretches the composition names (`loadMattes`), so once `.accurate` exists, stills show it too.
`STUDIO_MATTE=fast|balanced|accurate` sets compile's level.

Measured on 2 s (60 frames) of a full-frame stretch of temporal-video, recording 768.8–770.8 s, from the 4K
recording. The sheet is `~/sandbox/studio-next/share/layers-matte-quality-levels.jpg`.

| Level       | Mask        | In Vision, ms a frame | Wall, ms a frame | Edge                                                                  |
| ----------- | ----------- | --------------------- | ---------------- | --------------------------------------------------------------------- |
| `.fast`     | 256 × 192   | 171                   | 376              | Blocky: stair-steps along the shoulder, the lenses a white patch      |
| `.balanced` | 512 × 384   | 238                   | 525              | Close to `.accurate`: a slightly softer edge (2–4 px), the same shape |
| `.accurate` | 2016 × 1512 | 854                   | 1189             | The sharpest; the cap mesh and the glasses arm are followed           |

The load average ran from 100 to 250 across the three runs, so the absolute times are noisy. The ratio holds in
the larger runs: 21 s of the demo stretch took 214 ms a frame at `.balanced` (105 in Vision) and 20 s took
631 ms a frame at `.accurate` (490 in Vision). `.balanced` is about 3× faster in total and 3.5–5× faster in
Vision. `.fast` is not worth its edge.

Tried and not kept:

- **Every second frame, interpolated.** On this handheld, walking footage, a frame made from the mean of its
  neighbours had 1.9% of the frame (`.balanced`) and 2.1% (`.accurate`) off by more than a quarter of full
  coverage, and up to 4.5% on one frame. That is the whole edge band: the silhouette moves several pixels between
  frames, so the mean is a double edge, the same fault the [1 2 1] average had. A locked-off camera would do
  better; nothing in Studio knows which one a recording is.
- **A guided upsample of `.balanced` against the full-resolution frame** (a grey-guided filter, radius 4–16).
  It moved the edge further from `.accurate`, not closer: 33–45 grey levels of mean error on the edge band
  against 22 for `.balanced` as it is. It pulls the edge towards strong edges in the background, such as
  buildings and the cap's brim against sky.
- **A smaller input to Vision.** Vision scales its input to its own size at every level, so a smaller frame does
  not change the mask. What it would save is the decode and the copy, which the proxy saves already.

**Apple Silicon.** These numbers are from an Intel Mac, where Vision runs on the CPU and GPU. On Apple Silicon
Vision's segmentation runs on the Neural Engine, so the M3 Pro should be much faster at every level. It has not
been measured.

## When the matte is noise

After a reboot on 2026-12-13, Vision on this Intel Mac's AMD Radeon Pro 5500M returned noise for every frame, at
`.balanced` and `.accurate`, from the 4K recording and from its proxy: blocky black and white with no shape (a video
matte), or sparse speckle (a still). At `.fast` it returned an empty mask. Its face detection found no faces, and
subject lift returned 255 instances of nothing. `usesCPUOnly` gave clean mattes. The encoder keeps noise at ~30× a
real matte's size (21 MB against 0.7 MB for 10 s), and every layer behind the person shows through it: masked type,
collages, parallax, photo cards from video, freeze cards.

- **The measure** (`src/tools/matte-check.ts`, the same in the three Swift helpers). The mask is averaged down to
  384 × 216, and its connected regions of 4 px or more, on and off, are counted, cut at half coverage (blocky noise)
  and at an eighth (speckle, which averages to a faint grey); the larger count. Over 40 is noise.
- **Calibration.** 10 s (299 frames) of pulumi-delivery-as-code, recording 860–870 s, `.balanced`, on the GPU and on
  the CPU, from the proxy and from the 4K recording; and every matte chunk under `~/sandbox/studio-next` (14 files,
  ~1,400 frames, five recordings, made before the reboot); and a still frame at `.accurate`.

  | Matte                                            | Regions, min–max |
  | ------------------------------------------------ | ---------------- |
  | GPU, proxy (every frame at 30 fps)               | 134–397          |
  | GPU, 4K recording                                | 123–426          |
  | GPU, still (speckle)                             | 593              |
  | CPU, proxy and 4K                                | 2–3              |
  | Every earlier chunk (people, empty frames, PiPs) | 1–9              |

  A crossing count (neighbouring pixels either side of half coverage) and a mid-grey share were tried first: the
  noise's mostly-white frames came within 2× of the busiest real matte, against 13× for regions.

- **Fallback.** `person-matte`, `person-matte-still` and `subject-lift` check every mask Vision gives them. On
  noise, or when the mask is empty and the safe device finds a person in the same frame (checked on the first three
  empty frames of a run), they make it again on the safe device, and the rest of the run there: a low-power GPU
  (the Intel UHD 630 on this Mac), else the CPU. The Intel's masks are the CPU's to the pixel (IoU 1.000 at the
  binary threshold, the same on every run) and come about 2× faster at `.balanced`, 4× at `.accurate`, once its
  kernels are compiled (a few seconds, once). The safe device is checked too: when it gives noise as well, the CPU
  takes over, the last resort. Studio prints one line,
  `⚠ Person matte of head.mp4: Apple Vision on the GPU gave noise, not a matte; made again on Intel(R) UHD Graphics 630`,
  and keeps to the safe device until the next reboot (`~/.cache/studio/vision-gpu-noise` holds the boot's id,
  `kern.bootsessionuuid`; `kern.boottime`, used before, drifts during the day, and each drift made Studio try the
  bad GPU again). `STUDIO_VISION_DEVICE=safe` starts there. The fault underneath (2026-12-13): Metal Performance
  Shaders' fp32 matrix multiply gives wrong rows on the AMD Radeon Pro 5500M after a thermal power-off; fp16, conv
  and rendering are fine, and the Intel GPU is not affected.
- **Cached mattes.** Each chunk in a matte index records the check it passed (`checked`). A chunk without it is
  checked once (six frames); a chunk of noise is dropped, its file deleted and its stretches taken out of the index,
  so the next compile makes them again. An empty chunk cannot be told from a stretch with nobody in it, so a cached
  `.fast` matte made by that GPU is not caught; `.fast` is not used unless asked for. Still mattes (`…still@2`) and
  cut-outs (`…largest@5`) went up a version instead: each takes a second or two to make again, and a cut-out's noise
  does not show in the PNG kept.
- **Speed** (the same 3 s and 10 s of the proxy, one job at a time, ms a frame in Vision):

  | Level       | GPU (noise) | CPU   |
  | ----------- | ----------- | ----- |
  | `.fast`     | 86          | 89    |
  | `.balanced` | 332         | 270   |
  | `.accurate` | 1,522       | 1,563 |

  On this Intel Mac the CPU is as fast as the GPU was while it gave noise. The healthy GPU's figures are in
  § Quality, measured under load; whether it was faster than the CPU then was not measured.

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
  - `stack … bg=blur` makes compile run `src/tools/helpers/generate-mask.py`: MediaPipe's 256 px selfie segmenter, cut at 0.5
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

|                                                                     |                                                            |
| ------------------------------------------------------------------- | ---------------------------------------------------------- |
| `.accurate`, 20 s in 3 stretches, through `ensureMatte` (load ~300) | 631 ms a frame wall, 490 in Vision: 603 frames in 381 s    |
| `.balanced`, 21 s in 3 stretches, through `ensureMatte`             | 214 ms a frame wall, 105 in Vision: 617 frames in 132 s    |
| Per minute of 30 fps footage, `.accurate`                           | 12–19 min, once per recording, only for the stretches used |
| Per minute of 30 fps footage, `.balanced` (what compile makes)      | **about 6.5 min**, again only for the stretches used       |
| Matte size                                                          | 125 KB/s at 1080p (0.45 GB an hour)                        |
| 10 s at 720p with an occluder on every frame                        | 6.8 fps end to end (decode, draw, x264), Metal             |

At `.accurate` Vision is about 80% of the analysis; at `.balanced` it is about half, and decoding the 4K HEVC
recording and the median filter make up most of the rest (a proxy, where one is made, cuts the decode).

**What the layout needs comes first.** A video with a few seconds of text behind the head has those seconds made
first, padded by 0.5 s at each end, and the rest of the cut after them in the background (§ Mattes, What is
analysed). In temporal-video, ten seconds of text across five jump cuts came to 21 s of recording in three
stretches: two minutes of `.balanced` on this Mac before a render could draw them.

### Edge quality against the old cutout

Both cutouts were made on the same frame: 215.0 s of temporal-frame, recording 769.34 s, walking and handheld. The old
one was rebuilt as `generate-mask.py` makes it: MediaPipe 0.10.21's selfie segmenter, the 0.5 cut, the mp4v mask,
then VP9 alpha at 2 Mb/s. The sheet with these notes (an earlier version, at `.accurate`) is not kept.
`~/sandbox/studio-next/share/layers-old-cutout-vs-soft-matte.jpg` now shows a full-frame talking-head frame
(360.0 s, recording 1496.78 s) with amber text behind the head, old cutout against the default `.balanced` matte.
There the old cutout's edge is ragged, with stair-steps and sky down the cap and the side of the face, and it also
misses the frame's small zoom. The `.balanced` edge is smooth, and the glasses arm and ear sit in front of the text.

- **The old cutout's errors are large.** It keeps a slab of sky about 40 px wide down the cheek and nose, cuts off the
  glasses arm, and leaves loose specks of the arm floating in the background.
- **Vision follows the cheek, the cap's mesh and the glasses arm.** The lenses come out part-transparent, so what is
  behind shows faintly through them, as it would through glass.
- **A faint light fringe of a pixel or two remains** along the cap's top edge against a bright sky. Against the cream
  text it doesn't show.
- **Flicker.** In consecutive frames of the clip, through fast head movement, the cap edge holds with no halo and no
  shimmer. This was judged by eye; there is no metric.

## Stills

A photo card's photo has a matte of its own: one grey PNG from Vision at `.accurate`, keyed by the image's hash
([photo-cards.md](photo-cards.md)). Its occluder carries `matte.still: true`, and `draw.rs` reads both the photo and
the matte from its still cache rather than the decode pool, so the native preview draws the cut-out too. The card
makes its occluders itself, inside its own opacity layers (its motion blur draws the card several times), rather
than through `insertOccluders`.

## Depth video

A recording can also have a depth video: how near each part of the picture is, on every frame of its cut, white
near. Nothing draws it yet (no parallax on video, no depth-sorted layers); it is made and kept for what comes next,
and only when asked:

    studio analyse --depth          (just motion analyse <project> --depth)

- **The model.** Depth Anything V2 Small, Apple's Core ML build (`apple/coreml-depth-anything-v2-small`,
  `DepthAnythingV2SmallF16`, a pinned revision), on the GPU (`.cpuAndGPU`). It is downloaded on first use (50 MB, one
  log line) into `~/.cache/studio/models/coreml-depth-anything-v2-small@<rev>/` and compiled there once to an
  `.mlmodelc`. Its input is fixed at 518 × 392, whatever the picture's aspect. On the kubecon frame its map
  correlates 0.99 with Base's (the photo card's model).
- **Analysis.** `src/tools/helpers/depth-video.swift`, run by `src/tools/depth-video.ts` and compiled into
  `~/.cache/studio/bin` as the matte's analyser is. AVAssetReader decodes in hardware, VTPixelTransferSession scales
  to the model's input, and the output is written as the matte is: grey H.264, full range, numbered frames at a
  nominal 30 fps with each frame's recording time in the index, 924 × 520 for a 16:9 recording. It reads the proxy
  where there is one.
- **One stretch per recording.** The model's output is relative, so it is mapped to grey by its 1st and 99th
  percentile over the whole recording: frames sampled across every kept stretch (the keyframe nearest each of up to
  48 instants), measured the first time and kept in the index (`stretch`), so a later stretch is on the same scale.
  A stretch per frame makes the whole picture pump brighter and darker frame to frame.
- **Smoothing.** A running average gated by motion: where the model's input luma moved less than 3 of 255 since the
  frame before, the depth is 0.3 this frame and 0.7 the running value; where it moved, this frame's as it is. It
  restarts at each stretch. On kubecon this takes the frame-to-frame change on still pixels from 1.4 to 0.55 of 255
  without smearing the moving head.
- **Index.** `<cache>/analysis/<picture hash>/depth.json` beside the person matte, a matte index (`name: "depth"`,
  analyser `depth-anything-v2-small-coreml/f16@1`) with the stretch, so `matteFrameAt` reads it as it reads a matte;
  the files are `depth.<n>.mp4`. Made over every script's kept stretches, padded as the matte's (or the whole
  recording when no script recorded a cut). A re-cut makes only what no earlier cut kept, a new file added to the
  index; a new analyser version starts again. Pieces of 60 s of footage, under the analysis lock.
- **Status.** `studio analyse --status` adds `depth video N of M s` to a recording's line once it has one.
- **Cost.** 72 fps on an M-series Mac at 4K (the model is 11.3 ms of each frame's 14): the 33 s kubecon take in
  14 s, and nothing on a second run ([render-performance.md § Depth](render-performance.md#depth)).
- **Elsewhere.** macOS only (Core ML). An Intel Mac would run the same model slowly; nothing on Linux.

## Limits

- **The person is cut out in front of everything between their picture and the layer marked behind.** For example,
  a deck region's own graphics drawn between the camera and the overlay would be covered. Only a full, opaque
  cutaway is detected. This needs a cue's layer to sit right above the picture, which it does in every real
  composition so far.
- **One matte, `person`.** Vision has no prompt, so a mic, a laptop or a second person is either all in or all out.
  The mic needs an object analyser and a second name (§ Future directions).
- **Vision's matte is per frame.** The median removes one-frame flicker but not slower wobble. A fast gesture is
  often lost: Vision drops it, and the median votes out what is left (a moving hand covers each pixel for one frame
  of three). Its edge is soft but not hair-accurate (R5).
- **macOS only for analysis.** A Linux render box can draw a matte made on a Mac and carried with the project. An
  open-model analyser for Linux (RVM, BiRefNet) would be another analyser name.
- **A sub-pixel step.** On a frame drawn neither at its own size nor at a mip size, the picture is not snapped, and
  neither is the matte.
- **Analysis is slow on this Mac:** about 6.5 min per minute of footage at `.balanced` (less on the Intel GPU,
  § When the matte is noise), 12–19 at `.accurate`. It now runs over every kept range of a camera, in the
  background, so a long cut takes a while to fill in; a render waits only for what it draws. The M3 Pro, with its
  Neural Engine, has not been measured.
- **`.accurate` costs a first final render the wait,** when it is asked for. The default never waits past compile.

## Future directions

Measured on an M5 Pro in December 2026 (9 street clips at 1080p), not built.

- **Objects: a `sam` analyser.** A box (and points) on one frame, named in the script and checked on a preview
  frame, tracked by SAM2.1-small at 512 (about 22 ms a frame in CoreML) or EdgeTAM at 1024 (about 17 ms), both
  Apache-2.0. Out: a grey mask video per object, keyed by picture hash and prompt like the person matte, and the
  spans where the object was lost or weak. It would run inside the one pass, on its decoded frames. Prompt the
  first real frame: AVAssetReader yields a black one first. Segment everything (24–41 masks a frame) takes 2–8 s
  a frame until the decoder takes many prompts at once.
- **The hand.** Union the matte with an EdgeTAM track seeded from the first frame's Vision mask: it kept a fast
  gesture on 98% of its frames, Vision on 30–38%. Needs EdgeTAM's CoreML initializer exported to take a mask or box.
- **The median.** It erases fast gestures. Skip it near the kept person, or drop it for a model that is stable over
  time (EdgeTAM, RVM).
- **Depth.** The depth video (§ Depth video) sees a hand Vision drops as near: adding every region at least as
  near as the person took the gesture clip's hand from 48% to 84% of its pixels, but also added near things that
  are not the person (a pole, at 1.4% of the person's area, three times the ghost the gate leaves). Growing the
  matte into near pixels beside it added nothing: the lost hand is a separate blob. Untried: keep a near region only
  where Vision's hand pose (VNDetectHumanHandPoseRequest) finds a hand. Depth with every matte costs about 13 ms a
  frame.
- **A best tier.** BiRefNet_lite at 1024 (MIT) is the closest to RVM, hand included, at about 67 ms a frame: for
  final renders, not the worker.
