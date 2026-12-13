# Stat counters, title cards and lower thirds

Three verbs for the graphics talking-head creators put over a speaker, ranked #4 to #6 in the effects catalog
(`~/para/projects/studio-next/research/r16-effects-catalog.md`): a number that counts up, a family of title cards,
and lower thirds and tags. Only the native engine draws them (the default; Remotion leaves them out). The stat,
the tags, the terminal and the lower third are placed from the face track, so they never cover the face.

On a portrait frame (`FRAME 9:16`) there is no room beside the head, so everything that stands beside it on a
landscape frame (the stat, chips, `later` and the terminal) goes centred under the chin instead, its top a quarter
of a face height below the face box, shrinking to fit the width and the room above the bottom margin. The lower
third and the stamp keep their bottom corner and shrink to fit the width.

```
**every year consistently he has beat me.**
> [1]: stat "100%" label="of races won by Malcolm" pad=-0.2,0.5

It **runs on Kubernetes and K agent**
> [1]: title "$ kubectl apply -f coach-agent.yaml / agent.kagent.dev/coach created" style=terminal

**I'm Adam Gordon-Bell, I work for Pulumi,**
> [1]: tag name="Adam Gordon Bell" role="Developer Advocate, Pulumi"
```

A worked example with each one used once on a 33 s webcam promo:
[`examples/kubecon-promo/kubecon-titles.md`](../examples/kubecon-promo/kubecon-titles.md).

Each block holds for its bold range, like any overlay (`pad=` and `dur=` work as usual). A single bold word holds 3 s
(`tag`: 3.5 s). Everything fades out over its last 0.25 s. Text is split into lines on ` / `, with a space on each
side, so a path or a URL keeps its slashes.

## `stat`: a number that counts up

```
> [1]: stat "3.2x" label="faster deploys" from=0
```

- **The number** is the first run of digits in the quotes, with its commas and decimal point. What comes before it
  is the prefix and what comes after is the suffix, so `"$1.2M"`, `"99.9%"`, `"12,400"`, `"3.2x"`, `"250K"` and
  `"~40 ms"` all work. It counts with the decimals and separators as written: `"3.2x"` shows `0.0x`, `1.4x` …
  `3.2x`.
- **The count** starts 0.1 s into the block and takes 1.2 s, or 55% of a shorter block (`count=` sets it in
  seconds). It is eased out: it rises fast and then settles onto the final digits, and is exact once it lands.
  `from=` sets where it starts (default 0). A count-down works too (`from=` above the number).
- **No jitter.** The digits are set with tabular figures (Montserrat Bold's `tnum`), so every figure has the same
  width. The count is right-aligned in the final number's box, so the suffix never moves while the digits change,
  even when the digit count does (`0%` → `100%`).
- **The landing** is a small pop: the number scales up 8% and back over 0.24 s. Then a short accent rule draws in
  and the label rises in under it, in tracked capitals.
- **Size and place.** The number's cap height is 13% of the frame, and it shrinks (down to 7%) to fit the clear room
  beside the head. The block is centred in that room, with its text hanging from the edge nearer the person, and
  sits about level with the mouth. A portrait frame (`FRAME 9:16`) has no room beside the head, so there the block
  is centred under the chin, and shrinks (to the same 7%) to fit above the bottom margin.

| Argument  | Does                                                                    |
| --------- | ----------------------------------------------------------------------- |
| `label=`  | the line under the number, in capitals                                  |
| `from=`   | where the count starts (default 0)                                      |
| `count=`  | seconds the count takes (default 1.2, at most 55% of the block)         |
| `side=`   | `left` or `right` of the person; `auto` (the default) is the freer side |
| `accent=` | the rule's colour (default the theme's accent)                          |
| `color=`  | the number's colour (default white)                                     |

## `title … style=`: the title family

`title` with `style=` is the typed-title family. Without `style=`, `title` is still the text pill.

| Style      | What it is                                                                                                                                                                                                                                                                                                           |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `chapter`  | a full-frame card. `"Chapter 2: The Migration"` splits at the colon into a small kicker (tracked 0.38 em) (white at 66%) over the title in white capitals (tracked 0.12 em), with a short accent rule under it. Two lines are the kicker and the title as written. The letters come in left to right, each out of a blur |
| `terminal` | typed letter by letter in JetBrains Mono at about 30 letters a second (each gap varies a little, the same way every render), with a block cursor that is solid while typing and blinks after. A line starting `$ `, `> ` or `# ` is a command: its prompt is green. A line after a command that has no prompt is its output and appears whole once the command is typed |
| `stamp`    | a place and date: `"Salt Lake City / Nov 2026"` is drawn as `SALT LAKE CITY · NOV 2026` in tracked capitals in a bottom corner, with the dot in the accent colour. The letters come in left to right and close up from slightly wider                                                                                 |
| `later`    | a time jump: `"2 hours later"` in Montserrat Black capitals. Over the picture it stands beside the head, on one line or broken in two (whichever is bigger in the room, up to 8.5% of the height), under a short accent rule, and pops in from 108%. `bg=card` centres it on a black card instead. A second line is a small tracked subtitle in the accent colour |

The terminal is a dark panel (92% opaque, a hairline border, a soft shadow and three faint dots), at least 38% of
the frame wide, with its text's cap 3% of the height. It stands beside the face on the freer side, between the
face box and 3% from the frame's edge: it may cover hair, an ear or a shoulder, never the face. Too wide for that
band, it shrinks down to a 2.6% cap; still too wide, it goes under the chin on that side, over the body, and failing
that it sits centred low in the frame. Keep a command short (about 30 characters) for it to stand beside the head.
`panel=off` draws the text alone, larger and with a shadow.

| Argument  | Does                                                                          |
| --------- | ----------------------------------------------------------------------------- |
| `bg=`     | chapter: `card` (the default, a near-black card) or `over` (a 60% dark scrim over the picture); later: `card` or `over` (the default) |
| `panel=`  | terminal: `off` for the text without its panel                               |
| `side=`   | terminal and stamp: `left` or `right`                                         |
| `accent=` | the chapter rule, the stamp's dot, the later rule and subtitle; terminal: the prompt |
| `color=`  | the main text's colour                                                        |

## `tag`: lower thirds and callout tags

```
> [1]: tag "KubeCon NA 2026 / Talk: an AI coach on Kubernetes"
> [1]: tag name="Adam Gordon Bell" role="Developer Advocate, Pulumi"
> [1]: lower-third name="Adam Gordon Bell" role="Developer Advocate, Pulumi"
```

- **Chips** (the default, one per line, up to four) are bold white chips with dark Montserrat Bold text, the cap 3%
  of the height. They are stacked beside the face on the freer side, lined up on their outer edge, centred a little
  below the eyes. They may cover hair, an ear or a shoulder, never the face box; a stack too wide for that band
  shrinks, down to a 2.1% cap. Each chip enters on its own spoken word when the transcript has it, otherwise 4 frames
  after the one before. A word heard after the block (or in its last 0.4 s) stops compile, naming the chip and the
  word: bold a phrase that covers it, or lengthen `pad=`. It fades in, scaling up from 90% and sharpening out of a
  slight blur, over 0.22 s.
  `look=edge` gives dark chips with an accent bar on the outer edge, `look=bare` text with a shadow and no plate;
  `tone=dark` or `tone=light` flips a chip's plate. A blind judge picked the white chip over both.
  `font=serif` sets the chips in DM Serif Display (bundled, SIL OFL) on a plate with a little more room, since a
  serif's ascenders and descenders reach further past its caps. It is not the default: a blind judge rated serif tags
  (Ali Abdaal's) highest, and in a blind check on the kubecon demo the roomier serif chip beat the default; on the
  default plate it lost, as cramped.
- **The lower third** (`style=name`, or `name=` and `role=`) is the name in Montserrat Bold (cap 3.65% of the height) over the role in Medium (2.4%),
  on a soft dark plate (62% opaque) with an accent bar on its outer edge. It goes in a bottom corner at the title-safe
  margin. That is the freer side, or the other corner if the head reaches the first. On the left the plate wipes out
  of its corner over 10 frames with the text wiped in behind its edge. On the right the text slides and fades in.
  It leaves over 8 frames. When the plate would be wider than the frame's margins allow (a long name on a 9:16
  frame, where 3.65% of the height is large), name and role shrink together to fit.
- `lower-third name="…" role="…"` is the same lower third. `lower-third name="…" title="…"` is still the older name
  card.

| Argument             | Does                                                    |
| -------------------- | ------------------------------------------------------- |
| `style=`             | `chip` (the default) or `name` (the lower third)        |
| `name=`, `role=`     | the lower third's two lines                             |
| `side=`              | `left` or `right`                                       |
| `tone=`              | chips: `light` (the default) or `dark`                  |
| `look=`              | chips: `pill` (the default), `edge` or `bare`           |
| `font=serif`         | chips: DM Serif Display instead of Montserrat Bold      |
| `accent=`            | the lower third's bar (default the theme's accent)      |

## How it is placed

The place is chosen once per block, so nothing follows the head around (`src/compositor/titles-layout.ts`).

- **The head** comes from the face samples over the block, mapped through the picture that shows the recording (the
  same `blockFaces` as editorial type). It is the union of every face box over the block, widened by 0.18 face
  widths each side, 0.45 face heights above for the hair and 0.2 below for the chin.
- **The room beside it** is the band between the head (plus a gap of 3.5% of the width) and the title-safe margin
  (6% of the width), on the side with more room unless `side=` names one. With no face (a screen recording, a slide)
  it is the right half of the frame.
- **Bottom corners** (the lower third, the stamp) are at the title-safe margin, the plate's bottom at 90% of the
  height. If the head reaches into the chosen corner, the other one is used.
- `tests/titles-stats.test.ts` checks that no op of any of them touches the face box, frame by frame.

## How it is built

The verbs extend editorial type's machinery rather than copying it:

- the renderer's own shaping (`studio-render --shape`, which now also takes OpenType features such as `tnum`);
- the face samples the planner attaches (`typeFaces`) and their mapping onto the frame (`blockFaces`);
- word timing (`timeTypeWords`) for chips;
- the text op and fill op the renderer already draws.

Nothing new is drawn in Rust.

| File                                | Does                                                                                                                         |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `src/verbs-titles.ts`               | the verbs: arguments to actions, and the number parser                                                                       |
| `src/types/titles.ts`               | the actions                                                                                                                  |
| `src/planner/titles-block.ts`       | the face samples over each block, and each chip's spoken time                                                                |
| `src/compositor/titles.ts`          | the ops at a frame: timing, easing, sizes (the constants at the top: `STAT`, `CHIP`, `LOWER`, `CHAPTER`, `STAMP`, `LATER`, `TERM`) |
| `src/compositor/titles-layout.ts`   | the head and the room beside it                                                                                              |
| `src/compositor/titles-shape.ts`    | every run of text shaped before the draw list is written. A stat shapes every string its count shows                         |

Their layers are their own (`stat+tag` at z 10, `title-style` at z 11), so they never rename another verb's layer.
The native preview (`just motion preview <project> --engine=native`) shapes them too, and editorial type with
them, as a render does.

The timings come from the catalog's reference clips:

- Matt D'Avella's rep counter for the count;
- Ali Abdaal's chips: a quick fade-and-sharpen and a stack aligned beside the head;
- Veritasium's lower third (a rule and a role) and chapter card (letters left to right, wide tracking);
- Colin and Samir's time jump (bold capitals, a hard pop);
- Johnny Harris's place title.

The dev-niche `>_` card is the terminal.

Not done yet:

- the big-stat grid behind the number (Mrwhosetheboss's "1 in 5");
- tick sounds on the count (they wait for the SFX cue library);
- a matte-aware placement for a lower third over a wide body (only the face is kept clear).
