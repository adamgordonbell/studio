# Image collage

Photos, product shots and screenshots that pop in around the speaker while they talk, behind their head and
shoulders, building up a collage. `collage` is a verb like `type`: it lists its images, and each one enters on the
spoken word that names it. Only the native engine draws it (the default; Remotion leaves it out). The person matte
it goes behind is [layers.md](layers.md)'s.

```
Every September **I race my friend Malcolm in a trail race and every year he has beat me.**
> [1]: collage collage/race-trail.jpg collage/race-finish.jpg collage/race-smile.jpg at="race/trail/beat"
```

It is the look of Oren John's talking-head Shorts. The numbers come from measuring 11 of his images
(`~/para/projects/studio-next/research/r15-oren-image-collage.md`).

## Writing a block

- **Images** come first, before any `key=value`, in the order they arrive. Paths resolve like any media name
  (as written, else under `media/`, extension optional). At most 8. A PNG with alpha is a cut-out: drawn without a
  box, edge or shadow.
- **When each enters.** An image enters one frame before its word (Oren: median −0.01 s, within ±0.1 s):
  - `at="race/trail/-"`: the word for each image, in order, matched forward from the cue (a repeated word binds to
    its next use). `-` or a missing part leaves that image to the next rule.
  - Otherwise a word of the **file name** heard in the block: `wd40.png` on "WD-40", `race-trail.jpg` on "race".
  - Otherwise the images are spread over the block's first half, or `stagger=0.4` seconds apart.
  - An image whose word comes before the cue waits for the block.
- **How long.** A range anchor (several bold words) is the natural length, as with `type`: the block holds until
  the last bold word ends, then every image leaves together. `pad=` and `dur=` work as on any overlay. Oren holds an
  image 0.8–4.3 s (median 1.6) and clears them at a sentence end.
- One block's images are one collage: they add up, and leave together. Start a new block for the next sentence.

| Argument      | Does                                                                                                                               |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `at=`         | the spoken word each image enters on, `/` between them                                                                             |
| `stagger=`    | seconds between images no word times (default: spread over the first half of the block)                                            |
| `look=flat`   | the default: square corners, no edge, no shadow, upright (Oren's talking-head look)                                                |
| `look=card`   | rounded corners, a white edge, a soft shadow, tilted 1.5–5° (his conference-talk cards); also changes the default `in=` and `out=` |
| `in=cut`      | there at once (the default; every Oren image does this)                                                                            |
| `in=pop`      | up from nothing in two frames while it settles from 92% (0.2 s; the default with `look=card`)                                      |
| `in=scale`    | grows from nothing with a little overshoot (0.25 s)                                                                                |
| `in=slide`    | in from the nearest side of the frame (0.3 s)                                                                                      |
| `in=flash`    | a cut under a white flash that fades (0.2 s)                                                                                       |
| `out=cut`     | every image gone at once at the block's end (the default)                                                                          |
| `out=fade`    | they fade out over 0.15 s                                                                                                          |
| `out=drop`    | they drop down and fade over 0.15 s (the default with `look=card`)                                                                 |
| `place=wide`  | one big picture across the top (0.74 of the width, at most 2.6 face widths), the head in front of 12–30% of it                     |
| `size=`       | a factor on every image's size (0–3, default 1)                                                                                    |
| `stack=yes`   | each image lands partly over the one before (12–40% of it), a pile, instead of keeping apart                                       |
| `seed=`       | the tilt's seed, with `look=card` (default 7)                                                                                      |
| `behind=none` | in front of the person instead (`behind=person` is the default)                                                                    |

## How it is placed

Once per block, in the compositor (`src/compositor/collage-layout.ts`; numbers in `COLLAGE`), so an image never
moves while it is up, and an image already placed keeps its place when the next one arrives (the images are placed
greedily, in the order they enter).

- **The face** comes from the face samples over the block, mapped through the picture that shows the recording (as
  for `type`). **The person** is the matte grid `type` uses: six frames of the block, a 10 px grid
  (`src/compositor/type-matte.ts`, made before the draw list is written), the worst frame counting. Without a
  matte the face box stands in for the head and shoulders.
- **Size.** A side image covers about 0.8 of the face box's area (Oren: 0.67–0.92 face widths by 1.0–1.3 face
  heights), its height kept within 10–34% of the frame and its width within 36%. Every place is tried at 100% down
  to 50%, with smaller costing more.
- **Where.** Every position on a grid of 1.25% of the frame, inside the margins (portrait: the top 17%, where every
  Oren image tops out, and below 62%, above the captions; landscape: 5% and 90%) is scored:
  - **The face stays clear**: no image over the face box (inset 10% at the sides and 20% from the top, so the
    forehead may be behind an image the hair hides). A place is refused outright.
  - **The person hides 2–12%** of a side image (Oren: median 3%), never more than 25%; with `place=wide`, 12–30%
    (max 36%). So the hair or a shoulder takes a corner, and it reads as behind him.
  - Close to the head, up by it rather than down by the chest, on **one top line** with the first image, and on the
    other side of the head from the image before (Oren's pairs).
  - **Apart** from the images already up, with a small gap, unless `stack=yes`.
- **Any framing.** The rules are in face units and frame shares, so a tight landscape webcam (a face 40% of the
  height) gets images beside the head at eye level and a 9:16 Short gets them above the shoulders. If nowhere is
  clear, the image goes at half size in a top corner, away from the image before.
- `STUDIO_COLLAGE_DEBUG=1` prints each block's places: box, hidden share, scale, tilt and the word each image
  entered on.

Each image is a still picture op (`src/compositor/collage.ts`) carrying the entry's `behind`, so the person's
occluder is drawn after them ([layers.md](layers.md#how-it-draws)). A white flash is a fill op over the image.
The layer is its own (z 1), right above the camera and under shots, so a cutaway covers it.

## Preview

`motion preview --engine=native` shows collages as the export does: the preview's draw list loads the mattes and
reads the matte grid (`src/render/preview-list.ts`), and the preview window decodes each occluder's matte as one
more video and cuts the person out with the export's own code (`renderer/src/bin/studio-preview/app.rs`). Layers
behind the person (any `behind=person` cue) now show behind in the preview too.

## Not done

- **The camera moving under a block.** The layout is frozen; a zoom or a slow push grows the head over it. The worst
  matte frame is what is scored, so a slow zoom hides more than the band only at the block's end.
- **Images per cue.** Images that build up across several cues are one block with `at=`; there is no "add to the
  collage on screen" verb.
- **A cut-out's shape.** Its box is what is scored and kept apart, so cut-outs sit a little further from things than
  they need to.
- **The card pile in front of the chest** (Oren's other look, `qkybC0n9uvs`) is `look=card behind=none`, but the
  placement still prefers the space by the head; a chest band like `type style=front` would match it better.
