# Editorial type

Big words on screen, timed to what the speaker says: `type` is a verb like `title`, with two to four lines in
quotes. Only the native engine draws it (the default; Remotion leaves it out and says so).

**Use `style=front`.** It is the recommended preset and the stable one: every line in front of the person, small
lines around a BIG one, each word landing on its spoken word. It needs no matte and works on any framing. The
other look, lines partly hidden behind the speaker's head, is [experimental](#experimental-masked-type).

```
So **last year I built an AI running coach.**
> [1]: type "LAST YEAR I BUILT / *AN AI RUNNING COACH*" style=front pad=-0.1,0.4
```

For big lines on a still photo instead of the speaker (a name card, as DOAC cuts to a photo of the guest), see
[photo-cards.md](photo-cards.md): the same shaping and the same person-matte occluder, with the photo's own matte.

A worked example, four blocks on a 33 s webcam promo: [`examples/kubecon-promo/kubecon-type.md`](../examples/kubecon-promo/kubecon-type.md)
([README](../examples/kubecon-promo/README.md)).

## Writing a block

The lines go in quotes, with `/` between them, top to bottom. Words are matched against the transcript forward
from the cue, so a line may use the speaker's words in its own order or leave some out. A written word the speaker
didn't say enters just after the word before it. A range anchor (several bold words) is the natural length: the
block holds until the last bold word ends, then fades out over 0.15 s. `dur=` and `pad=` work as on any overlay
(`pad=-0.1,0.4`: in 0.1 s early, out 0.4 s late). Captions are hidden while a block is up. Two blocks on one layer
must not overlap; lint says so when they do.

## Foreground kinetic type: `style=front`

Every line in front, in a band over the chest. Nothing goes behind the person, so no matte is made or read; it is
cheap and works on any framing, a seated interview or a tight selfie.

- **Big and small.** A line in `*stars*` is big (`"*MOMENT* / FOR ME"`). With none marked, the middle line is big
  (the second of two, the third of four). Big lines are Montserrat Black, small ones Montserrat Bold, all capitals,
  centred, white with a soft shadow.
- **Sizes are of the frame, not the face**: a big line's cap height is 12% of the frame's height, and it shrinks to
  stay within 80% of the width (86% on a portrait frame). Small lines are 0.56 of it, kept between 4.5% and 7.2% of
  the height. The gap between a baseline and the next cap top is 0.24 of the bigger cap.
- **The band**: the last baseline sits at 90% of the height (80% on a portrait frame), and the block stacks up from
  there. It moves halfway from the frame's centre toward the face. If its top would reach above 0.85 face heights
  down the face box (about the chin, below the mouth; the median over the block), it shrinks to as little as 80%.
- **Entrances**: each word enters on its own spoken word, a frame early. Small words rise in out of a slight blur
  (0.15 s). Big words pop, scaling down from 125% (0.17 s). `in=focus` makes them sharpen out of a blur instead
  (0.23 s), and any other `in=` sets the big lines' entrance. `by=line` brings in each line on its first word.
- `place=`, `font=`, `occlude=` and `behind=` belong to the masked layout and are refused.

| Argument  | Does                                                                                                                                                 |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `in=`     | the big lines' entrance (`focus`, `wipe`, `stretch`, `blur`: as in the masked table below); small lines always rise in                               |
| `by=line` | each line enters on its first spoken word, instead of word by word                                                                                   |
| `color=`  | CSS colour (default white)                                                                                                                           |
| `shadow=` | a soft drop shadow in this colour; on by default (black at 50%), `shadow=off` drops it                                                               |
| `stroke=` | an outline round each letter, 0.035 em wide, in this colour; `stroke=on` is near-black                                                               |
| `nudge=`  | per line, a shift after the layout, as fractions of the frame's width and height: `nudge="0.05,0/0,-0.02"` (an empty part leaves a line where it is) |

The numbers come from three target frames made with an image model (Gemini 3 Pro image) and measured: the
temporal-video intro with the spoken words added in the style of a well-known interview show's kinetic text.
They agree with 28 interview lines measured in R13 (`~/para/projects/studio-next/research/r13-occlusion-reference.md`).
The constants are `FRONT` in `src/compositor/type-layout.ts`.

Not done yet: a big word and small words on one line (`MOMENT for me`), and an accent colour or highlight box on
the big word.

## Experimental: masked type

> **Experimental.** The masked layout is still being tuned, tight framing (a head that fills the frame) in
> particular, and its numbers and defaults may change. For a video going out, use `style=front`.

Without `style=front`, `type` is the masked look: big lines around the speaker's head, each fitted to one column so
short lines come out huge. The upper lines go behind the person, placed so the head hides part of them but every
word still reads; the rest come in front, on the chest, leaving the face clear. It is the look of Oren John's
Shorts; the research is in `~/para/projects/studio-next/research/r6-editorial-type.md`. The person matte it reads is
[layers.md](layers.md)'s.

```
**Software has gotten a lot easier**, but getting infrastructure changes into production can still be quite challenging.
> [1]: type "SOFTWARE / GOT / EASIER"
```

Each line enters as its first word is spoken.

| Argument                | Does                                                                                                                                                                              |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `place=auto`            | the default: the leading lines go up by the head and behind the person, the rest on the chest in front. Which lines go up, how low, how big and how far aside is searched (below) |
| `place=above`           | every line above the brow, in front                                                                                                                                               |
| `place=behind`          | every line up by the head, behind the person                                                                                                                                      |
| `place=below`           | every line on the chest, in front                                                                                                                                                 |
| `in=wipe`               | left to right behind a soft edge, clearing a slight blur (0.3 s). The default, except for a line behind the head                                                                  |
| `in=stretch`            | the line arrives stretched 1.9× tall and smeared, and settles (0.2 s). The default for a line behind the head                                                                     |
| `in=blur`               | letters arrive left to right, each out of a blur (0.3 s)                                                                                                                          |
| `in=focus`              | the line (or word) sharpens out of a blur, settling from 108% (0.23 s)                                                                                                            |
| `by=word`               | each word enters on its own spoken word, instead of the whole line on its first                                                                                                   |
| `font=serif`            | the default: Noto Serif Display ExtraCondensed Black, −0.04 em tracking. `font=sans`: Montserrat Black                                                                            |
| `color=`                | CSS colour (default `#FAF8F2`, an off-white)                                                                                                                                      |
| `stroke=`               | an outline round each letter, 0.035 em wide, in this colour; `stroke=on` is near-black. For type that has to read over both a bright sky and a dark shirt                         |
| `shadow=`               | a soft drop shadow (0.05 em blur, 0.025 em down) in this colour; `shadow=on` is black at 55%. The reference uses only a faint one, over a plain wall                              |
| `occlude=more` / `less` | let the person hide more (30–55%) or less (5–25%) of a behind line than the default 15–40%                                                                                        |
| `nudge=`                | per line, a shift after the layout, as fractions of the frame's width and height: `nudge="0.05,0/0,-0.02"` (an empty part leaves a line where it is)                              |
| `behind=`               | the mattes a behind line goes behind ([layers.md](layers.md)). It defaults to `person` except with `place=above` or `below`                                                       |

### How the masked layout is placed

The layout is the planner's, done once per block, so nothing follows the head (`src/compositor/type-layout.ts`).

- **The face** comes from the face samples (`<video>.faces.json`) over the block, mapped through the picture that
  shows the recording (full frame, a PiP or a deck hole). The brow is taken low over the block, and so is the chin.
- **The column** is 75% of the frame's width, centred (90% for a block that goes behind). On a landscape frame it
  is at most 2.6 face widths wide (3.6 behind), centred on the face. Cap height is at most 24% of the frame.
- **Up:** the upper lines stack up from just over the brow, with a gap of 1.2% of the frame's height, below a
  15% top margin (6% on landscape).
- **Below:** the chest group starts under the chin (0.32 face heights; 0.12 on landscape). A group that does not
  fit its room shrinks as one.
- **How much the person hides** (`OCCLUSION` in `type-layout.ts`, one place for the numbers; they are R13's
  measures of 52 lines from Oren John's blocks and DOAC cold opens, `~/sandbox/studio-next/reference/measure/`).
  The block is placed by face-relative rules first, then nudged. The behind line (the last one up) has its bottom
  0.1–0.5 face heights above the face top and its centre 0.5–0.75 above; a hero word (one word, cap at least 0.7
  face heights) may drop to 0.2 below the face top, and nothing reaches the eyes. Lines above it stack into clear
  space. Before the draw list is written, six frames of the person's matte over the block are read onto a 10 px
  grid (`src/compositor/type-matte.ts`, cached beside the matte), and the nudge (the bottom in 0.1 face-height
  steps, scale 100/90/80%, sideways up to 12% of W freely and 24% at a cost) is scored against it at the worst
  frame: a behind line 5–15% hidden (a hero 16–26%), never over 27%; no word over 27% (15% under four letters);
  the covered height in any column at most 0.45 of the cap (0.8 for a hero), so the head clips letters from
  below; the line's first and last letters never more than half hidden; at most one interior letter of a word
  gone. Front lines stay under the chin, at most 0.9 face heights tall (1.1 for one big word). The window above
  the face is a preference: a big face high in a landscape frame leaves no room there, and the block then goes
  mostly in front. `STUDIO_TYPE_DEBUG=1` prints each block's choice, and per behind line its coverage, depth and
  hidden letters.
- **Metrics:** the renderer shapes the lines (`studio-render --shape`, HarfBuzz) before the draw list is
  written, and the layout fits those numbers. The renderer then draws the same glyph ids at the placed
  positions, so the two agree to the pixel.

Each line becomes text ops in the draw list (`TextOp` in `src/compositor/types.ts`): glyph ids, pen xs and a
baseline, with the entrance state at that frame (opacity, blur, stretch and wipe). Behind lines come first,
marked `behind: [person]`, so the person's occluder follows them.
