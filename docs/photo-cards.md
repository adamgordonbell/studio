# Photo cards

A photo card is a still photo cut into layers, with big lines placed between them and one camera move over the
whole card that carries each layer at its own depth. The model is Diary of a CEO's name cards. In TYSON / FURY,
the first name sits behind the boxer's raised arm with its O hidden and the surname sits in front over his chest.
The card comes in fast and blurred, pushes in while it holds, and leaves fast. As the camera pushes, the layers
move apart: the background lags, the line behind lags the person and the line in front runs ahead of it, so the
card reads as a 2.5D move past cut-outs rather than a zoom on a flat photo. Only the native engine draws photo cards (the default). Remotion leaves
them out and says so.

```
I'm **Adam** Gordon-Bell
> [1]: photo-card cards/race-6689.jpg "ADAM / GORDON BELL" big=2 in=whip out=whip
```

The card covers the frame. It hides captions and the picture-in-picture while it is up, as `title-card` does.

## Writing a card

The image comes first. It is a media name like any other (`cards/runner` finds `media/cards/runner.jpg`), and its
path cannot contain spaces. `@freeze` is the camera's own frame at the cue ([Freeze cards](#freeze-cards-freeze)). The lines follow in one quoted argument with `/` between them, top to bottom, at most four (unquoted, the words
after the first are stray text and a compile error). They are set in capitals. Without `dur=`, a card holds 2.5 s.

| Argument       | Does                                                                                                                                                                                                                                                                |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `behind=`      | the lines that go behind the person, counted from 1: `behind=1` (the default), `behind=1,2`, `behind=all`, `behind=none`. On this verb it names lines, not mattes                                                                                                   |
| `zoom=`        | the camera's push over the card, `a..b` (default `1..1.2`), at the person's depth. One number `b` means `1..b`                                                                                                                                                      |
| `depth=`       | each layer's share of the move: `flat`, `soft`, `strong` (the default), `extreme` or `map` (`strong`, the plate moved by its depth map), or four numbers for the plate, the lines behind, the person and the lines in front (`depth="0.5 0.75 1 1.35"`, `strong`'s) |
| `big=`         | lines set 1.4× the others, counted from 1 (`big=2`: a big surname, as FURY under TYSON)                                                                                                                                                                             |
| `plate=`       | a background plate that replaces the made one: the photo without its person, at the photo's size                                                                                                                                                                    |
| `subject=any`  | Vision's subject lift instead of its person segmentation, for a photo whose subject is an object or an animal                                                                                                                                                       |
| `ramp=`        | the lines' fill fades from its colour at the cap line to this at the baseline; `ramp=on` is the old white-to-grey (`#C8C8C8`), `ramp=off` flat. Default: the theme's, flat ([Look](#the-look-and-the-theme))                                                        |
| `grade=off`    | no darker grade or vignette on the photo                                                                                                                                                                                                                            |
| `in=`          | the entrance: `zoom` (the default: it rushes in from 1.5× and settles), `whip` (up from below), `focus` (it sharpens out of a blur, settling from 108%), `cut`, or `freeze` (`@freeze` only, and its default)                                                       |
| `out=`         | the exit: `zoom` (the default: it rushes on to 1.6× and fades), `whip` (off to the left), `focus` (it blurs and fades), `cut`, or `unfreeze` (`@freeze` only, and its default)                                                                                      |
| `blur=off`     | no motion blur                                                                                                                                                                                                                                                      |
| `drift=`       | the camera's drift over the card, as fractions of the frame's width and height (default `-0.02,-0.015`: up and to the left, as DOAC's), at the person's depth; the plate's is kept to what leaves the frame covered                                                 |
| `occlude=bold` | one interior letter of a behind word of four or more letters may go entirely (TYSON's O), top included; the default keeps a trace of it (85% at most in a word of five or more, 65% in a shorter one) and every letter's top                                        |
| `fg=`          | the near layer: `auto` (the default: drawn when it crosses the lines) or `off`                                                                                                                                                                                      |
| `reveal=depth` | the lines come in after the photo, one at a time, each showing its depth: a line behind rises from behind the person, a line in front slides in over them ([below](#the-lines-coming-in-revealdepth)). Default: the lines come in with the photo                    |
| `frame=`       | the crop: `full` (the whole photo) or `"x% y% w%"` of it (left, top, width). Default: framed on the person, a medium shot                                                                                                                                           |
| `origin=`      | the zoom's centre in the frame, `origin="40% 30%"` (default: the face, else the top of the person)                                                                                                                                                                  |
| `matte=`       | a mask image that replaces Vision's person matte: its alpha if it has one, else its luma. White is the person                                                                                                                                                       |
| `color=`       | CSS colour of the lines (default the theme's, a cool off-white `#EFEFF0`)                                                                                                                                                                                           |
| `shadow=`      | the lines' soft shadow colour, or `off` (default the theme's, black at 45%)                                                                                                                                                                                         |
| `stroke=`      | an outline round each letter in this colour; `stroke=on` is near-black                                                                                                                                                                                              |
| `at=`          | `@freeze` only: the frame this many seconds after the cue's start (default 0)                                                                                                                                                                                       |
| `stage=`       | depth staging: the lines behind set smaller than the lines in front, as if further back ([below](#depth-staging-stage)). `on` (0.75), `off` (the default), or the ratio (`stage=0.7`)                                                                               |
| `move=`        | a planned camera move: `truck` (sideways, the layers parting by depth, [below](#the-sideways-move-movetruck)) or `pull` (an outpainted photo's pull-out, its default). Ignored when `zoom=` or `drift=` sets the move                                               |
| `nudge=`       | per line, a shift after the layout, as fractions of the frame's width and height: `nudge="0.02,0/0,-0.03"`                                                                                                                                                          |

## The matte

Compile runs Apple Vision's person segmentation on the photo at `.accurate`. A still is one frame, so this takes
about a second, and the slow level costs nothing that matters. Vision's face rectangles are measured in the same
pass (`src/tools/helpers/person-matte-still.swift`, run by `src/tools/still-matte.ts`).

- **Cache.** The matte is a grey PNG at the image's own size, with the person's coverage in luma. It is kept with a
  JSON of the image's size, the box of pixels at least half covered and the face boxes, under the project's
  analysis cache, keyed by a hash of the image's bytes: `<hash>.person.still.png` and `.json`. A renamed image keeps
  its matte, and an edited one gets a new matte. A mask given with `matte=` is kept under its own hash
  (`<hash>.person.user-<mask hash>.*`).
- **Stamped on the entry.** `src/photo-cards.ts` writes `props.matte` (the PNG's public path and the boxes) and
  `props.grid`. The grid is the person's coverage over card space, in 10 px cells, read through the card's crop,
  which the layout scores against.
- **Subject lift.** `subject=any` runs `VNGenerateForegroundInstanceMaskRequest` (macOS 14) instead: every
  foreground instance, whatever it is. On a person it is often cleaner than the person segmentation (it took only
  the front runner where segmentation took the runner behind too), and it is kept as `<hash>.subject.still.*`.
- **Noise.** A GPU that makes Vision return noise is caught, and the matte and its faces made again on the CPU (or,
  for subject lift, a low-power GPU), with a line saying so:
  [layers.md § When the matte is noise](layers.md#when-the-matte-is-noise).
- **Not on a Mac.** The card is one plane with every line in front, and compile says why.

## The plate

The person moves at a different depth from the background, so where the person stood has to be background: a
clean plate. `src/tools/photo-plate.ts` makes one per photo, kept by the image's hash in the analysis cache.

- **Gemini.** `src/tools/helpers/clean-plate` (a uv script) sends the photo to Gemini's image model with "Remove the person;
  fill in the background", and keeps the answer, cover-cropped back to the photo's size, as `<hash>.plate.png`.
  About 15 s, once. It needs `GEMINI_API_KEY` ([.env.example](../.env.example)). The model removes everyone, so a
  second runner the matte also covers goes from the plate and stays on the person layer.
- **Without it** (no key, no uv, or the call failed): each masked run of each row is filled with a ramp between the
  colours beyond it, at an eighth of the size, smoothed down the columns, blurred, scaled up and merged through the
  grown matte (`<hash>.plate-blur-<matte hash>.png`). A soft stretch of the background, with none of the person's
  colour. It shows only where the parallax uncovers it, under the plate's depth of field.
- **`plate=`** uses a plate made some other way.

## How a card is laid out

The layout is done once per card, in card space: the frame's pixels with the camera at rest
(`src/compositor/photo-card-layout.ts`, constants in `CARD`).

- **The crop: auto-framing.** DOAC's cards are medium shots: TYSON's face is about 17% of the frame's height,
  its middle in the upper third, his body off the bottom edge. `coverCrop` crops and zooms the photo to the same:
  the face 17% of the height, its middle at a third, centred sideways (constants in `FRAMING`). Without a face, the
  person's box fills 85% of the height. The crop stays inside the image and is never narrower than 35% of it, so a
  small face in a big photo is not blown up past that. `frame=full` keeps the whole photo; `frame="x% y% w%"`
  names the crop (left, top, width, of the image). A wide finish-line shot (SUE_6689, a 150 px face in 3200 px)
  becomes a waist-up shot.
- **The type.** Montserrat Black, all capitals, tracked tight (−0.04 em, the letters nearly touching), a flat
  off-white with a soft shadow (the theme's colours: [Look](#the-look-and-the-theme)). Every line has the same cap height, from 24% of the frame's height down to 8% (bigger wins). A line
  wider than 60% of the frame (72% for a `big=` line) shrinks on its own, down to 55% of the others' size, and a
  line near 55% of the width (TYSON's) scores best. On a portrait frame (`FRAME 9:16`) the sizes are of its width
  instead, the short side, so the lines still fit; when nothing fits the rules and the lines stack in front in the
  middle, the widest is kept within 60% of what the camera shows.
- **Behind lines.** A behind line is placed where the person's matte hides 10–33% of its ink, aiming for 20%: the
  references hide 9–26%, and depth is the point of the card, so it aims at their upper half. Readability is a
  floor, not the target (`CARD.read`): no word more than a third hidden; its first and last letters a quarter at
  most; every letter under 55%, but for one interior letter, which may go to 85% in a word of five or more letters
  (65% in a shorter one); and neither top quarter of any letter more than half hidden. A capital reads from its
  top, so the head may rise into a word from below (the R of TRAIL keeps its bowl, the D of ADAM its curve), and
  may not take a letter's top. A blind judge read TRAIL as "TAIL", ADAM as "A_AM" and MONSTER as "MONTER" when it
  did. What hides a letter is the person and the near layer together. The less the most-hidden letter loses past
  half, the better.
- **Over the whole hold, not only at rest.** The camera drifts and pushes through the hold, and each layer moves at
  its own depth, so a line behind slides over the person. The rules above are checked at five instants from the
  end of the entrance to the start of the exit, each line's place mapped into the person's (and the near
  layer's) layer at that instant; at least 6% of the line stays hidden at every instant, so the depth never
  vanishes. A placement that is fine at rest and loses a letter halfway through the drift is refused.
- **`occlude=bold`.** TYSON's O is all gone, and that reads as depth. With `occlude=bold`, one interior letter of a
  behind word of four or more letters may be hidden entirely, its top included; the others keep the default rule.
  MONSTER / OF MAZINAW's runner is cropped at the hair and his head is as tall as the letters, so no placement keeps
  the word readable behind him, even with `occlude=bold` (2026-12-13); outpainted for headroom it goes behind
  ([Outpainting](#outpainting-just-prep-outpaint)).
- **Fallbacks.** When no placement keeps the lines behind readable, the card tries, in order: the same lines
  without the near layer (when its leaves were the trouble; the near layer is then not drawn); the other line
  behind; the same lines smaller, down to the widest line at 45% of the width (the first try stops at 50%); the
  other line smaller; and last, every line in front (`FALLBACKS` in `photo-card.ts`). Each try searches every
  height in the frame. The one used is printed on stderr: `photo-card 2.24s "MONSTER / OF MAZINAW": no readable
placement as asked, so every line in front`. Behind a head as tall as the letters, a word cannot keep the tops
  of its letters, so such a card ends with its lines in front rather than shipping "MONST R" (unless
  `occlude=bold`). A
  line behind prefers to sit high, with its middle above the face's middle, so the head or the raised arms clip
  it from below. TYSON's O, ANTHONY's H and JOSHUA's U are hidden the same way.
- **The near layer.** It counts with the person in the rule above, its mean cover taken 1.3 times: its leaves are
  opaque where its mask is soft and hide more than their share (RUNNERS read "\_UNNERS"). When the leaves alone
  are what make no placement readable, the card drops them before anything else (Fallbacks).
- **Front lines.** A front line may not cover the face (the face box, grown by 12%). It costs to put one above the
  chin, so a front line lands over the chest, as FURY does.
- **Between lines.** Consecutive baselines are at least 1.25 caps apart, and gaps past 2.4 caps cost a little. A
  sideways stagger of 4–24% of the width is preferred. The block is pulled towards halfway between the person's
  middle and the frame's, so a person off to one side does not drag the type to the edge.
- **Title-safe.** Every line stays inside title-safe, 5% of the width in from the sides and 5% of the height from
  the top and bottom, of the part of the card the camera shows through the whole hold, so the push never crops a
  word. A line that slides in (`reveal=depth`) slides from whichever side keeps it inside. The exit is too quick to
  read in and may crop.
- **The search.** The search tries cap sizes from big to small. For each size it searches every line on a grid
  (2% of W by 1% of H), top to bottom, keeping the best 6 partial blocks. The first size where every line meets the
  rules wins. If none does, the lines stack in the middle, in front. `STUDIO_TYPE_DEBUG=1` prints each card's cap,
  and for each line how much is hidden and which letters.

## Depth staging (`stage=`)

DOAC's cards place their lines as if they stood at different distances. Measured on GfzOnhAAk48 (1920×1080, the
hold at 12.5–13.0 s and 15.0 s):

|                                  | TYSON / FURY                                                                                                                  | ANTHONY / JOSHUA                     |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| cap height, behind / in front    | 188–196 px / 245–264 px: **0.75–0.78**                                                                                        | 128 / 177 px: **0.72**               |
| ink width, behind / in front     | 1043 / 1027 px, 54% / 53% of W (the name behind has more letters)                                                             | 1075 / 1260 px                       |
| ink centre, behind / in front    | 41.5% / 61% of W: **the line in front 20% of W to the right**                                                                 | 43% / 54%: 11%                       |
| the line behind against the head | centred on it (the head's centre 41% of W); cap band 23–44% of H, the head's top at 37%: the head rises into its bottom third | the head's top in its bottom quarter |
| the line in front                | over the chest, its top 3% of H below the chin                                                                                | the same                             |
| parallax over the hold           | TYSON 1.19, FURY 1.25 (the photo 1.27)                                                                                        |                                      |

So the line behind is smaller, higher, on the person's axis and clipped from below by the head; the line in front
is bigger, lower and pushed sideways into the open space. (TYSON's head is about as tall as its letters too: the
raised arms are what hide letters' middles while keeping their edges.)

With `stage=on` (on a card with lines both behind and in front; `STAGE` in `photo-card.ts`):

- **Size.** Each line behind is set at `STAGE.ratio` (0.75) of the biggest line in front, as that line ends up after
  its own width limit (`stage=0.7` sets another ratio).
- **Stagger.** The line behind and the line in front prefer 8–30% of W apart sideways (`CARD.stageStagger`), against
  4–24% unstaged.
- **Clipped from below.** A line behind scores for the person rising into its bottom half rather than crossing its
  top (`CARD.stageClip`).
- **Parallax** agrees already: the line behind moves less than the person and the line in front more (`DEPTH`).
- **Fallback.** When no staged placement keeps a line behind readable, every pass is tried again unstaged before every
  line goes in front (TYSON / FURY on the clean DOAC photo: its TYSON at 0.75 loses a letter under the arm, so it is
  laid out unstaged, as before).

## Outpainting (`just prep outpaint`)

A photo cropped tight at the hair has no room above the head for a line behind and no margin for the camera's
move. `just prep outpaint` makes the room once, before the script; compile and render never call Gemini.

```
just prep outpaint media/cards/race-4482.jpg --top 30% --sides 20% -n 3
→ media/cards/race-4482-ext-1.png … -3.png, each with race-4482-ext-N.mask.png and race-4482-ext-N.json,
  and race-4482-ext-sheet.jpg to pick from
> [2]: photo-card cards/race-4482-ext-3.png "MONSTER / OF MAZINAW" depth=soft
```

- **The tool** (`prep/outpaint`, a uv script, `GEMINI_API_KEY`) pastes the photo on a grey canvas of the nearest
  aspect the model takes (the margins grown to fit it), asks `gemini-3-pro-image` to fill the grey, registers the
  answer back onto the photo (ECC, scale and shift: the model moves it by a few px), and keeps only the made pixels,
  feathered into the photo over 5% of its height with their colour matched along the seam. Each candidate is another
  seed. About 30 s for four, in parallel. Its packages are wheels only (`no-build`: OpenCV 5 has no Intel Mac wheel,
  and building it took longer than the run's timeout, leaving a half-made environment). `just prep outpaint` exits
  non-zero when no candidate sheet was written, and a half-made environment names its fix
  (`uv run --refresh --script prep/outpaint …`).
- **Beside each image:** `<name>.mask.png`, white where the pixels are made, and `<name>.json`, the record: the
  source, where it sits in the new image (`placed`: x, y, w, h), the size, the prompt, the model, the arguments and
  the seed, to trace it or make it again. The script names only the extended image; render never needs the original.
- **The card** finds the mask by name. The layout counts no person in made pixels (what hides a letter is the photo's
  own subject), and the plate is drawn again through the mask, softer (`LOOK.madeSoft`, 0.8% of H against the
  plate's 0.22%), a lens's falloff, so nobody studies the made pixels.
- **The move.** With the record and no `zoom=`, `frame=` or `origin=` on the cue, the card plans its own move
  (`outpaintMove`): it starts framed as it would be on the real photo alone, on real pixels only, and pulls out by
  `OUTPAINT.grow` (1.25, as far as the image allows) about the one point that keeps that start, the growth shared
  out toward the made margins. The extended image is the hard limit: no instant shows past its edges. The lines are
  placed in what the wide end shows and come into view as the camera pulls back. With `zoom=` (or `frame=`) the
  card frames the extended image as any photo, which is how to push in instead.
- **Depth on a pull-out.** A 1.25 pull-out moves the person a long way across a line behind; with `depth=extreme` or
  `strong` no placement keeps MONSTER readable all the way, with `depth=soft` it does.
- **Margins.** Extend the sides too (`--sides 20%`): a 16:9 card of a 3:2 photo is limited by the photo's width, so
  extending only the top gave a 4% pull-out on MONSTER, and the top and sides 25%.

- **Judged** (blind, depth / readability out of 10, `~/sandbox/studio-next/share/photo-cards-staged-*`): MONSTER /
  OF MAZINAW went from 4 / 9 (every line in front: "a flat lower-third") to 7 / 7 outpainted, and 7 / 7 outpainted,
  staged and pulling out (`photo-cards-monster-outpaint-720p.mp4`); DOAC's own card 8 / 8. Staging alone: TRAIL
  RUNNERS 6 / 6 → 7 / 7, ADAM GORDON BELL 7 / 6 → 6 / 7, MONSTER outpainted 7 / 7 → 6 / 7 ("a thin strip behind
  him"), so it is opt-in.

### What makes a photo good for a card

From MONSTER, TRAIL RUNNERS, ADAM GORDON BELL and DOAC's TYSON / FURY:

- **Headroom.** Clear background above the head, at least the height of a cap line (12–18% of the frame) once the
  card is framed. MONSTER's runner is cropped at the hair, so a line behind has nowhere to sit but across the head.
- **Something that crosses a line without filling a letter.** Raised arms, a shoulder, a tree trunk: narrow shapes
  hide a letter's middle and keep its edges. A bare head as tall as the letters takes a whole letter.
- **A subject not too big.** TYSON's head is a sixth of the frame; a webcam head is a third and leaves room for
  nothing.
- **Open space to one side** for the line in front to move into (FURY's crowd, TRAIL's trail).
- **A plain, darker background** where the lines go, so off-white type reads without a heavy shadow.
- When the photo is otherwise right and only the room is missing, outpaint it; when the subject fills the frame,
  pick another photo.

## The sideways move (`move=truck`)

A push changes scale, and every layer scales about the same point, so the layers part only slowly. A sideways move
parts them at once: each layer slides by its depth, the plate least, the line behind next, then the person, and the
line in front most. `move=truck` (`truckMove`, `TRUCK` in `photo-card.ts`) plans it at compile:

- **The travel.** 14% of the frame's width at the person's depth (`TRUCK.travel`) with a 1.05 push, toward the middle
  of the frame (a person on the left comes right) if there is room that way, else the other way. The photo's edge is
  the hard limit: at the person's depth no instant shows past it. Under 2% of room, no truck (the log says so). With
  `zoom=` or `drift=` on the cue the cue's move wins.
- **The plate's share.** The photo's layers (plate, person, near layer, made pixels) are drawn past the frame by the
  photo beyond the crop (`plateRoom`, up to 30% a side), and the plate's drift may use that room, so it moves too
  (0.3 of the person's travel at `extreme`) instead of being held still to keep the frame covered.
- **An outpainted photo** trucks on an arc: from the real pixels' framing, a 1.12 pull-out (`TRUCK.pull`) into the
  made margin with the sideways travel on it. Its layout is placed in the wide end, as on the pull-out.
- **Judged** (blind, depth / readability, `~/sandbox/studio-next/share/photo-cards-sideways-720p.mp4`): TRAIL RUNNERS
  8 / 6 on its hand-set push and drift (`frame=full`, leaves over RUNNERS) against 7 / 8 trucking, ranked first:
  "the person moves well apart from the forest". MONSTER outpainted: the pull-out (`depth=soft`) 7 / 8, the arc
  (`depth=strong`; `extreme` leaves no readable placement) 7 / 6, its line behind close under the frame's top early
  on, the plain push 4 / 7. No halos either way: the clean plate holds behind the person as the layers part. So
  `move=truck` is opt-in and an outpainted photo still pulls out by default (`OUTPAINT_MOVE`).

## The camera, the depth and the motion blur

`src/compositor/photo-card.ts` (constants in `MOVE`, `DEPTH` and `LOOK`) runs one camera, and each layer takes its
share of it: at depth `k`, `p' = o + (p − o)·s_k + d_k`, all about the same centre.

- **The push.** The person's scale goes linearly from `zoom=`'s first value to its second over the card, with the
  drift. A layer at depth `k` scales by `1 + (s − 1)·k` and drifts `k` times as far. The plate's drift is kept to
  what leaves the frame covered.
- **The depths.** `strong` is plate 0.5, lines behind 0.75, person 1, lines in front 1.35. Over a 1..1.2 push the
  plate grows 10%, the line behind 15%, the person 20% and the line in front 27%. The person slides across the
  line behind and the line in front sweeps over the person, so which letters are hidden changes during the hold.
  `soft` is 0.75 / 0.9 / 1 / 1.15, `extreme` 0.3 / 0.6 / 1 / 1.6, `flat` is one plane. `map` is `strong` with the
  plate cut by its depth map (below).
- **What DOAC does.** TYSON / FURY, tracked over the hold (frames 18 to 51 at 24 fps): the photo grows 1.27 about a
  point near the raised gloves and drifts up and to the left, FURY (in front) grows 1.25 and TYSON (behind) 1.19,
  and on the exit zoom FURY reaches 1.40 against TYSON's 1.30. The photo is one plane there: no plate, so the
  background moves with the boxer. `strong` keeps that order for the lines and widens the spread, and adds the
  plate lagging behind.
- **The entrance and exit** multiply into it, each layer by its depth too: a zoom entrance starts the lines in front
  bigger than the plate. `zoom` and `focus` fade over 0.07 s in and 0.1 s out; `whip` slides with no fade. A whip
  carries each layer `1 + (k − 1)/2` times, so the layers separate along the whip, and its distance is set so the
  slowest layer still clears the frame. The entrance takes 0.3 s (ease out) and the exit 0.25 s (ease in). DOAC's
  take 6 frames and 4 frames at 24 fps.
- **The zoom exit moves the lines together.** With each layer's full depth in the exit's zoom, the line in front
  ran far ahead of the line behind and smeared while the other stayed sharp, which read as a mistake. The exit's
  zoom takes 35% of each layer's depth spread (`LOOK.exitSpread`), about DOAC's 1.40 against 1.30, and every line
  takes the same defocus (up to 2% of the frame's height, `LOOK.exitLineBlur`) and fades out together.
- **Depth of field.** The plate is blurred by 0.22% of the frame's height (2.4 px at 1080p), so the person is what
  is sharp. A focus entrance or exit defocuses every layer.
- **Motion blur.** Each layer's travel across the shutter (270° of a frame, a heavy smear like the references') is
  measured on its own. While the fastest layer moves less than 8 px a frame (`MOVE.holdBelow`; a hold's push is
  5–6 px a frame at the frame's corners), the card is drawn once, each layer blurred by its whole smear: against the
  two instants it used to take, SSIM 0.995+. Faster, the card is drawn at N instants across the shutter, one per
  7 px of the fastest layer's travel, at most 12. Each instant goes in an opacity layer of `1/(k+1)` over the ones
  before, which averages them. Each layer at each instant is also blurred by its share of its own smear (a box of
  that width), so the copies join, and the lines in front, which travel furthest, smear most. A zoom smears
  radially, from nothing at its centre to most at the edges, and a whip along its path. A still frame draws the
  card once, sharp.
- **What it covers is not drawn.** While the card holds (past its entrance, before its exit), fully opaque, with
  its plate over the whole frame by more than the plate's blur reaches in (`cardCovers`), `evaluate()` leaves out
  every op under it. A recording under it stays in the list as `decodeOnly`: the renderer decodes it to its time,
  so it is ready when the card leaves, but neither uploads nor draws it. Not decoding it at all was tried: a camera
  file has keyframes seconds apart (the demo's every 8.3 s), so the frames under a 2 s hold have to be decoded
  anyway to show the next one, and decoding them all when the card leaves stalled the render more than decoding
  them alongside the card (decode wait 8–12 ms a frame against 4). The sound is its own track and does not change.
- **The look.** The plate and the person are graded darker (exposure −0.45, contrast 1.12, saturation 0.88, the
  renderer's `look` effect) with a vignette over the plate (a still with alpha, 72% black at the corners). The lines
  fill with a ramp from white at the cap line to `#C8C8C8` at the baseline (a text op's `gradient`).

## Depth-map parallax (`depth=map`)

With `depth=map` the plate is not one plane. Near parts of the background (the trail at the runner's feet, the
crowd) move more than far parts (the trees, the sky), and the person and the lines move as with `strong`.

- **The depth.** On the clean plate, not the photo, because the person is a layer of its own: a grey PNG at the
  plate's size, white near, named by the model that made it (`<plate hash>.depth-<model>.png`), so a map from one
  model is never read as the other's.
  - **On Apple silicon** (`darwin-arm64`): Depth Anything V2 Small, Apple's Core ML build, on the GPU
    (`src/tools/helpers/depth-video.swift --still`, the depth video's model: [layers.md § Depth video](layers.md#depth-video)).
    About 0.3 s for a 4K image, the 50 MB model downloaded and compiled once. Its map correlates 0.99 with Base's
    (Spearman 0.95, a mean difference of 9 of 255, on a kubecon frame); it is a little softer at hair, and 71% of
    pixels land in the same slice as with Base, 26% in the next. When it fails the script below runs instead.
  - **Elsewhere** (an Intel Mac, Linux): `src/tools/helpers/depth-map` runs Depth Anything V2 (Base) through Hugging Face
    transformers on the CPU. One image takes about a minute on the Intel i9 (34 s on an M-series Mac), model load
    included, once; the model downloads (390 MB) on first use. torch 2.2.2 is the last with Intel Mac wheels, so
    the script pins it and Python 3.12.
  - `STUDIO_DEPTH=python` or `coreml` picks one by hand. Apple's Depth Pro was the other candidate: it is a 1.9 GB
    model and slower on a CPU, for edges a soft plate does not need.
- **Slices, not a mesh.** `src/tools/depth-map.ts` cuts the depth into 5 nested masks at its sextiles (each
  "nearer than this"), feathered over 6% of the depth's range, at half the plate's size. The card draws the plate
  whole at the far depth, then each slice over it as the plate through its mask (an occluder with a still matte, as
  the person is), nearer slices at nearer depths (`sliceDepth`: 0.8 × the plate's depth at the far end, 35% of the way to the person's at the near end; with `strong`, the trees take 0.4 of the person's move and the near ground 0.675). No new renderer op: six plate draws instead of one.
- **No tearing.** The whole plate is always under the slices, so where a slice moves off what was under it the
  plate shows, a little displaced, never a hole. What a slice's soft edge shows as it moves is a slight doubling,
  under the plate's depth of field. A first try at 0.3 to 0.85 doubled a sapling's stem at the end of the hold, so
  the spread is kept small. The slices take the hold's parallax only: the entrance's and exit's zoom and whip move
  them together, at the far depth, where their copies would otherwise part.
- **Cost.** The slices multiply the plate's draws by 6 per instant, so a moving frame costs more.
- **Without uv** (where the script is the model), or if the model fails, the plate is one plane and compile says
  why.

## The lines coming in (`reveal=depth`)

A card held long enough to look at (4–5 s, a hero card) can bring its lines in after the photo, so the layers are
seen to be layers before the camera's parallax has to prove it. With `reveal=depth` (`REVEAL` in `photo-card.ts`):

- **Behind lines first**, top to bottom, then the front lines, 0.32 s apart, the first 0.35 s into the card, after
  the entrance has settled.
- **A line behind rises** from 0.75 of its cap height below its place over 0.85 s (ease out), fading in over its
  first 0.12 s, so it arrives solid (a 0.3 s fade read as a cheap dissolve to a blind judge). It is drawn behind
  the person all the way, so it comes up from behind them and they hide it on the way.
- **A line in front slides in** over the person over 0.75 s, from 16% of the frame's width to the right, or from
  the left when the right has no room inside title-safe; with room on neither side, only as far as keeps it inside
  (`slideOf`).
- **Each is smeared along its own path** by its own speed over the shutter, on top of the camera's smear.
- The camera's push and drift carry each line as it comes in, so the parallax is already running when it lands.
  The layout is the one at rest; a line's reveal only offsets it.

The demo's hero cards (`projects-cards/trail-hero-v2`) are `dur=4.6 in=focus out=zoom frame=full depth=extreme
reveal=depth` with a slow push and a drift the layout can keep readable: TRAIL RUNNERS `zoom=1..1.12
drift="-0.045,-0.01"` (its near leaves crossed RUNNERS, so it fell back to no near layer), ADAM / GORDON BELL
`zoom=1..1.06 drift="0.015,0.01" big=2`. A wider drift than the layout can hold puts every line in front.

## The near layer (`fg=`)

DOAC's FURY is crossed by the crowd's heads and cameras in front of it: a third plane, nearer than the type. A card
gets one from the photo's own depth map (made as the plate's is, on the photo, not the plate) and its person matte
(`ensureNearMatte` in `src/tools/depth-map.ts`):

- **What is near.** Pixels nearer than the person by 15% of the depth's range anywhere (a branch over the lens),
  or by 6% in the lower band (below 55% of the height) or the side bands (20% of the width each side). The
  person's depth is the median over the main person: the matte's connected part under the largest face, which is
  never near, so their own hands stay with them. Worked at a quarter size, feathered, scaled back up, and kept by
  the depth's and the matte's hashes. Under 0.4% of the image, there is none.
- **Drawn last.** Over the front lines, the photo through the near mask, at the most parallax (1.5 with
  `strong`, scaled with the other presets), a little soft. The person is then drawn through their matte less the
  near mask, and the plate with the near objects taken out as well, so nothing is drawn twice and the leaves leave
  no copy behind as they move ahead. Gemini fills what the near mask covers (`src/tools/helpers/clean-plate --mask`), and its
  answer is merged over the plate only there, so the rest of the plate is unchanged; it is kept as
  `<plate hash>.plate-nonear-<near hash>.png`. Without Gemini it is the stretch fill of [The plate](#the-plate).
- **Only when it matters.** With `fg=auto` (the default) it is drawn when it covers at least 0.5% of the frame's
  area inside the lines' boxes (`FG`; at 1% TRAIL RUNNERS' leaves, 0.9%, were dropped); `STUDIO_TYPE_DEBUG=1` prints the share. The layout knows the near layer: a
  front line crossed by up to a quarter of it scores better, past 40% costs, and the readable floor counts it
  (Behind lines). `fg=off` turns it off.
- **Which photos.** The race photos of Adam have no foreground: the spectators in the finish shots are behind
  him by the depth. The demo's fourth card uses a trail shot from the photographer's other folder (SUE_4447), with
  leaves between the lens and the runner; they cross TRAIL's T and RUNNERS' R.

## Freeze cards (`@freeze`)

A card can be made from the video itself: the talking head freezes, the lines layer in behind and in front of the
person with the card's 2.5D move, and then the picture unfreezes back to the live shot. It is Diary of a CEO's intro
move, and it needs no photo. The image is `@freeze`, the camera's frame at the cue:

```
I'm **Adam** Gordon-Bell
> [1]: photo-card @freeze "ADAM / GORDON BELL" big=2 dur=2.2 pad=-0.1
```

`at=` takes the frame that many seconds after the cue's start (`at=0.3`, or negative), for a better expression than
the one on the word. Every other argument works as on a photo. The sound is the recording's, which a card never
touches, so the voice runs on under the frozen picture.

- **The frame.** Compile (`src/tools/freeze-frame.ts`) evaluates the composition at the card's start plus `at=` and
  takes the biggest recording picture on screen: the camera, wherever it is, with the cut, the lip-sync offset and
  the camera's zoom already in. A deck is never the camera: with the deck as the picture it takes the camera in the
  slide's hole or the corner (and says so: the card then grows from that box), and with no camera on screen it
  leaves the card out with a warning to cut to the camera for it. That source frame is read out of the recording at full size (an accurate seek to
  its own timestamp) into the analysis cache as `<picture hash>.freeze.<frame>.png`, and becomes the card's image.
  Where the camera's picture is (its crop and its box) is kept for the card's start and for its end, with its
  grade, look and teeth, since the frozen frame is the raw recording.
- **The matte.** When the recording has a per-frame person matte at that time ([layers.md](layers.md); any level,
  best first), its frame is the card's matte (`….freeze.<frame>.matte-<level>.png`), so the cut-out is the one the
  live layers use; Vision's still pass still gives the face boxes for the framing. Otherwise the still matte is
  run on the frame, as on a photo. The plate, the near layer and `depth=map` are made from the frame as from a photo.
- **The framing.** The auto-framing is the photo's. A webcam's face is big (the kubecon-promo take's is 39% of the
  frame's height against FRAMING's 17%), so the crop comes out as the whole frame, and the punch-in is the card's
  own push. A wide shot with a small face gets a tighter crop and a bigger punch.
- **The push and the margin.** A head that fills the frame leaves little room for the lines: a line behind it has
  to sit at the top of the head, where the hair clips it from below, and a line in front over the chest. So a
  freeze card pushes less (`FREEZE.zoom`, 1..1.06, unless `zoom=` says), drifts sideways only (`FREEZE.drift`), and
  pushes in about the top of the face rather than its middle, so the push crops the chest a little and keeps the top
  of the head in view. Its lines stay 5% inside the frame (`FREEZE.margin`, title-safe; a photo card's is 3.5%) at
  every frame from the lines' landing to the exit's start, the push's far end included (`freezeViews`), not only at
  the hold's two ends. If the line behind then cannot keep every letter under 40% hidden, the block shrinks, past a
  photo card's floor (the widest line down to 32% of the width, `FREEZE.smallest`, and caps down to 5% of the
  height, `FREEZE.capMin`), before every line goes in front. With the photo card's 1..1.2 about the face's middle,
  both demo cards fell back to every line in front, and ADAM / GORDON BELL to the stack in the middle, over the
  face; at 1..1.1 with the 5% margin, GORDON BELL went over the hair. Measured on the demo's render, the type's top
  is 5.9–6.9% below the frame's top through both holds.
- **In: `in=freeze`** (the default with `@freeze`). The card's first frame is the live frame: every layer at the
  camera picture's framing (`liveCam`: card space through the card's crop to the image, through the camera's crop
  to its box), the frozen frame drawn whole under the plate, the camera's own grade and none of the card's. Over
  `FREEZE.inS` (0.42 s) the layers part as they ease from that framing to the card's, each at its depth; an
  exposure flash (+1.1 stops, peak on the second frame, gone in 0.2 s) with the colour drained to 15% and a white
  wash (40% at the peak) marks the freeze; the card's darker look, its vignette and the plate's softness come in; the plate fades in over the
  frozen frame as the layers part. The lines come in from 1.45× bigger, each by its depth, from 0.12 s.
- **The hold** is the photo card's push, drift and parallax.
- **Out: `out=unfreeze`** (the default with `@freeze`). Over the last `FREEZE.outS` (0.36 s) the lines zoom on past
  the lens and fade, and the layers close back to one plane where the camera's picture is at the card's end, in its
  own grade. The last frame (`FREEZE.dissolveS`, 0.04 s) dissolves the frozen frame into the live picture under
  it. The head has moved by then, so it is a matched cut: same framing, a new expression. A 0.1 s dissolve was
  tried first and showed two heads. `out=whip` (or any exit) works too, and `in=` likewise
  takes the photo moves.
- **Demo.** `~/sandbox/studio-next/projects-freeze/kubecon-freeze/kubecon-freeze.md` is the KubeCon promo with
  two freeze cards, RUNS ON / KUBERNETES and ADAM / GORDON BELL (`at=0.7`, for open eyes); the render is
  `~/sandbox/studio-next/share/freeze-card-v2-720p.mp4` and `freeze-card-v2-sheet.jpg` (the first version's, without
  the title-safe margin, are `freeze-card-720p.mp4` and `freeze-card-sheet.jpg`). A blind judge scored six of its
  frames against six of DOAC's at 3.7 / 3.0 / 3.7 (professional, depth, readability) against 4.2 / 2.7 / 4.3; the
  first try (AI RUNNING / COACH, a letter of the line behind up to 60% hidden) had readability 2.8.
- **`at=` and the first frame.** With `at=` the frozen frame is not the one on screen at the cue, so the first frame
  jumps from one expression to the other, under the flash.
- **Not done.** A freeze of a picture-in-picture freezes its frame to the whole card; the entrance starts from the
  PiP's box, so it grows to fill the frame. The camera's moves under the card keep running (a slow zoom carries
  on), which the exit follows by ending where the camera is then.

## The look and the theme

A card's colours come from the project's theme, not from the code: the lines' fill and ramp, their shadow, the
photo's grade and the vignette's strength. They are the `photo-card:` part of the look ([themes.md §
Look](themes.md#look)); the built-in default theme's `look.yaml` holds the defaults below, and a test keeps them
equal to `CARD_THEME` in `photo-card.ts`. A cue's `color=`, `ramp=`, `shadow=` and `grade=off` still win.

| Key        | Default                                        | Does                                                                         |
| ---------- | ---------------------------------------------- | ---------------------------------------------------------------------------- |
| `color`    | `#EFEFF0`                                      | the lines' fill, a cool off-white                                            |
| `ramp`     | `off`                                          | flat; a colour fades the fill to it at the baseline (`#C8C8C8` was the look) |
| `shadow`   | `rgba(0,0,0,0.45)`                             | the lines' soft shadow                                                       |
| `grade`    | exposure −0.45, contrast 1.12, saturation 0.88 | the photo's grade; any of exposure, contrast, saturation, temperature, tint  |
| `vignette` | `0.72`                                         | the vignette's opacity, 0 to 1                                               |

Flat is the default since a blind judge preferred it in four pairs of four against the white-to-grey ramp, which
read as "a dated metallic template"; DOAC's lettering is flat, measured 239–242 grey.

## What it draws

At a frame, each instant of a card is:

```
picture   the plate (still, its depth's transform; graded, soft)
occluder  depth=map: each slice, the plate through its depth mask, far to near
picture   the vignette (still with alpha, the whole frame, at the theme's opacity)
text      the behind lines (their depth's transform, the theme's fill)
occluder  the photo again through its still matte (matte.still: a PNG), at the person's depth
text      the front lines (their depth's transform, the theme's fill)
occluder  fg: the photo through the near mask, at the near depth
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
- **Plate.** About 15 s per photo with Gemini, once; the fallback well under a second.
- **Rendering.** The 33 s demo with three cards renders at 19 fps at 1080p on the Radeon Pro 5500M, all 992 frames
  in 52 s (35.5 fps before the depth: the plate's blur and grade and the person's grade cost per instant). A held
  frame is a plate, a vignette, one cut-out and two text runs. A moving frame repeats that per instant.
- **What a held frame cost, and what was done (2026-12-13).** At 1080p a held card cost about 10 ms per instant,
  two instants a frame, plus the 4K recording under it decoded, uploaded and drawn. Most of an instant was the
  lines' soft shadow, a blur mask filter on 250 px glyphs; it is now a layer blur (`renderer/src/type.rs`), the
  same picture. A hold is now one instant, and the recording under it is only decoded. Over the demo's whole draw
  list (992 frames, 256 of them cards, under a load average of 40–80) the render went from 80–81 s to 70–75 s, about
  35 ms saved per card frame. Drawing the plate and the photo from copies scaled to the output saved 0.4 ms a
  frame, so it was not done; the plate's blur costs nothing measurable.

## Demo

`~/sandbox/studio-next/projects-cards/kubecon-cards/kubecon-cards.md` is the KubeCon promo
(`examples/kubecon-promo`) with three cards. The renders and sheets are in `~/sandbox/studio-next/share/`:
`photo-cards-v4b-720p.mp4` (the near layer's plate without the leaves), `photo-cards-occlude-bold.jpg` (card A,
the default against `occlude=bold`), `photo-cards-v4-720p.mp4` and `photo-cards-v4-vs-doac.jpg` (the fallbacks and
the near layer; v3's,
`photo-cards-v3-720p.mp4` and `photo-cards-v3-vs-doac.jpg`, added auto-framing and DOAC's type scale; v2's are
`photo-cards-v2-720p.mp4` and `photo-cards-v2-vs-doac.jpg`) (card B against TYSON / FURY, frame by frame across the
entrance, the hold and the exit), and `photo-cards-layered-vs-depthmap.mp4` / `.jpg` / `-detail.jpg` (card A with
`depth=strong` against `depth=map`; the detail crops the background, where they differ). The first version's are `photo-cards-demo-720p.mp4`, `photo-cards-sheet.jpg` and
`photo-cards-vs-doac.jpg`. The hero cards' second pass (readable over the hold, title-safe, flat type, the
coordinated exit) is `photo-cards-hero-v2-720p.mp4` and `photo-cards-hero-v2-sheet.jpg` (old against new against
DOAC, lettered). The third pass (the readable floor loosened to DOAC's, so the words go behind again and TRAIL's leaves
come back) is `photo-cards-depth-v3-720p.mp4` and `photo-cards-depth-v3-sheet.jpg`. A blind judge scored depth /
readability out of 10: TRAIL RUNNERS 5 / 10 before, 8 / 8 after; ADAM GORDON BELL 4 / 10 before, 7 / 6 after (the
head still takes most of the D); DOAC's TYSON / FURY 8 / 8. MONSTER stays in front by default; with `occlude=bold`
it went behind at 7 / 5 ("MON_TER").

- **MONSTER / OF MAZINAW.** Adam on the trail at the Monster of Mazinaw 30K (race photographer's SUE_4482). The cue
  is `in=zoom out=zoom`.
- **ADAM / GORDON BELL.** Adam at the finish, flags behind (SUE_6689). The cue is `in=whip out=whip big=2`.
- **KUBECON / SALT LAKE CITY.** A generated edit of an Adam frame on a keynote stage. The cue is
  `in=focus zoom=1..1.18`.

## Not done yet

- **A narrow head.** Behind a head alone (no raised arms) a big word loses most of a letter, so such a photo falls
  back to every line in front: readable, with less depth. Raised arms, as TYSON's, hide a letter's middle and keep
  its edges.
