# Headroom: completing a head the frame clipped

`just prep headroom` (`scripts/prep-headroom.py`, the per-frame work in `scripts/headroom.py`) writes the same
recording on a taller canvas: N rows added on top, the person's clipped cap (or dark hair) completed into them, and
the rest of the new rows filled with a plain stretch of the frame's top edge. It is a prep step like `prep whiten`:
the source is never rewritten, the output is a new input that `studio.yaml` and the script point at, and the step is
recorded so it can run again.

It grew out of a prototype that drew the cap inside the render; as a prep step it needs nothing from the renderer.
The prototype's method, validation (simulated clips of 40–140 px) and blind judge scores are in
`~/sandbox/studio-next/share/cap-redraw-notes.md`. The judges there preferred the drawn cap sharp; the default here
is motion-blurred, by Adam's preference, and `--no-blur` gives the sharp one.

```bash
just prep headroom head.mp4 head-hr.mp4 --range 1858-1868 --debug   # preview 10 s, with a debug sheet
just prep headroom head.mp4 head-hr.mp4 --keep camera.edits.msm     # the cut only (+2 s a side), the rest black
```

## When to use it

A selfie or walk-and-talk where the head touches the top of the frame, for a layout that shows the frame's top
edge: a cut-out (`<Hole cutout>`, a green-screen corner), a scaled host with space above, a partial green screen
where the head breaks out of a band. Without it the person matte ends in a flat line across the cap. A full-frame
layout doesn't need it.

## What it writes

- **`OUTPUT`**: the recording, `--top` taller (25% of the height by default, or px: `--top 300`). Same width, frame
  count, frame rate, sound and timecode, so the cut's keep ranges, the transcript and the `.edits.msm` line up with
  it unchanged. The source picture sits at rows N..N+H, untouched except the first ~10 rows (of a 1080 frame)
  inside the cap, where the drawn cap is feathered in. Encoded as `prep whiten` encodes: hardware HEVC (q 80 on
  Apple Silicon; an Intel Mac's VideoToolbox has no constant quality, so 60 Mb/s), or `--x264`.
- **`OUTPUT.headroom.json`**: the source (path, size, mtime), the settings, `sourceRect` (where the source sits in
  the output), the frames processed, clipped, redrawn and `badFit` (as runs; below), the fit per frame (`top_raw`, the smoothed `top`,
  `top_drawn`, the cap's width `W`, the match error and the template frames, in px of the source frame, negative
  above it), timings, and the argv that made it.
- **`OUTPUT.keeps.json`** with `--keep`: the ranges processed and the argv, with `script: scripts/prep-headroom.py`.
  As for `prep whiten --keep`, compile replays it when the cut grows past what was processed (`ensureKeepCoverage`,
  which looks in a project's `inputs/host/`; elsewhere, run it again by hand).
  `OUTPUT.parts/` keeps each stretch's encode and the Vision mattes, so a re-run encodes only new stretches.
- **`<output stem>.words.json`**, when the input has a transcript sidecar (`<input stem>.words.json`, from `studio
  pull`): the same words restamped with the output's hash (src/sidecars.ts), as `studio audio` does for new sound,
  so compile doesn't ask for a new transcript. Not for a `--range` clip.
- **`OUTPUT.debug.jpg`** with `--debug`: four clipped frames from the deepest clip to the shallowest (before; after;
  after with the fitted outline and the old frame edge dashed), and 12 consecutive frames through the fastest
  clipped motion.

In the take record (`project.yaml`): `picture: { file: head-hr.mp4, headroom: 25% }`; `studio status` shows it, and
checks the cut against `head-hr.mp4.keeps.json` as it does for a graded cut.

## Using it in a project

Point the `VIDEO` line (and `recordings:` in `studio.yaml`) at the new file, with the same `edits=`. Compile then
treats it as any recording: its face samples, grade and person matte are made from the new file. Layouts crop it by
its own size, so a hole that covers it shows the new rows above the head; a cut-out shows only the person.

The file is taller, so a hole that fits its height draws the person smaller: by H / (H + N), 0.8 at the default 25%.
In the demo's green-screen corner (a hole 86% wide and half the height of a 9:16 frame) the head went from touching
the hole's top to sitting a little lower and smaller, with the whole cap. Make the hole taller, or use a smaller
`--top`, if the person should keep their size.

Demo (2026-12-13): `~/sandbox/studio-next/projects-headroom/` (after) and `projects-headroom-before/` (the same
script on the untouched recording), side by side in `~/sandbox/studio-next/share/prep-headroom-demo-720p.mp4`.

**Vision mattes the drawn cap as its own.** Studio's `.balanced` matte of the demo output (below), made by its render
from the 3840 × 2700 file, measured on the 281 drawn frames it covers at the matte's size (1920 × 1350):

| Over the drawn cap                                         |                                  |
| ---------------------------------------------------------- | -------------------------------- |
| Share of it inside the matte (> 0.5), median / p10 / worst | 100% / 99.8% / 80%               |
| The matte's top against the drawn top, centre column       | 1 px above (median), p90 3 px    |
| The real cap just under the old edge, for reference        | 100%                             |
| Matte in the band away from the cap (leak), median / worst | 0% / 0.6%                        |

The worst frame (80%) is mid fast bob, where the motion-blurred top is softest. So no matte of its own is written
for the drawn part: the person matte made from the new file is the cut-out, with a whole head.

## How it works

1. **The matte.** Apple Vision's person segmentation at `.balanced`, through Studio's own helper
   (`scripts/person-matte.swift`), over the stretches processed, at 1920 wide; or `--matte <grey video>`, frame for
   frame with the input (the tests use this).
2. **Pass 1, at 1920 wide.** Per frame, the head's silhouette from the matte: half width and centre per row,
   sub-pixel, from the top of the silhouette down to the brim (the last row where the pixels just inside both edges
   are dark). The head is found from the matte alone: the largest person region, its top rows' centre. A frame is
   clipped when the silhouette reaches row 0.
   - **The bank:** every second unclipped frame's outline (up to 240), normalised by the cap's width.
   - **Completion:** for each clipped frame, the hidden top and the bank template whose visible part matches best
     (half width and lean on the dome rows, the seam row weighted extra; coarse to fine; the best 3 averaged).
   - **Over time:** a centred Gaussian (σ 1.5 frames) over the top, width and profile, unclipped frames weighted
     3×; the drawn top is held within 6 px of the frame's own fit, so it doesn't overshoot at a turning point.
   - **Motion:** the head's px/frame, from the cap's centre and top.
3. **Pass 2, at full size.**
   - **The band:** the frame's top rows with the person taken out (the matte, dilated), mirrored for ~12 rows,
     then each column's colour stretched upward, blurred more the further from the frame (1 px more per row) and
     fading towards the row's broad colour (up to 80% at the top). A pole, leaves or a window frame at the edge go
     soft within a few dozen rows; before, they rose through the band as dark or green streaks. It only has to read
     as background: the layouts this is for show the person cut out.
   - **The cap:** outline from the template, seam-matched to the real row 0 and rounded at the top; colour from the
     visible cap near the edge (shading across the cap, the rim's lightening, the vertical gradient, grain matched to
     the band); a 10-row feather into the real cap; and, by default, a directional blur along the head's motion
     (0.5 × its px/frame, plus σ 0.7), fading to sharp at the seam. `--no-blur` draws it sharp.

Every length is in px of a 1080-line frame, scaled by the frame's height, so 4K is drawn at 4K.

## Measured

2026-12-13, Intel i9 MacBook Pro (Vision on the CPU: the AMD GPU gave noise after a reboot, layers.md § When the
matte is noise), one heavy job at a time, ffmpeg at 4 threads. temporal-frame `head.mp4` (3840 × 2160 HEVC 10-bit,
46 min), `--keep` with three keeps from 1852.8 s to 1874.0 s: 20.1 s of cut, 25.2 s (755 frames) processed with the
2 s pads. 316 frames clipped, 314 drawn (the other two clipped by under 2 px), bank of 155 outlines; output
3840 × 2700.

| Step                                                   | Time              | Per frame               |
| ------------------------------------------------------ | ----------------- | ----------------------- |
| Vision matte, `.balanced`, CPU                         | 226 s             | 300 ms                  |
| Pass 1: decode at 1920 + outline                       | 22 s              | outline 7.4 ms (median) |
| Fit: bank, completion, smoothing                       | 4.5 s             | 6 ms                    |
| Pass 2: decode 4K, band + cap + feather, HEVC encode   | 169 s             | 224 ms                  |
| — of which the drawing, 4K (all frames / redrawn)      |                   | 121 / 262 ms (p95 337)  |
| Join: black for the rest of the 46 min, sound, record  | ~40 s             |                         |
| **Total**                                              | **458 s (7.6 min)** | **607 ms**            |

So about 23 s of processing per second of cut at 4K on this machine, most of it Vision and the 4K decode and
encode. The matte is cached in `OUTPUT.parts/`: a re-run with other settings (or a new version of the code) took
206 s (273 ms a frame), and a re-run with nothing changed 32 s (it joins again and rewrites the record). Studio then
makes its own proxy of the output once (a 1080-line copy of the whole file, ~16 min here for 46 min, the black
frames fast) and its own matte of the stretches it uses, as for any recording.

## Limits

- **A plain, dark cap or dark hair.** The brim is found by dark pixels inside the edge (luma < 135), and the drawn
  crown is smooth fabric with grain: no stitching, seams, logo or pattern. A light cap or light hair is not
  profiled, so nothing is drawn; the band alone is added.
- **It needs unclipped frames** of the same head in the stretches processed: they are the shape it draws. With
  `--keep` the bank comes from the whole cut. A recording clipped throughout draws nothing (and says so).
- **A nub on a dip-and-return.** A shallow clip at a turning point (10–20 px hidden while row 0 is already wide) can
  show a slight shoulder for a frame or two.
- **Deep clips.** Past ~150 px hidden (at 1080) only the brim and lower crown are visible, and the height drawn is
  plausible but may not be the true one (p90 error 15 px at 140 px hidden in the prototype's validation). A cap that
  reaches past the new top is cut by it; the run warns how many frames, and a larger `--top` fixes it.
- **Three-quarter turns.** Roll follows the visible lean; yaw only through the nearest template, so a strong turn the
  bank has not seen gets a too-symmetric dome.
- **Cut below the crown.** With the head close to the lens the frame's top can cut through the forehead under
  the brim, so the seam's middle is skin, not cap, and a cap coloured from it is a skin-coloured, streaked block.
  Pass 1 checks each clipped frame's seam (`seam_skin`): skin when a bin of its middle 40% is warmer (R − B) than
  its sides by 15 or more, or the middle is as light as the brim threshold (luma 135). A dark cap is neutral or cool
  across, dark hair warm across, so only the middle against the sides counts. Those frames, grown by 6 frames a
  side with gaps under 15 frames closed (so the cap doesn't come and go), keep the plain band, no cap. The record
  counts them (`frames.badFit`, `badFit` as runs, `band_only` in the fit) and the run warns. Temporal showcase:
  341–343 s, 1815–1823 s.  In a cut-out these frames show the cap ending in a flat line at the old frame edge, and the band above the head
  is the two sides' colours joined, so a run that flips between drawn and plain changes the head's shape (seen in
  short D's sign-off, 1817–1821 s).
- **The head only.** A raised hand or another person clipped by the top is not completed; only the region found as
  the head is.
- **Black outside the cut** with `--keep`, as `prep whiten --keep`. A take both whitened and given headroom (whiten
  first, then headroom on its output) is replayed one step at a time: rerun both by hand when the cut grows.
- **macOS for the matte** (Vision), unless `--matte` is given.
