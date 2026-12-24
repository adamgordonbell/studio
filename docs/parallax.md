# The push with depth: a 2.5D camera move for desk shots

A locked-off desk talking head is a still picture of a room with a person in it. The slow zoom (`camera slowZoom`)
scales the whole picture, which reads as a zoom lens. A camera that moves towards the person shows something a zoom
cannot: the person comes forward and the room behind moves less. `parallax=` draws that move. The person (the
recording cut out by its person matte) takes the whole push, the room takes `1 − parallax` of it, and the room can go
out of focus (`dof=`), so a static shot reads as a camera dollying in.

```
> // the person 1.00 → 1.15, the room holds: a dolly in, aimed at the eyes
> camera push
> // 1.00 → 1.06 on the person, 1.00 → 1.042 on the room, the room going soft over the first 2 s
> camera slowZoom breathe=off amount=0.06 parallax=0.3 dof=on rack=2
```

The markup is in [msm-spec.md § Camera moves](msm-spec.md#camera-moves-camera-push-punch-vertigo-arc-pullout).

## Why it works for desk shots

The person moving forward uncovers room that was behind them. For a desk shot the camera is locked and the room
holds still, so a clean plate of the room can be built once per recording, from the samples where the person has
leaned off each part of it. What the push uncovers is then real room, not a guess.

## Moves

Five named moves, each a push with a preset (`src/camera-moves.ts`); any argument on the line overrides the preset's.
They came out of two exploration reels on the pulumi delivery take (2026-12-13,
`~/sandbox/studio-next/share/parallax-explore-720p.mp4` and `parallax-explore-2-720p.mp4`): the subtle 6% push of the
first version reads as a zoom lens, and the stronger moves are the ones worth having.

| Move             | What it is                                                                                   | Preset                                                                       |
| ---------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `camera push`    | a dolly in: the person comes in, the room holds                                              | 15%, parallax 1, eased in across the window                                  |
| `camera punch`   | a punch on a word: fast, eased out, motion blurred, the room receding as the person comes in | 35% over 0.27 s (8 frames), parallax 1.5, `mblur=1`; the room from 1.21 to 1 |
| `camera vertigo` | a dolly zoom: the person holds, the room comes from 1.6 to 1                                 | `amount=0 room=1.6,1`, eased in and out                                      |
| `camera arc`     | the person drifts across and comes in, the room drifts the other way                         | 10%, `drift=0.12 roomdrift=-0.06 free=on`, the room pre-zoomed to 1.15       |
| `camera pullout` | the way back: from where the move before it ended to rest                                    | eased in and out; on its own, from 20% in                                    |

- **Push: 15%, parallax 1.** Of the full-frame comparison (`share/parallax-fullframe-compare-720p.mp4`) Adam picked 15%
  with the room held still; 25% at the eyes held up too (`camera push amount=0.25`). At 40% the room plate holds but
  the face starts to soften (the recording is upscaled); at 60% the forehead leaves the frame.
- **Punch: not parallax 1.** A fast push at parallax 1 has the person jump against a still room and reads as a
  lunge. Flat (`parallax=0`) is the classic whip zoom; parallax 1.5, the room receding as the person comes in, was the
  most dynamic. A parallax over 1 shrinks the room, so it starts big enough (`room=`) to end covering the frame. The
  motion blur is a zoom blur about the eyes, per plane (§ Punch blur). It needs a move with depth (`parallax=0` drops
  it).
- **Vertigo, arc: start on a cut.** Both start with the room magnified (1.6, 1.15), so they jump unless the picture
  changes there anyway. Compile warns when one does not start on a seam, a camera change or a cutaway (§ Exits).
- **Aim.** Every move scales about the eyes: the face bounds' centre, 30% down the face box (on the pulumi take 55%
  30%, where the exploration aimed by hand). `origin=` replaces it. The head never leaves the top of the frame: the
  origin moves up as far as it must for the hair (0.65 of the face box's height above it: the box's top is
  mid-forehead, and the person matte put the hair 0.53–0.64 above it on two desk takes) to stay 2% clear at the scale
  the frame is drawn at, so at 1.6 the frame tilts down rather than cutting the forehead off; a head already nearer
  the top than that keeps its place. An `origin=` is moved up the same way. A 9:16 frame cropped from a 16:9 recording
  aims and keeps the head the same way, the eyes' x taken across the part of the recording it shows (on the KubeCon
  take, a punch about the eyes took the top of the hair off at 1.15 until this held there too).
- **The mic arm.** A near layer moves `1 + parallax` times the person: at 15% and parallax 1 that is 30%, and in the
  exploration it flew past the person (gone in two frames on a punch; a fade-out left a ghost of it mid-move). A move
  where it would travel more than 8% further than the person, with a parallax over 1, or with a room set by hand,
  leaves it in the room (`near=off`) unless the line says `near=auto`.
- **Tried, not built:** a roll with the arc (`rot=`) reads as a camera tilt, fine at 3°; the near layer fading out.

### Punch blur

`mblur=` (the punch's 1, about a 180° shutter) blurs each plane by how it moved over the frame (`motionBlur` in
`src/compositor/video-geometry.ts`):

- **A zoom blur for its change of scale.** The amount is the plane's growth across the shutter, `k/2 × |ln(s1/s0)|`
  (s0 its scale a frame earlier; before the move, the flat camera's), capped at 0.15. Each pixel of the plane is
  averaged along its line to the eyes, the point the move scales about, as if the plane were scaled by 1 → 1 + amount
  (`renderer/src/zoomblur.rs`, one runtime shader, `shaders/zoom_blur.sksl`): a streak is the amount times the
  pixel's distance from the eyes, nothing at the eyes and longest in the corners. Within the face's height of the eyes
  (`clear`: the face bounds' height at the camera's scale) the amount fades in by a smoothstep, so the face stays
  sharp. The room, shrinking as the person comes in, streaks by its own amount.
- **Per plane.** The ops of a plane carry one `zoomBlur` group (`video:zoom:room` for the room and the plate cut into
  it, `video:zoom:person`, `video:zoom:near`); the renderer draws each group into one layer and blurs that, so the
  person's edge streaks out over the room by the person's amount and the room by its own. One pass over the
  composited camera would give the room the person's streak, 1.5–2× too long on the pulumi punch's later frames.
- **Over the punch.** Ease out: the first frame moves the most and has the longest streak, the next ones fade as it
  settles, and at rest there is none (under 0.0015, 2 px in a 1080p corner, nothing is drawn). On the pulumi take
  (origin 56% 31%) the person's amount over the eight frames is 0.052, 0.038, 0.026, 0.017, 0.010, 0.005, 0.002, 0;
  the room's 0.068 (it jumps to 1.15 on the first frame), 0.024, 0.018, 0.012…: about 70 px of streak in the corner
  furthest from the eyes on the first frame. Before 2026-12-13 the first frame got no blur at all (the frame before
  the move has no depth, so there was no travel to measure).
- **A drift** (an arc) is still a directional layer blur, as long as half its travel.
- **Why not the old blur.** It was a directional Gaussian per plane, sized by the frame edge's travel and capped at
  14 px: the same everywhere, face included, so it read as the lens going out of focus. A fresh Opus judge, shown
  five-frame strips of both unlabelled, scored the zoom blur 5/5 for camera motion and 4/5 for artefacts ("radial,
  zero at the eyes, stronger toward the edges… what a fast zoom puts on film"; a slight sharp-face-over-streaked-room
  look, faint smearing at the plant's leaves), the old one 1/5 and 2/5 ("the signature of defocus, not motion").
  Side by side: `~/sandbox/studio-next/share/radial-punch-720p.mp4` and `radial-punch-sheet.jpg`.
- **Shader, not copies.** Drawing a plane N times scaled and averaging the copies (what the zoom transition did)
  redraws a picture through a matte with morphology filters per copy; the shader reads the finished layer once per
  tap: one tap per 1.5 output px of the longest streak, 4 to 64, each offset by a per-pixel fraction of a step so the
  taps show as grain, not steps. The zoom switch transition now uses the same shader
  ([transitions.md § Whip and zoom](transitions.md#whip-and-zoom)).
- **Preview.** The blur is an effect on the draw list's ops and a filter in `draw.rs`, so the export and the native
  preview draw it with the same code from the same list (`tests/preview-parity.test.ts` checks the groups;
  `studio-preview --dump-frames` against `studio-render --png-dir` on the pulumi punch's frames 347, 348 and 350:
  identical).

## Exits

A push that resets mid-sentence is a jump cut. A long video needs its moves to end somewhere invisible, so the planner
plans each move's way out (`planExits` in `src/planner/zoom.ts`):

1. **Hold to the next cut.** A move holds its end framing past its window until the picture changes anyway: a seam in
   the edit, a camera change (another recording or layout), a cutaway (`shot` full frame) or a full-frame card
   (`title-card`, `list-section-intro`). The next camera starts there. A cut up to 1 s before the window's end, in the
   pause before the next paragraph's first word, counts: a paragraph's camera line starts on its first word, and on
   the pulumi take the seam sits about 350 ms before it.
2. **Else ease out.** With no such change within 15 s (`hold=` on the line sets it), the move eases back to rest over
   1.5 s from the pause the window ends in (a gap between words of 250 ms or more), or the next one.
3. **Or say so.** A `camera pullout` after a move starts from where that move ended (its scale, its room, its drifts),
   so `push`, `pullout`, `push` one paragraph each breathes in and out with no reset.

A camera window the hold outlasts never shows, and compile says so. The move's framing (its origin, aimed at the eyes)
travels with its zoom segment, not its camera window, so the point it scales about does not jump when the next
window's camera takes over mid-hold. The plain `camera slowZoom breathe=off` keeps its old behaviour: it resets
wherever its window ends.

## The planes

```
camera window with parallax=/dof= ─▶ planner: the zoom track's breathe segment carries `depth`
                                                 │
compile: applyMattes (the person matte over the windows) + applyParallax (the plate, stamped as props.plate)
                                                 │
evaluate(): the camera op ─▶ parallaxOps (src/compositor/parallax.ts)
   room    the camera's picture at the room's scale, blurred by dof            picture, plane "room"
   plate   the plate, same crop and dst, through the matte grown 12 px         occluder over a still, plane "plate"
           (+ 3 blur sigmas) and feathered 4 px; graded as the recording, × the window's match gain
   person  the camera's picture at the person's scale, through the matte       occluder, plane "person"
           eroded 1.5 px and feathered 1 px
 with a near object (§ Near):
   hide    the far plate at the room's geometry, through the near mask grown    occluder, plane "plate",
           8 px and feathered 3, between room and plate                         after room
   near    the plate as built, through the near mask eroded 1 px, at the        occluder, plane "near", last
           near scale
```

- **Scales.** The slow zoom's part of the scale (`breath`, from `zoomPartsAt` in `src/zoom.ts`) is split: the person
  gets `breath`, the room `1 + (breath − 1)(1 − parallax)`. Punch-ins (`jump`), `zoom=` and the seam punch multiply
  both, so a punch-in is still a cut to a tighter camera, not a dolly. Both scale about the camera's `origin=`
  (`center 40%` by default, about where a desk shot's face is).
- **The room by hand.** `room=a,b` sets the room's scale at the start and the end of the move in place of the
  parallax's share: `1.6,1` is a dolly zoom, `1.15,1.15` a room pre-zoomed so it can drift. A parallax over 1 gives a
  room smaller than the frame at the end, so it gets a `room=` that ends at 1.
- **Drift.** `drift=x,y` moves the person that fraction of the frame across the move and the room `1 − parallax` as
  far (`roomdrift=` sets the room's own). A plane is never moved so far that it uncovers the frame's edge
  (`shiftCovering`): drift needs a push to have room to move in. With `free=on` the person is not held back: the matte
  bounds them, and the plate fills the strip of room they leave.
- **Why the room is the recording, not the plate.** The plate is a still. Drawing the room from the recording keeps
  everything in it live (a screen, a lamp's flicker, the person's shadow, exposure drifting over a take); the plate is
  only cut in where the person is, through a grown matte, which is where the room-scale picture still shows the
  person. Only the thin band between that grown matte and the person-scale person shows plate.
- **Edges.** The person's matte is pulled in 1.5 px: its soft edge carries a little of the room as the recording
  saw it, which now sits a few px off the room plane, and eroding hides most of that fringe. The plate's matte is
  pushed out past the room picture's own image of the person (and past the smear of it when the room is blurred).
  Both are dilate/erode and a Gaussian on the matte in the renderer (`MatteRef.grow`, `feather`; `edge_filter` in
  `renderer/src/layers.rs`).
- **Depth of field.** The room plane and the plate carry a content blur of `dof` px (of a 1080-tall frame), so the
  person stays sharp against a soft room. `rack=` brings it in from sharp over that many seconds, smoothstepped from
  the start of the camera window: a rack focus onto the person.
- **Layers behind the person** (`behind=person`, [layers.md](layers.md)) sit between the room and the person: the
  occluder over them is the person plane again (`insertOccluders`), so text set behind the person rides at the room's
  depth. Captions and type in front ride with nothing: they are on the screen, not in the room.
- **Near.** A static object in front of the person (a mic arm) is a third plane, in front of the person, at
  `1 + (breath − 1)(1 + parallax)` and `1 + parallax` times the person's drift: as far past the person as the room
  falls short of them, so at `parallax=0.3` it moves 1.3× the person. § Near.
- **No plate, no matte frame, mid-switch:** the frame is the camera's one op, as the slow zoom drew it. Nothing
  breaks where analysis is missing; it just has no depth.

## The clean plate

One per recording, cached by picture hash beside the person matte (`<cache>/analysis/<hash>.plate.png`,
`.plate.coverage.png`, `.plate.json`). `src/tools/plate.ts` runs it at compile; `src/tools/helpers/parallax-plate.py` (a uv
script: numpy, OpenCV) does the work.

1. **Samples.** One frame every 4 s over the whole recording (24 to 60 of them), plus three in each window the move is
   drawn in. The whole recording, not just the windows: in ten seconds a desk talker barely moves, but over a take
   they lean, turn and sit back, uncovering most of what is behind them. Each sample is cut out by the Vision person
   matte of that one frame (`src/tools/helpers/person-matte.swift` on a 30 ms stretch), grown by 2.5% of the width for hair,
   motion blur and the person's shadow. A blank sample (one flat colour: the camera off, a black lead-in before the
   take) is left out: the matte finds no person in it, so it would pass for room everywhere and paint the plate near
   black where the person always sits. (The kubecon agents take opens on 141 s of flat dark frame: a third of its
   samples, and the dark halo round the head of the first cookbook check.)
2. **Camera positions.** Each sample's room is registered to the first by phase correlation on the pixels neither
   one's person covers, and samples within 2 px (at 1920 wide) of each other are one camera position. A camera bumped
   mid-take makes two. The plate is built from the position the windows were shot in (the one holding most of their
   samples), and its samples must hold within 2 px at the 90th percentile, or compile warns and draws the plain slow
   zoom. Each window's own frames are then registered to the finished plate: a window more than 2 px off it was shot
   after the camera moved, goes in `moved`, gets no match, and is drawn flat, with a warning. A plate cannot stay put
   behind a camera that moved. (The pulumi delivery take is such a case: steady to 0.6 px for its first 700 s, then
   bumped 2–4 px with a slight turn; measured on the frame's person-free side strips.)
3. **Exposure and the median.** Each sample is scaled per channel onto a first median (webcams re-meter as the
   person moves), then the plate is the per-pixel median of the samples where the room shows.
4. **Holes**, where the person never moved off the room (behind the torso, usually):
   - **An image model** when `GEMINI_API_KEY` is set (`src/tools/helpers/plate-inpaint`, a uv script: one call per recording,
     cached): the sample with the most room in view, with "Remove the person; fill in the background". The answer is
     registered to the plate (an affine ECC fit on the room both show), colour-matched on a ring around the holes,
     and only the holes (feathered, a little past them) are taken from it. A fill more than 25 grey levels from the
     plate around the holes is not used. The model is `gemini-3-pro-image`: it keeps the room as out of focus as the
     shot has it. `gemini-3.1-flash-image` (`plate-inpaint --flash`) is quicker but redrew the kubecon room in sharp
     focus, which no talking-head shot shows. `STUDIO_INPAINT_MODEL` names another. On kubecon (30% of the frame
     never uncovered in 33 s) the Pro fill came back in about 20 s and sat 5 grey levels from the plate around the
     holes after matching; on pulumi 4 levels.
   - **OpenCV's inpaint** (Telea) otherwise, or with `STUDIO_PLATE_INPAINT=cv`. Blurry, but the holes are mostly where
     the person always is, so only their edge ever shows. When the image model was tried and failed (out of credit,
     no image, a fill too far from the plate), compile warns with the reason (`fillFailed` in plate.json) and uses
     this.
   - **Your own plate:** `<recording>.plate.png` beside the recording (`media/head.plate.png` for `media/head.mp4`)
     is used as it is, in place of all of the above. A photo of the empty room from the same camera, or a plate
     cleaned up by hand. Its content hash is in the cache key, so changing it rebuilds.
5. **Matches.** For each window, the gain per channel that brings the plate to the recording there, read on a ring of
   room 1.2–6% of the width around the person, where the plate shows. It goes into the plate op's grade, so the plate
   follows exposure drift over a long take. A window where the plate is not clean just inside the person's outline,
   the 3% band the move uncovers, goes in `unusable`, gets no match, and is drawn as the plain slow zoom with a
   warning instead of with a halo: there, the plate (median over the band) is more than 15 grey levels darker or
   lighter than the room just outside, carried inwards by a blur. A clean plate measures 4–7; the blank-sample plate
   of the agents take measured 20–41. A new window only adds a match (`parallax-plate.py match`), it does not
   rebuild the plate.

## Near

A mic arm on a boom in front of the desk is nearer than the person, but the person matte leaves it in the room, so
with two planes it moves less than the person: backwards. With `near=auto` (the default on any move with depth) the
plate is searched for such a thing once, when it is built, by `src/tools/helpers/plate-near.py`:

1. **Depth** on the plate: Depth Anything V2 Small (relative depth; only a near/far split is used). The plate has no
   person in it, so the nearest things left are in front of where they sit.
2. **Near objects** are the parts past halfway from the room's median depth to its nearest point, kept when each is
   at least 1% of the frame, was seen by the plate's samples (coverage > 0 over 80% of it: not something the image
   model drew where the person sat), and is an object rather than a wall coming toward the camera: across its edge
   the depth falls by at least 30% of the room-to-nearest range (a near wall ramps instead). On the pulumi take the mic
   arm is kept (6.6% of the frame, step 0.52); on kubecon the side wall at the left edge is left in the room (step 0.05).
3. **The room behind it**: the plate with the object painted out, a little past the mask (1% of the width), filled as
   the plate's holes are, by the image model ("remove the microphone, its arm and mount") aligned and colour-matched,
   else OpenCV. The pulumi fill came back 1.4 levels from the plate around it.

Files, beside the plate: `<hash>.near.json` (what was found, or nothing), `<hash>.near.png` (the mask, grey, the
plate's size) and `<hash>.plate.far.png` (the plate without it). Found again when the plate changes. Your own mask,
white on the near object, goes beside the recording as `<recording>.near.png` and is used as it is (still painted
out). `near=off` on the camera line keeps the object in the room.

The near layer is a still (the plate's picture of the object), so an object that moves or that the person touches
does not belong here; a static mic arm does. Its mask is a still matte (`MatteRef.still`), read once like a still
picture. A layer behind the person is drawn under it too: the near layer comes again after the person
(`insertOccluders`).

## Cost

Measured 2026-12-12 on the Intel i9 / Radeon Pro 5500M, with other agents' renders running (load average 50–110),
so read the times as upper bounds. Analysis runs only for recordings a move with depth is drawn on, and the matte
only over the windows it is drawn in, as for a layer behind the person.

|                                                                | kubecon-promo (33 s take, 4K)                                                                                                                                                | pulumi delivery (16.9 min take, 4K)                                                                  |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Person matte over the windows (`.balanced`, on the 1080 proxy) | 34 s of take, 1005 frames: 163 s (162 ms a frame, 98 in Vision)                                                                                                              | 49 s in 5 stretches, 1475 frames: 237 s (161 ms a frame)                                             |
| Plate: sample mattes + build, once per recording               | 30 samples; 121 s at compile, 105 in the script (decode 9, median 15, fill 17 including the image model's ~20 s round trip, the rest reading the sample mattes and matching) | 84 samples in 2 camera positions, 36 in the plate's; 279 s at compile, 172 in the script (decode 39) |
| A new window later                                             | its matte, plus a match: three frames, seconds                                                                                                                               | the same                                                                                             |
| Image model                                                    | one call per recording (Gemini 3 Pro Image)                                                                                                                                  | one call                                                                                             |

Render, native, a clip at 1920 × 1080 from the proxy, end to end (pipeline check, decode, draw, x264):

| Clip                       | A slow zoom     | B push, parallax 0.3 | C push + dof, rack 2 s |
| -------------------------- | --------------- | -------------------- | ---------------------- |
| kubecon shot 1, 581 frames | 45 s (12.9 fps) | 59 s (9.8 fps)       | 70 s (8.3 fps)         |
| pulumi shot 2, 574 frames  | 29 s (19.8 fps) | 32 s (17.9 fps)      | 42 s (13.7 fps)        |

Near (once per plate, pulumi): Depth Anything V2 Small 15–60 s on the CPU (model load and the machine's load; 6 s
unloaded), the image model's fill 17 s; 40 s at compile in all. A near layer adds two still-masked plate draws per
frame; the pulumi shot's clips (238 frames) took 30–41 s for every variant under load, the near layer in the noise.

The punch's zoom blur, on the pulumi punch's four fastest frames at 1080p, Metal (Radeon Pro 5500M, load average
85, so an upper bound): two filter passes a frame (the room with its plate, the person), 21–59 taps; the frame's GPU
work (seen as readback) 39 → 66 ms, about 27 ms more on the punch's eight frames and nothing elsewhere; the CPU-side
draw 4 → 7 ms.

A move with depth draws the camera's picture twice (room and person), a still plate, and a matte frame twice through
morphology filters; `dof=` adds a content blur on two full-frame layers. Roughly 10–30% more render time for B and
45–60% for C on these clips; the 238-frame pulumi shot 1 took 13 s in all three. A 4K render pays the same ratios
on four times the pixels.

## How strong

A blind judge (a fresh model, start/end stills and four-frame strips, shuffled and unlabelled, scoring "a real camera
moving through the room, or a flat zoom" 1–5) on one shot from each demo take, 2026-12-13:

| Variant                                     | kubecon | pulumi |
| ------------------------------------------- | ------- | ------ |
| A `camera slowZoom amount=0.06 breathe=off` | 2       | 4      |
| B `camera push parallax=0.3`                | 3       | 1      |
| D `camera push amount=0.10 parallax=0.6`    | 4       | 3      |
| E `camera push parallax=0.3 drift=0.025`    | 2–3     | 2      |

No artefacts seen in any. On kubecon the order is the one the planes predict. On pulumi it was not: the judge read the
mic arm as the nearest thing and scored scale by it, and the mic was then in the room plane, so the stills rewarded
the flat zoom. A drift with no turn read as a pan.

Pulumi again with the mic arm as a near layer (§ Near), the same judge, five samples shuffled, the v1 renders as
controls:

| Variant                       | realism | artefacts                                                      |
| ----------------------------- | ------- | -------------------------------------------------------------- |
| A slow zoom                   | 2–3     | none                                                           |
| B parallax 0.3, no near layer | 1–2     | none                                                           |
| B parallax 0.3 + near         | 3       | none                                                           |
| D parallax 0.6, no near layer | 2       | none ("the nearest thing moves no more than in the flat zoom") |
| D parallax 0.6 + near         | 4       | the arm's strap leaving the frame edge (real, not a defect)    |

D + near was its pick: "the only one where near things clearly move more than far things". With the near layer D
wins on both takes. The defaults stay at 0.06 and 0.3, the subtle end the brief asked for; for a move people should
notice, `camera push amount=0.10 parallax=0.6` held up with no artefacts on both.

The named moves on the pulumi delivery take (2026-12-13, a fresh Opus judge, five-frame strips shuffled and
unlabelled, told the person and room are separate layers and that dolly zooms and arcs are on purpose):

| Move               | realism | what it saw                                                                      |
| ------------------ | ------- | -------------------------------------------------------------------------------- |
| push, then pullout | 5       | none                                                                             |
| push               | 4       | none                                                                             |
| punch              | 3       | the blur believable; the mic, the nearest thing, stays at the room's scale       |
| arc                | 3       | the mic rides the room, its arm cropped off at the left; a soft patch of plate   |
| vertigo            | 2       | the room soft at 1.6×; the mic leaves and comes back; the matte lags a fast hand |

(The punch here had the old directional blur; § Punch blur judges the zoom blur.) The fault in every move that shows is the mic on the room plane: the near layer is off at these amounts because it
flew past the lens (§ Near). A punch with `near=on` is the next thing to try.

## Preview

The native preview (`preview --engine=native`) draws the moves as a render draws them: the room, the plate, the
person and the near layer, each at its own scale and drift, the depth of field and the punch's zoom blur. Its draw
list is evaluated with the export's own context (`src/render/draw-context.ts`), and the window decodes what each op
needs through the export's own function (`renderer/src/needs.rs`), so it draws what `studio still` draws, pixel for
pixel, from the 1080p proxy. Before 2026-12-13 the window skipped the matte of an occluder whose picture is a still,
so the plate was never drawn: the band round the person showed the room picture's own image of them, and on an arc,
whose person drifts off the room, a second person.

What the preview leaves out is listed in one place, `QUALITY` in `src/render/draw-context.ts`: it reads the proxy, not
the recording, and draws the matte level compile made (`.balanced`), not `STUDIO_MATTE_FINAL`'s. Measured on
cam-moves (pulumi delivery take, 2026-12-13): preview frames dumped headless (`studio-preview --dump-frames`) against
`studio still` at the same frames are identical (8 frames: push, punch mid-blur, vertigo, arc, flat); against a
full-quality render from the 4K recording, PSNR 42–51 dB, mean difference 0.4–1.3 levels, under 0.06% of pixels
more than 16 levels off, all of it fine detail the proxy does not carry. The preview plays the punch and the vertigo
at 29.9 fps with no frame dropped (draw p50 3 ms, i9 / Radeon Pro 5500M at load 15–20). Remotion still draws every
move as a plain zoom of the whole picture at the person's scale.

## Limits

- **Locked-off shots only.** A camera that moved, a handheld shot or a pan is refused (drawn flat), not tracked.
- **Two planes and a near one.** The room is one flat plane; a near shelf moves with the far wall. Only an object
  clearly in front of the room becomes the near plane. § Depth below.
- **One person.** Vision's person matte takes everyone in frame as one person; an object the person holds is in or out
  of the matte as Vision decides (a mug usually in, a mic arm usually out).
- **Near objects are stills.** A mic arm found on the plate moves as its own plane (§ Near), but from the plate's
  picture of it: a mic that is moved during the take, or a hand on it, is wrong in that stretch. A near object
  joined to the person (a desk under their arms) is not searched for in the person's area.
- **The person's shadow on the wall** moves with the room, not with the person. Small at 30% parallax.
- **Plate band.** Without `dof=`, a band a few px wide around the person shows plate rather than live room; where the
  room is busy (a monitor playing video behind the person) that band is still. Under `dof=` it is soft and wider.
- **The fringe.** The matte is `.balanced` (512 × 384, scaled up): its edge is soft, and on hair against a bright wall a
  faint light fringe can show; `STUDIO_MATTE_FINAL=accurate` makes the final render's matte sharper.
- **macOS only for analysis** (Vision), as the person matte is.
- **Vision on the GPU can return noise.** On one Mac after a reboot the person matte came back as blocky streaks for
  every frame (a chunk about 130 MB against about 3.5 MB for a good one), the same on every run; Vision on the CPU
  (`usesCPUOnly`) was clean. Nothing checks for it yet: a parallax render with streaks across the person means a
  bad `out/analysis/*.person.*.mp4`.

## Depth: a room with depth instead of one plane

Tried, not built. Depth Anything V2 Small (`depth-anything/Depth-Anything-V2-Small-hf` through transformers, torch
2.2.2 on the CPU: the last torch for Intel Macs) on the kubecon plate at 1920 × 1080: 9 s to load, 4.4 s to run.
Its map is plausible: the window frame on the left and the bench nearest, the two plants in the middle, the shelves
and the wall behind them furthest.

The trial warped the plate at the end of a 6% push with parallax running from 0.6 at the farthest pixel to 0.15 at
the nearest (instead of 0.3 everywhere) and compared it with the flat plane:
`~/sandbox/studio-next/share/parallax-depth-vs-flat.jpg` (depth map, flat, with depth, difference ×4).

- **Against the flat plane, things move 5 px (median) and up to 20 px** at the frame's edges, at 1920 wide, by the
  end of the push. The difference is all at edges: the plants and shelf uprights slide a little against the wall.
- **Behind a person and a defocused room it is hard to see.** The room in a desk shot is already soft, the person
  covers its middle, and the move is 6% over 10–20 s. In playback the flat plane already reads as depth; the extra
  slide of the plants is a second-order cue.
- **What it would cost to build:** the room as a mesh (or a per-pixel displacement shader) in the renderer, with the
  depth map as another analysis sidecar, and the room's own disocclusions (behind a plant leaf) filled. The flat
  plane needs none of that.

Worth it for a wider move (a 15–20% push, a drift) or a room with a strong near object (a desk edge, a lamp in the
foreground). For the subtle desk push it was asked for, the flat plate is enough.
