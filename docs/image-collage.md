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
  (as written, else under `media/`, extension optional). A path under `deck/`, `out/`, `lock/` or `notes/` is a compile
  error: the render doesn't serve those folders, so put images under `media/`. At most 8. A PNG with alpha is a cut-out: drawn without a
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
- One block's images are one collage: they add up, two at most (a third replaces the first, in its place, on a cut, as Oren's article gave way to the can; `stack=yes` keeps them all), and leave together. Start a new block for the next sentence.

| Argument      | Does                                                                                                                                                                                                                          |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `at=`         | the spoken word each image enters on, `/` between them                                                                                                                                                                        |
| `stagger=`    | seconds between images no word times (default: spread over the first half of the block)                                                                                                                                       |
| `look=flat`   | the default: square corners, no edge, no shadow, upright (Oren's talking-head look)                                                                                                                                           |
| `look=card`   | rounded corners, a white edge, a soft shadow, tilted 1.5–5° (his conference-talk cards); also changes the default `in=` and `out=`                                                                                            |
| `look=cutout` | **experimental**: each image's subject lifted out of its background (Apple Vision) and stood on a shelf or desk edge found in the room, with a contact shadow: Oren's product cut-outs |
| `in=cut`      | there at once (the default; every Oren image does this)                                                                                                                                                                       |
| `in=pop`      | up from nothing in two frames while it settles from 92% (0.2 s; the default with `look=card`)                                                                                                                                 |
| `in=scale`    | grows from nothing with a little overshoot (0.25 s)                                                                                                                                                                           |
| `in=slide`    | in from the nearest side of the frame (0.3 s)                                                                                                                                                                                 |
| `in=flash`    | a cut under a white flash that fades (0.2 s)                                                                                                                                                                                  |
| `out=cut`     | every image gone at once at the block's end (the default)                                                                                                                                                                     |
| `out=fade`    | they fade out over 0.15 s                                                                                                                                                                                                     |
| `out=drop`    | they drop down and fade over 0.15 s (the default with `look=card`)                                                                                                                                                            |
| `place=wide`  | one big picture across the top, the head in front of 12–30% of it: 0.74 of the width on a portrait frame (at most 2.6 face widths); on a landscape one 0.68 of the width, its middle cut to a band at most 0.36 of the height |
| `size=`       | a factor on every image's size (0–3, default 1)                                                                                                                                                                               |
| `stack=yes`   | a pile: each image lands mostly on top of the one before (50–80% of it), offset, and with `look=card` leaning the other way                                                                                                   |
| `seed=`       | the tilt's seed, with `look=card` (default 7)                                                                                                                                                                                 |
| `grade=off`   | each image as it is (`grade=match`, the default, sits it in the scene: see below)                                                                                                                                             |
| `behind=none` | in front of the person instead (`behind=person` is the default)                                                                                                                                                               |

## How it is placed

Once per block, in the compositor (`src/compositor/collage-layout.ts`; numbers in `COLLAGE`), so an image never
moves while it is up, and an image already placed keeps its place when the next one arrives (the images are placed
greedily, in the order they enter).

- **In the scene.** The layout is made in the block's first frame, and the images are pinned to the scene: when the
  camera zooms, pushes or reframes under the block, they move and grow with the picture, so the person keeps hiding
  the same part of each and the face stays clear.
- **The face** comes from the face samples over the block, mapped through the picture at the block's first frame.
  **The person** is the matte grid `type` uses: six frames of the block, a 10 px grid
  (`src/compositor/type-matte.ts`, made before the draw list is written), read through that same first frame's
  framing, so it holds the person's own moves and not the camera's; the worst frame counts. Without a matte the
  face box stands in for the head and shoulders.
- **Size, portrait.** Oren's numbers: a side image covers about 0.8 of the face box's area (0.67–0.92 face widths
  by 1.0–1.3 face heights), its height kept within 10–34% of the frame and its width within 36%.
- **Size, landscape.** Face units would leave a wide frame's sides empty, so a side image fills the free space
  beside the head on its side: that width plus 0.15 face widths tucked behind the head, kept within 30–44% of the
  frame's width and 62% of its height. Each side is sized and searched on its own.
- Every place is tried at 100% down to 50%, with smaller costing more.
- **Where.** Every position on a grid of 1.25% of the frame, inside the margins (portrait: the top 17%, where every
  Oren image tops out, and below 62%, above the captions; landscape: 7% and 90%) is scored:
  - **The face stays clear**: no image over the face box (inset 10% at the sides and 20% from the top, so the
    forehead may be behind an image the hair hides). A place is refused outright.
  - **The person hides 2–12%** of a side image (Oren: median 3%), never more than 25%; with `place=wide`, 12–30%
    (max 36%). So the hair or a shoulder takes a corner, and it reads as behind him.
  - Close to the head, up by it rather than down by the chest, on **one top line** with the first image, and on the
    other side of the head from the image before (Oren's pairs).
  - **Apart** from the images already up, with a small gap, unless `stack=yes`.
- **Any framing.** A 9:16 Short gets Oren's images above the shoulders; a landscape webcam gets the free space either
  side of the head, from one top line. If nowhere is clear, the image goes at half size in a top corner, away from
  the image before.
- **A close face on a 9:16 frame** (a webcam take cropped to portrait, where the room beside the head is under a
  quarter of the width): nothing behind the person would read, so the images go **in front**, as Oren's card look
  does in `qkybC0n9uvs`: a pile over the chest, half the frame wide, its top just under the chin, each later image
  offset and (with `look=card`) tilted the other way.
- `STUDIO_COLLAGE_DEBUG=1` prints each block's places: box, hidden share, scale, tilt and the word each image
  entered on.

Each image is a still picture op (`src/compositor/collage.ts`) carrying the entry's `behind`, so the person's
occluder is drawn after them ([layers.md](layers.md#how-it-draws)). A white flash is a fill op over the image.
The layer is its own (z 1), right above the camera and under shots, so a cutaway covers it.

## Sitting in the scene

A photo is brighter, crisper and more colourful than a webcam's dim room, and reads as pasted on. With
`grade=match` (the default) each image is pulled part of the way toward the scene where it sits, kept subtle so it
still reads (`GRADE` in `src/compositor/collage.ts`):

- **Brightness and contrast.** The scene's brightness under the image's box (the median of a 40 px grid of the
  camera's picture at the block's first frame, `src/compositor/collage-plate.ts`) and its spread are measured, and
  so are the image's own. The image moves 40% of the way toward them: an exposure of at most -0.9 to +0.2 stops and a
  contrast of 0.82–1.05, as a look effect. Darkened, it loses a little saturation (12% per stop), as a dim room does.
- **Softness.** A 0.5 px blur (at 1080 lines): a camera's picture is never pixel-sharp.
- **A faint vignette** (16% at the corners), not on a cut-out.

## Cut-outs (experimental)

**Still experimental.** Standing the cut-outs on the room's shelves lifted them in a blind review, but not to the
3.5 of 5 aimed for. Three rounds, each a fresh judge scoring shuffled frames of ours and Oren's for how well the
cut-outs sit in the room (1–5):

| Round | What changed | Ours | Oren's |
| ----- | ------------ | ---- | ------ |
| before | floating, a faint contact shadow | 2 | 4 |
| 1 | stood on surfaces, contact shadows; the demo's lifted runner still in the block | 3, 2, 2 | 2, 2, 2 |
| 2 | sized to the shelf, softened to the room's focus, graded harder; products only | 2, 2 | 1, 2, 1 |
| 3 | stood on the subject's foot, not the cut-out's margin; softer still, a stronger cast shadow | 3, 3 | 1, 2, 2 |

Round 3's judge: both of ours "rest on real shelf lines at believable sizes and roughly follow the room's dim,
soft-focus look"; what is left is that the shoe is "crisper and brighter orange than the soft-focus, dim
background", and that a contact shadow on a dark shelf hardly shows. Oren's scored lower with these judges than with
the first (his float too, oversized, with no shadow), so the bar moved; ours beat his in every round.

`look=cutout` lifts each image's subject out of its background with Vision's subject lift
(`VNGenerateForegroundInstanceMaskRequest`, macOS 14: `src/tools/helpers/subject-lift.swift`), the one instance that covers
the most of the image (the runner nearest the camera, not the ones behind); a lift of noise from a bad GPU is made
again on another device ([layers.md § When the matte is noise](layers.md#when-the-matte-is-noise)).
The cut-out is a PNG cut to the
subject's box plus a margin, kept by the image's hash in the analysis folder (`<hash>.lift.png`,
`src/tools/subject-lift.ts`), with the edges the photo cuts the subject off at and where the subject ends inside
the margin (`<hash>.lift.json`). It replaces the image after planning, so the image is still timed by its own file
name. An image Vision finds no subject in, or a machine without Vision, keeps its picture (said in the compile's
output).

**Surfaces.** Where a cut-out can stand is found once per recording, cached by the picture's hash
(`~/.cache/studio/collage-surfaces/<hash>.json`, `src/tools/helpers/collage-surfaces.py` through
`src/tools/collage-surfaces.ts`, about a minute and a half on CPU the first time):

- The room is the median of six frames across the recording, and its depth Depth Anything V2 Small's (as
  `video-parallax`'s near layer). The person is what is well in front of the room, and is left out.
- A surface is a level run at least 4% of the width long: a shelf's board or a sill (a bar darker or lighter than
  what is over and under it), or a step in depth, nearer going down (a lip with the wall behind it). Runs are scored
  above all by length (a board runs the unit's width; the tops of the books on it come and go), then by how strong a
  bar or step they are and how even the depth over them is. A run further away below than above is the top of a
  thing coming at the camera and is dropped. Each surface keeps its gap, the height up to the surer surface over it.
- The light: the room's brightness left against right, off the person; a cast shadow goes away from the brighter
  side, always a little to one side and down. The focus: how much softer the room is than the person (curvature
  against slope at its edges, which a dim room's low contrast does not change).

At render the surfaces are mapped through the camera's picture at the block's first frame into the frame
(`src/compositor/collage-plate.ts`), and the layout tries, beside its grid, every row that stands a cut-out's foot on
a surface, sunk 0.4% of the height into it. A place standing on one, with at least 75% of its base over the run,
is preferred by up to 1.6 (a surface scored under 0.5 counts in proportion), which outweighs a smaller size or a
move away from the head. A cut-out more than 1.4 times its surface's gap is penalised, so a bottle is not twice the
height of the books beside it. A landscape cut-out is at most 0.3 of the width (Oren's are 0.18–0.29), and may go
down to 42% of its size. A subject the photo cuts off at the bottom (a runner at the waist) never stands: it would
read as a half-body figurine on the shelf.

**Shadows**, each the cut-out's own silhouette, blacked and blurred, drawn behind it and behind the person like it:

- Standing: a tight dark line of its bottom rows squashed at its foot (mostly under it, on the lip in front), a
  wider, softer pool round the base, and a cast shadow of the whole silhouette pushed along the room's light onto
  what is behind, cut off at the surface.
- Floating (no surface found, or none that fits): a drop shadow and a blob on an imagined ground below, stronger
  than before. A subject the photo cuts off at the bottom gets the drop shadow only.

**Grade.** A cut-out has no frame to read as a picture, so grade=match pulls it 75% of the way to the scene under it
(photos: 40%), down to -1.5 stops and 0.75 contrast, and blurs it as much as the room is out of focus (up to 3.5 px
more at 1080 lines). No vignette.

## Preview

`motion preview --engine=native` shows collages as the export does: the preview's draw list loads the mattes and
reads the matte grid (`src/render/preview-list.ts`), and the preview window decodes each occluder's matte as one
more video and cuts the person out with the export's own code (`renderer/src/bin/studio-preview/app.rs`). Layers
behind the person (any `behind=person` cue) now show behind in the preview too.

## Not done

- **A big zoom under a block** carries the images with the scene, so they can grow past the frame's edge. A cut to a
  different recording mid-block is not followed (the images stay put).
- **Images per cue.** Images that build up across several cues are one block with `at=`; there is no "add to the
  collage on screen" verb.
- **A cut-out's shape.** Its box is what is scored and kept apart, so cut-outs sit a little further from things than
  they need to.
- **Cut-outs, what the judge still sees.** A saturated product (the orange shoe) stays more colourful than a dim
  room; the grade lowers saturation only as it darkens. A contact shadow on a dark shelf hardly shows. The surfaces
  are one picture's, so a cut to another recording mid-block, or a camera that moves, keeps the first. No scale by
  depth: a far shelf and a near desk give the same size.
- **The card pile in front of the chest** (Oren's other look, `qkybC0n9uvs`) is `look=card behind=none`, but the
  placement still prefers the space by the head; a chest band like `type style=front` would match it better.
