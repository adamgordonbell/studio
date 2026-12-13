# Photo cards

A photo card is a still photo cut into layers, with big lines placed between them and one camera move over the
whole card. The model is Diary of a CEO's name cards. In TYSON / FURY, the first name sits behind the boxer's
raised arm with its O hidden and the surname sits in front over his chest. The card comes in fast and blurred,
pushes in while it holds, and leaves fast. Only the native engine draws photo cards (the default). Remotion leaves
them out and says so.

```
Every September I race my friend **Malcolm** in a trail race
> [1]: photo-card cards/runner.jpg "MALCOLM / UNDEFEATED" dur=2.6 pad=-0.1
```

The card covers the frame. It hides captions and the picture-in-picture while it is up, as `title-card` does.

## Writing a card

The image comes first. It is a media name like any other (`cards/runner` finds `media/cards/runner.jpg`), and its
path cannot contain spaces. The lines follow in quotes with `/` between them, top to bottom, at most four. They are
set in capitals. Without `dur=`, a card holds 2.5 s.

| Argument    | Does                                                                                                                                                              |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `behind=`   | the lines that go behind the person, counted from 1: `behind=1` (the default), `behind=1,2`, `behind=all`, `behind=none`. On this verb it names lines, not mattes |
| `zoom=`     | the camera's push over the card, `a..b` (default `1..1.12`). One number `b` means `1..b`                                                                          |
| `in=`       | the entrance: `zoom` (the default: it rushes in from 1.5× and settles), `whip` (up from below), `focus` (it sharpens out of a blur, settling from 108%) or `cut`  |
| `out=`      | the exit: `zoom` (the default: it rushes on to 1.6× and fades), `whip` (off to the left), `focus` (it blurs and fades) or `cut`                                   |
| `blur=off`  | no motion blur                                                                                                                                                    |
| `parallax=` | how much less the photo moves than the person and the lines, 0 to 0.9 (default 0: one plane). 0.2 gives a slight depth                                            |
| `drift=`    | the camera's drift over the card, as fractions of the frame's width and height (`drift=0.03,0`), kept to what leaves the frame covered                            |
| `origin=`   | the zoom's centre in the frame, `origin="40% 30%"` (default: the face, else the top of the person)                                                                |
| `matte=`    | a mask image that replaces Vision's person matte: its alpha if it has one, else its luma. White is the person                                                     |
| `color=`    | CSS colour of the lines (default white)                                                                                                                           |
| `shadow=`   | the lines' soft shadow colour, or `off` (default black at 45%)                                                                                                    |
| `stroke=`   | an outline round each letter in this colour; `stroke=on` is near-black                                                                                            |
| `nudge=`    | per line, a shift after the layout, as fractions of the frame's width and height: `nudge="0.02,0/0,-0.03"`                                                        |

## The matte

Compile runs Apple Vision's person segmentation on the photo at `.accurate`. A still is one frame, so this takes
about a second, and the slow level costs nothing that matters. Vision's face rectangles are measured in the same
pass (`scripts/person-matte-still.swift`, run by `src/tools/still-matte.ts`).

- **Cache.** The matte is a grey PNG at the image's own size, with the person's coverage in luma. It is kept with a
  JSON of the image's size, the box of pixels at least half covered and the face boxes, under the project's
  analysis cache, keyed by a hash of the image's bytes: `<hash>.person.still.png` and `.json`. A renamed image keeps
  its matte, and an edited one gets a new matte. A mask given with `matte=` is kept under its own hash
  (`<hash>.person.user-<mask hash>.*`).
- **Stamped on the entry.** `src/photo-cards.ts` writes `props.matte` (the PNG's public path and the boxes) and
  `props.grid`. The grid is the person's coverage over card space, in 10 px cells, read through the card's crop,
  which the layout scores against.
- **Not on a Mac.** The card is drawn with every line in front, and compile says why.

## How a card is laid out

The layout is done once per card, in card space: the frame's pixels with the camera at rest
(`src/compositor/photo-card-layout.ts`, constants in `CARD`).

- **The crop.** The photo covers the frame. It is centred sideways on the face and set so the face sits a little
  above the middle (`coverCrop`).
- **The type.** Montserrat Black, all capitals, white with a soft shadow. Every line has the same cap height, from
  15% of the frame's height down to 7% (bigger wins). A line wider than 66% of the frame shrinks on its own, down to
  55% of the others' size (GORDON BELL under ADAM).
- **Behind lines.** A behind line is placed where the person's matte hides 7–30% of its ink, aiming for 16%. The
  references hide 9–26%. At most one letter of a word may be more than half hidden, and never the word's first or
  last letter. The line's first and last letters are at most a quarter covered. It prefers to sit high, with its
  middle above the face's middle, so the head or the raised arms clip it from below. TYSON's O, ANTHONY's H and
  JOSHUA's U are hidden the same way.
- **Front lines.** A front line may not cover the face (the face box, grown by 12%). It costs to put one above the
  chin, so a front line lands over the chest, as FURY does.
- **Between lines.** Consecutive baselines are at least 1.25 caps apart, and gaps past 2.4 caps cost a little. A
  sideways stagger of 4–24% of the width is preferred. The block is pulled towards the person's middle.
- **What the camera shows.** Every line stays 3.5% inside the part of the card the camera shows through the whole
  hold, so the push never crops a word. The entrance and exit are too quick to read in and may crop.
- **The search.** The search tries cap sizes from big to small. For each size it searches every line on a grid
  (2% of W by 1% of H), top to bottom, keeping the best 6 partial blocks. The first size where every line meets the
  rules wins. If none does, the lines stack in the middle, in front. `STUDIO_TYPE_DEBUG=1` prints each card's cap,
  and for each line how much is hidden and which letters.

## The camera and the motion blur

`src/compositor/photo-card.ts` (constants in `MOVE`) moves the whole card with one camera:
`p' = o + (p − o)·s + d`.

- **The push.** The scale goes linearly from `zoom=`'s first value to its second over the card, with the drift.
- **The entrance and exit** multiply into it. `zoom` and `focus` fade over 0.07 s in and 0.1 s out; `whip` slides
  with no fade. The entrance takes 0.3 s (ease out) and the exit 0.25 s (ease in). DOAC's take 6 frames and 4
  frames at 24 fps.
- **Parallax.** The photo uses `1 + (s − 1)(1 − parallax)` and less of the drift, while the person and the lines use
  the full move. On a push-in centred near the person, the photo's own copy of the person stays smaller than the
  cut-out, so it hides under it. On a pull-out with parallax, a sliver of the photo's copy can show at the edge.
- **Motion blur.** When the camera moves more than 2 px across the shutter (270° of a frame, a heavy smear like the
  references'), the card is drawn at N instants across the shutter, one per 7 px of travel, at most 12. Each instant
  goes in an opacity layer of `1/(k+1)` over the ones before, which averages them. The photo is opaque, so the
  average is exact. A zoom smears radially, from nothing at its centre to most at the edges, and a whip smears along
  its path, as a camera's blur does. Each instant is also blurred by its share of the smear (a box of that width),
  so the copies join into a smear rather than echoes. This is the renderer's existing opacity layers and layer
  blur; there is no new kind of op. A still frame draws the card once.

## What it draws

At a frame, each instant of a card is:

```
picture   the photo (still, the camera's transform; the photo's own with parallax)
text      the behind lines
occluder  the photo again through its still matte (matte.still: a PNG)   ← only with behind lines or parallax
text      the front lines
```

The occluder is the one from [layers.md](layers.md) (`renderer/src/layers.rs`), with the matte read once as a still
image instead of decoded from a matte video. In `draw.rs`, an occluder whose matte is `still` gets both its photo
and its matte from the still cache, so the export and the native preview draw it the same way. For a recording's
occluder, the preview has no mattes and leaves the layer in front. A card's text ops come from the renderer's own
shaping (`studio-render --shape`), stamped before the draw list is written, as editorial type's are. The native
preview now shapes too (`src/commands/preview-native.ts`), so it shows cards and type blocks.

## Cost

- **Analysis.** About a second per photo, once (Intel i9; 0.6–1.0 s for three photos at 1376×768 and 1920×1080).
- **Layout.** A few tens of milliseconds per card, once per draw list.
- **Rendering.** The 33 s demo with three cards renders at 35.5 fps at 1080p on the Radeon Pro 5500M, all 992 frames
  in 27.9 s. A held frame is one photo, one cut-out and two text runs. A moving frame repeats that per instant.

## Demo

`~/sandbox/studio-next/projects-cards/kubecon-cards/kubecon-cards.md` is the KubeCon promo
(`examples/kubecon-promo`) with three cards. The renders and sheets are in `~/sandbox/studio-next/share/`:
`photo-cards-demo-720p.mp4`, `photo-cards-sheet.jpg` and `photo-cards-vs-doac.jpg`.

- **MALCOLM / UNDEFEATED.** A generated trail runner with raised fists. The cue is `in=zoom out=zoom`.
- **ADAM / GORDON BELL.** A frame of Adam pointing, from the temporal-video walk at 330.5 s. The cue is
  `in=whip out=whip`.
- **KUBECON / SALT LAKE CITY.** A generated edit of an Adam frame on a keynote stage. The cue is
  `in=focus parallax=0.2 zoom=1..1.18`.

## Not done yet

- **Type finish.** DOAC's type has a white-to-grey gradient across each word, and their photos are graded darker
  with a vignette. Cards here are flat white on the photo as it is.
- **One size.** The lines share a size, and a long line shrinks. DOAC sometimes sets the surname much bigger than
  the first name (FURY over TYSON).
- **No inpainting.** A pull-out with parallax can show the photo's own copy of the person at the edge. A plate (the
  photo without the person) would fix it.
