# Background plates: removing a mic (or anything) from a shot

(The 2.5D camera move builds a plate of its own at compile, from the take itself: [parallax.md](parallax.md).)

Two prep tools, upstream of Descript like `whiten` and `lut`:

- **`just prep plate`** (`scripts/bg-plate.py`) builds a person-free picture of the room from a
  recording of it. When the camera was moved between holds, it's a panorama of every position.
- **`just prep fill`** (`scripts/bg-fill.py`) takes a shot, finds where it sits in the plate, and
  fills a polygon (or a found mask) from the plate, colour-matched around the edge, the person
  always kept in front. A leak check runs over every rendered frame.

## Recording a room for a plate

Same camera, lens, focus and lighting as the shots it will fix. Sit in frame and move about
(lean left and right, stand, step out), so every part of the room is uncovered in some frames.
Move whatever you want gone out of frame (the mic arm). To cover more of the room, nudge or pan the
camera and hold each position for a few seconds. A minute is plenty.

Two things the camera does on its own, both handled:

- **Autofocus follows you out.** When nobody is in frame the lens focuses on the room, and the
  background turns sharp, which no talking-head shot ever shows. Those frames are dropped (`--sharp-ratio`)
  and kept only to fill what you never uncovered, blurred with the disc that matches the shot's defocus.
- **Exposure and shading shift as you move.** Your body shades the room and the camera re-meters.
  Each frame is pulled onto the majority's lighting with a smooth gain field (`--relight`), and the
  steps that remain where the set of frames changes are solved out in the gradient domain (`--harmonize`).

## How the plate is built

1. Sample frames every `--step` s from the given ranges; cut the person out (MediaPipe selfie
   segmenter, grown by `--grow`, unioned with the neighbouring samples' masks so motion blur goes too).
   Drop frames taken while the camera moved and frames with the room in focus.
2. Group frames into camera positions (SIFT + RANSAC homography to a position's anchor frame,
   within `--position-px`).
3. Per position: warp frames onto the anchor, relight, per-pixel median.
4. Stitch: register the position plates to each other, attach each by its strongest link to the
   base (`--base`, a time in it). Fit the lens's vignetting from the overlaps and divide it out.
   Lay the base, fill its holes from the room-in-focus frames (same viewpoint, so no parallax),
   then the other positions, each exposure-matched and feathered in where the canvas is empty.
5. Harmonize, write `plate.png` (RGBA; alpha 0 = never seen), `plate.coverage.png` (colour =
   position, brightness = frames behind the pixel, white = focus fill) and `plate.json`.

`plate.json` holds the sources (ffprobe summary), every position (times, frames, homography to the
canvas, exposure gain), the vignetting fit, what was dropped and why, the base framing's offset in
the canvas, and whatever `--meta key=value` you gave (camera, room, limits).

## Filling a shot

```bash
just prep fill shot.mp4 plate.png out.mp4 --poly "0,0 270,0 300,880 520,1060 830,1140 840,1530 500,1570 400,1720 0,1740" --debug
# check out.compare.png, then drop --debug
```

The shot's person-free background (median of a frame a second) is registered into the plate, away
from the polygon (the mic isn't in the plate), and that part of the plate is warped onto the shot,
with the vignetting put back. The log prints the inlier count and median residual: under 2 px is a
good registration. `--no-register` for a plate already in the shot's framing.

## Limits

- Parallax: a homography is exact for a camera that only rotates. A camera slid sideways shows
  near things (the plant) shifting against far ones, as soft doubling where positions meet. The
  base position, which talking-head shots match, has none.
- Lighting is the recording's. The ring match fixes a global colour shift around each fill, not
  light that has moved (morning vs evening sun through the blinds): re-shoot the plate then.
- Furniture moved since the recording shows up as a difference: rebuild.
- Whatever stands behind where you sit and never moves (the chair) is in the plate there.

Flaws to expect, seen in a real build:

- Near objects are a little soft, or slightly doubled, where a panned position joins the others: parallax.
- Small faint lighting notches remain where the harmonize step couldn't tell a lighting step from
  a real edge.
- The focus-fill patch behind your lower body is a disc-blurred approximation of the shot's defocus.
- Stored with vignetting divided out, so the corners look brighter than any shot; fill puts it back.

## Storing a plate

The plate replaces the room recording: the recording needn't be kept, so the PNG is the asset. Keep it with your
own media, not in Studio:

| File                 | What                                                                           | Storage |
| -------------------- | ------------------------------------------------------------------------------ | ------- |
| `plate.png`          | The panorama plate (about 5000×2500 RGBA from a 4K camera)                     | DVC     |
| `plate.coverage.png` | Which position / how many frames made each pixel                               | DVC     |
| `plate.json`         | Sidecar: source (ffprobe summary), positions, vignetting, camera, date, limits | git     |
| `preview.jpg`        | Small preview of the plate and coverage                                        | git     |

A build from a 69 s 4K room recording:

```bash
just prep plate --out plate.png --base 10 room.mp4:5.5-40 room.mp4:54.5-57.5 --meta …   # meta values in plate.json
```

Pick ranges that leave out anything you want gone from the plate: this build used 5.5-40 and 54.5-57.5 s, skipping the stretches with the mic arm in frame. To
rebuild, record the room again (see above): the recording itself isn't stored.
