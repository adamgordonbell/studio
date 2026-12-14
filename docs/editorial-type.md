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
block holds until the last bold word ends, then fades out over 0.15 s; a block that ends on a hard cut (the next
shot starts there with no switch animation) ends on the cut, with no fade. `dur=` and `pad=` work as on any overlay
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

| Argument                | Does                                                                                                                                                                                     |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `place=auto`            | the default: the leading lines go up by the head and behind the person, the rest on the chest in front. Which lines go up, how low, how big and how far aside is searched (below)        |
| `place=above`           | every line above the brow, in front                                                                                                                                                      |
| `place=behind`          | every line up by the head, behind the person                                                                                                                                             |
| `place=below`           | every line on the chest, in front                                                                                                                                                        |
| `in=wipe`               | left to right behind a soft edge, clearing a slight blur (0.3 s). The default, except for a line behind the head                                                                         |
| `in=stretch`            | the line arrives stretched 1.9× tall and smeared, and settles (0.2 s). The default for a line behind the head                                                                            |
| `in=blur`               | letters arrive left to right, each out of a blur (0.3 s)                                                                                                                                 |
| `in=focus`              | the line (or word) sharpens out of a blur, settling from 108% (0.23 s)                                                                                                                   |
| `by=word`               | each word enters on its own spoken word, instead of the whole line on its first                                                                                                          |
| `font=serif`            | the default: Noto Serif Display ExtraCondensed Black, −0.04 em tracking. `font=sans`: Montserrat Black                                                                                   |
| `color=`                | CSS colour (default `#FAF8F2`, an off-white)                                                                                                                                             |
| `stroke=`               | an outline round each letter, 0.035 em wide, in this colour; `stroke=on` is near-black. For type that has to read over both a bright sky and a dark shirt                                |
| `shadow=`               | a soft drop shadow (0.05 em blur, 0.025 em down) in this colour; `shadow=on` is black at 55%. The reference uses only a faint one, over a plain wall                                     |
| `occlude=more` / `less` | let the person hide more (30–55%) or less (5–25%) of a behind line than the default 15–40%                                                                                               |
| `gap=head`              | in a tight framing, a behind line of two words or more goes smaller and opens its word gap round the head (below)                                                                        |
| `*LINE*`                | a starred line is the block's key line: in a tight framing the word look puts it behind the head and the rest small in front (below)                                                     |
| `look=lines`            | in a tight framing, keep the block layout instead of the word look                                                                                                                       |
| `look=condensed`        | in a tight framing, the word look in Anton (condensed) with a dark outline: R14's F                                                                                                      |
| `contrast=`             | white type over a bright background: `s1` soft drop shadow (the default, automatic), `s2` outline, `s3` navy glow, `s4` warm white, `off`                                                |
| `glow=`                 | S3's glow, in `navy` (S3 as it was), `auto` (a dark tone picked from the footage behind the type) or a colour (`glow=#1a2a4a`). Implies `contrast=s3`; any other `contrast=` is an error |
| `nudge=`                | per line, a shift after the layout, as fractions of the frame's width and height: `nudge="0.05,0/0,-0.02"` (an empty part leaves a line where it is)                                     |
| `behind=`               | the mattes a behind line goes behind ([layers.md](layers.md)). It defaults to `person` except with `place=above` or `below`                                                              |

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
  mostly in front, unless the framing is tight (next). `STUDIO_TYPE_DEBUG=1` prints each block's choice (with
  `tight` and `room`, the room above the face in face heights), and per behind line its coverage, depth and hidden
  letters. `STUDIO_TYPE_DEBUG=2` also prints every candidate the search scored at no sideways shift.
- **Tight framing** (`TIGHT` in `type-layout.ts`). A selfie or a close-up has the face box taller than 30% of the
  frame (Oren John's is 15–20% in Vision's box), or less than 0.6 face heights of room above it, and R13's window
  above the face is off the frame. The rules below take over.

- **Metrics:** the renderer shapes the lines (`studio-render --shape`, HarfBuzz) before the draw list is
  written, and the layout fits those numbers. The renderer then draws the same glyph ids at the placed
  positions, so the two agree to the pixel.

Each line becomes text ops in the draw list (`TextOp` in `src/compositor/types.ts`): glyph ids, pen xs and a
baseline, with the entrance state at that frame (opacity, blur, stretch and wipe). Behind lines come first,
marked `behind: [person]`, so the person's occluder follows them.

## Tight framing

**The default in a tight framing is the word look** (below, `src/compositor/type-word.ts`). The block layout this
section goes on to describe is what `look=lines` and `gap=head` get.

### The word look: one big word through the face

Adam's pick from R14's close-framing references
(`~/sandbox/studio-next/share/close-framing-reference-sheet.jpg`,
`~/para/projects/studio-next/research/r14-close-framing-reference.md`) was G and H, reelkalakaar's TE[X]T and
CAP[C]UT. They are the most readable, because the head takes one letter the word doesn't need. E (a word gap
round the head) and F (a big condensed word with a stroke) are acceptable but less easy to read. The word look
follows G and H, with E as the fallback:

- **G, one word through the face.** The key line goes behind in Montserrat Black (`TYPE_FONTS.word`, white, no
  outline). That is the starred line, or else whichever one-word line, or two-word line of 9 letters or fewer,
  sits best. It is sized to 92% of the frame's width, with the cap at most 36% of the frame's height. Its centre
  is searched from 0.4 face heights above the face top to 0.55 below, which is forehead to eye level, and across
  the frame. Each spot is judged on the worst of the six sampled matte frames.
- **The rules a G spot must pass:**
  - 6–25% of the ink hidden, aiming for 10–20%.
  - At most one letter more than half hidden. It must be inside a word of 4+ letters, never a word's first or
    last letter, and never the word's only vowel.
  - Every other letter at most 35% hidden.
  - The line's first and last letters at most 5% hidden.
  - A word under 4 letters at most 12% hidden.
  - Among passing spots, a smaller word costs, and so does a taken letter far from the middle of its word.
- **E, the fallback for a two-word line** (each word at most 8 letters). The cap is 14–26% of the frame's height,
  centred from the eyes to the chin. The gap is at least the head's extent over the block, and at least 1.0× the
  person's median width in that band of rows. It is centred on the head, and no ink is hidden (2% at most).
- **Neither fits:** the whole block goes in front (`style=front`'s layout, with the key line big).
- **The rest of the block** goes small in front, in speech order round the key line (`style=front`'s layout for
  the small lines). Lines said before the key line stack down from a title-safe margin (5% from the top; style=front keeps 5% of the sides and its last baseline at 90%). Lines said after it stack up
  from the bottom band. The key line is searched only between the two stacks, so the block reads top to bottom in
  the order it is spoken (DEV / STAGING / PRODUCTION: DEV small at the top, STAGING big, PRODUCTION small below).
- **A starred line of 3+ words** keeps only its strongest word starred. That is the last word of 4+ letters that
  isn't a function word, since English puts the weight at the end of a phrase. The words before and after it
  become lines of their own: `*AN AI RUNNING COACH*` becomes `AN AI RUNNING` / `*COACH*`.
- **`look=condensed`** (R14's F, Dee Nimmin's FREE APP) sets the word look in Anton, a condensed heavy sans
  bundled under the SIL OFL (`src/renderer/fonts/OFL-Anton.txt`, from google/fonts `ofl/anton`). It gets a
  near-black outline 0.06 em wide, and automatic contrast is left off. It is an option, not the default.
- **For a feedback sheet,** `STUDIO_TYPE_WORD="look=G"` or `"look=E"` forces a look (its best spot, even past
  the rules), and any number key of `WORD` can be replaced the same way.

**On the temporal intro** (`masked-type-v3.jpg`, `masked-type-temporal-v3-720p.mp4` in
`~/sandbox/studio-next/share/`):

| Moment | Chosen            | Hidden | Cap (of H) | Taken letter                              |
| ------ | ----------------- | ------ | ---------- | ----------------------------------------- |
| 1      | G: DATA           | 20%    | 36%        | A(2)                                      |
| 2      | G: GREAT          | 22%    | 32%        | E(3)                                      |
| 3      | E: RAN \_\_\_ IT  | 1%     | 17%        | none; the gap is 1.19× the person's width |
| 4      | front             | –      | –          | –                                         |
| 5      | E: MAKE \_\_\_ IT | 1%     | 14%        | none; 1.24×                               |

The G candidates that fail:

- AGAIN: 28% hidden.
- CONFLICTS and RERUNNABLE: at their width-fitted size the head takes 3 letters.
- KEY: a word that short is never hidden.

**Limits.**

- Our head is about 30% of the frame's width, against about 13% in G and H. So only a short word, set huge, loses
  just one letter, and even then the letters either side are clipped.
- The vowel rule is a heuristic, not a dictionary check.
- White type over a bright sky has little contrast (DATA). G and H were shot against dark rooms. Automatic
  contrast (below) handles it.
- The gap is static over the block, so E's gap is wider than the head on most frames.
- F (condensed with a stroke) is not implemented: no condensed sans is bundled.

### Automatic contrast

White type over a bright background loses its edges, so on a sheet a letter over the sky looks half transparent.
Measured against a render with no type, every glyph is drawn fully opaque. Only the matte's soft edge at the head
is partial. The faded look is low contrast, plus one still (3E, AGAIN) caught mid-wipe, 0.15 s into a 0.2 s
entrance. Sheets now sample a block after its last word has settled.

- **What it measures.** `type-matte.ts` reads the picture's luma on the matte's grid at the same sampled frames
  (`props.lumaGrid`). A line gets `contrast` when, at the median frame, more than 30% of the cells under its
  visible ink have luma over 175. For a behind line, the person's cells are left out. Dark backgrounds get
  nothing: on the desk takes, no line was marked.
- **What it draws** (`CONTRAST.styles` in `type.ts`):
  - **S1 (the default):** a soft drop shadow, down and right, 50% black.
  - **S2:** a 0.035 em near-black navy outline.
  - **S3:** a dark navy glow.
  - **S4:** a warm off-white with a faint shadow.
- **Which style, automatically.** A soft shadow does nothing at small sizes, so the treatment scales with size and
  brightness:
  - A line under 8% of the frame's height gets S2 (the outline).
  - A big word over a very bright background (mean luma under its visible ink above 0.8) gets the strong shadow:
    85% black, grown 0.03 em round each glyph before a 0.05 em blur, so it darkens the sky right at the letter's
    edge and stays soft, not an outline. The first strong shadow (62% black, 0.022 em, no spread) was too faint for
    GREAT's R to read against the sky. On the temporal-video sheets DATA (0.80 mean luma) and GREAT (0.68) sit
    under the 0.8 bar and keep plain S1; the before/after is forced with `STUDIO_TYPE_CONTRAST=s1strong`
    (`~/sandbox/studio-next/share/masked-type-strong-shadow.jpg`).
  - Any other big word gets S1.
  - A block's `contrast=` overrides all three.
- **Overrides.**
  - `contrast=s1|s2|s3|s4|off` on the cue picks a style or turns it off.
  - The shadows' and the glow's colours, and the type's fill, are the theme's (below).
  - A block that sets its own `shadow=` or `stroke=` is left alone.
  - `STUDIO_TYPE_CONTRAST` overrides the default style. `STUDIO_TYPE_CONTRAST_SHARE=-1` marks every line, for a
    sheet.
- **The glow's colour (`glow=`).** S1 stays the default; S3 is a choice per video, made on its type cues. Navy
  suits a street shot's sky, but other footage may want another tint, so `glow=` sets it: `navy`, a colour, or
  `auto`, or `off`. The text stays white.
  - **For the whole video.** The look's `type: glow:` (`navy`, `auto` or a colour; [themes.md §
    Look](themes.md#look)), in a theme's `look.yaml` or under `look:` in `studio.yaml`, gives every type block the
    glow. A block with its own `glow=`, `contrast=`, `shadow=` or `stroke=` keeps it, `glow=off` on a block keeps
    it to the automatic contrast, and front type (`style=front`) and `look=condensed` blocks are left alone.
  - `glow=auto` reads the picture's colour on the matte's grid at the sampled frames (`props.colorGrid`, only for
    a block that asks for it). The hue is the background's dominant one: the cells under each line's ink and half a
    cap height round it, the person's cells left out, every sampled frame pooled, into a hue histogram weighted by
    chroma times lightness. Its peak (smoothed over ±30°) wins, so a street's blue sky and red brick give one of the
    two rather than a grey between them.
  - The glow takes that hue at S3 navy's lightness (OKLab L 0.24), its chroma held to 0.035–0.08 (navy's is
    0.064), then darkened until white type has at least 12:1 contrast against it. A grey background, too little
    agreed chroma, gets navy (`GLOW` in `type.ts`).
  - One colour per block, picked once from all its sampled frames, so it cannot flicker. `STUDIO_TYPE_DEBUG`
    prints it per line (`glow #RRGGBB`). `STUDIO_TYPE_GLOW=auto|navy|#hex` sets it on every block, for a sheet.
- **Why S1.** It is the lightest style that matches Oren John's readability. A blind Claude judge, shown
  shuffled, unlabelled 720p frames, rated readability 1–5 and over-the-top 1–5. Four Oren behind-head frames
  scored a mean readability of 3.5, over-the-top 1. On the two sky frames:

  | Style | Readability | Over the top                               |
  | ----- | ----------- | ------------------------------------------ |
  | none  | 1.5         | 1                                          |
  | S1    | 3.5         | 2                                          |
  | S2    | 5           | 3                                          |
  | S3    | 4           | 3.5 (called a "cheap smudged drop shadow") |
  | S4    | 3           | 1                                          |

  Vision OCR at accurate level can't decode a partly hidden word, Oren's included (CHILD read as "CHUD", FLEX as
  "FAIX", both 0.3). On the sky frames it reads more only with S2. Data and sheet:
  `~/sandbox/studio-next/oren-work/contrast/`, `~/sandbox/studio-next/share/masked-type-contrast.jpg`.

### The look and the theme

The type's fill (`#FAF8F2`), S1's shadow (50% black), the strong shadow (85% black), S3's glow colour (navy) and
the video-wide glow (off) come from the project's theme, the `type:` part of the look ([themes.md §
Look](themes.md#look)). The built-in default theme's `look.yaml` holds those defaults, a test keeps them equal to
`TYPE_THEME` in `type.ts`, and compile stamps only what a project changes. A cue's `color=`, `contrast=` and
`glow=` win.

### The block layout (`look=lines`)

R13 was measured on Oren John's framing. In the temporal-video selfie the face is 40–50% of the frame's height
and its top is 15–30% down from the top edge. A behind line can't sit 0.1–0.5 face heights above the face there.
To find out what the look becomes in a framing like that, an image generator (Gemini 3 Pro Image and 3.1 Flash
Image, through `nano-edit`) was given five of our frames with no type and two Oren John frames as a style
reference, and asked to add the spoken lines with some behind the head. The best target for each moment was
measured the same way R13 measured Oren: Vision's `.balanced` person matte and face box on the target, with the
text found by comparing against the clean frame. The work is in `~/sandbox/studio-next/oren-work/` (`gen/`,
`measure/targets*.json`).

What the generator did, over 7 behind lines in 6 targets. fh is Vision's face height. Our detector's box is about
1.2× taller, and `TIGHT` is in our detector's units.

| Measure                                    | Tight targets                                                                                                                                                 | R13 (Oren John)                         |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| Behind line cap height                     | 0.48–1.32 fh, **22–55% of H** (one word: 42–55%)                                                                                                              | 0.4–1.1 fh, 6–20% of H                  |
| Width                                      | 59–93% of W, the head in the middle third                                                                                                                     | 79% column                              |
| Share of the line box under the person     | **22–38%**, median 29%                                                                                                                                        | 5–15%, max 27%                          |
| Depth (covered height in the worst column) | **0.9–1.0**: the head cuts through the whole line                                                                                                             | at most 0.45 (hero 0.8)                 |
| Centre vs the face top                     | 0.24 fh above to 0.46 below (the cap, the brow, the eyes)                                                                                                     | 0.5–0.75 fh above                       |
| What the head hides                        | a word gap (DATA ‖ MIGRATION, RAN IT ‖ AGAIN) or one or two interior letters (K_Y, MA_E IT, W**KED, MI**ATION). The line's first and last letters always show | the bottom of one or two middle letters |
| Behind lines per block                     | 1, sometimes 2 stacked (the second at eye level)                                                                                                              | 1, under one clear line                 |
| Front lines                                | cap 0.54–0.78 fh (22–29% of H), from the chin to the bottom edge                                                                                              | 0.25–0.9 fh, under the chin             |

Adam's read of those targets: only two looked right. They were IT WORKED (cap 0.7 fh, 22% hidden) and MAKE IT
with the K hidden (1.05 fh, 34%). The rest had lines on the wrong layer, too much hidden, or type too big. Oren's
own behind lines are 0.4–1.1 fh, 3–26% hidden (median 9%), depth 0.2–0.8. The line sits above the head and the
hair clips only the bottom of the letters. A gap lands over the head only because short lines are stretched to
the column, never from added spacing. So the generator's choices were too heavy, and the rules are Oren's scaled
to the frame:

- **When:** the face box is taller than 30% of H, or the room above its top is under 0.6 fh. Oren John's frames
  have 15–20% faces (about 25% in our box) and 0.9–1.6 fh of room, so they keep R13.
- **Size:** fitted to the column (90% of W), like every line, so short lines go big and wide, with no extra
  tracking. A behind line is at most `behindCapFh` (1.06) of our face box. On this footage our detector's box is
  smaller than Vision's, and 1.06 measures 0.72–1.07 Vision face heights. A line too wide for the column at that
  size is smaller (IT WORKED: 0.48 fh). Scales 90% and 80% are tried too.
- **Where:** as high as the frame allows: the top line's top at the 2% margin, so the head clips the lower part
  of its letters. Nothing else is searched vertically.
- **How much:** at most 30% hidden (aim 5–30%). The covered height of a column costs past 0.6 of the cap and
  more past 0.9. At most one interior letter per word gone. The line's first and last letters are never more
  than half hidden. Sideways at most 12% of W (the template's nudge): sliding a line off the head to dodge it
  reads as a mistake.
- **Front lines** start at the chin (collar drop 0) and may reach 98.5% of H. Something always stays in front.
- **When nothing passes,** the block goes in front, as R13 does. On the temporal intro the head reaches the top
  edge in four of five moments, so at the top every behind line is cut through its full height (depth 1.0 at the
  worst sampled frame) and 31–53% hidden. With the defaults, only DATA (22%, depth 0.6) goes behind there.

### `gap=head`: spacing round the head

`gap=head` (or `STUDIO_TYPE_TIGHT="gapHead=1"`) is the other way to hit Oren's band in a tight frame: smaller type
with space, instead of size.

- A behind line of two words or more is smaller (`gapCapFh` 0.62 of our box, down to half that when the line
  and its gap don't fit the frame). It may sit anywhere from the top margin down to eye level (centre 0.45 fh
  below the face top).
- It opens its word gap round the head. The head's columns over the line's rows, over the six sampled frames,
  set the gap: the union, so the gap is static for the block. The head's edges reach 0 to 1 cap height into each
  piece, and that depth is searched.
- It is judged in Oren's band: 5–15% hidden, at most 27%, depth at most 0.6, line ends seen. The worst frame
  counts.
- A one-word line, or a line that has no room for a gap, falls back to the rest of `TIGHT`.
- `STUDIO_TYPE_DEBUG=1` prints the gap's width and the head's sway (the union over one frame's width).

On the temporal intro the gap lines read cleanly but are only 1–4% hidden at the worst frame, under Oren's 5%.
The head sways 17–35% of its width over a block, so a gap wide enough for the worst frame leaves the head
touching one side at a time. They are also small: 0.24–0.38 fh. IT WORKED, RAN IT and MAKE IT are long lines,
and with a head-wide gap they only fit the frame at half size. A gap that followed the head frame by frame would
need per-frame glyph positions in the draw list.

### Comparing variants

`STUDIO_TYPE_TIGHT="key=value,…"` replaces any number key of `TIGHT` for a feedback round, and `minUp=1` puts a
line behind even past the limits. The variant sheet (`~/sandbox/studio-next/share/masked-type-variants.jpg`)
was made with A `behindCapFh=0.875`, B `1.06`, C `1.25` with `depthSoft=0.9,depthMax=1`, and D B plus
`gapHead=1`, all with `minUp=1`. Each cell shows the behind line's hidden share and depth at the worst sampled
frame, and its cap in Vision face heights. Counting lines inside the hard rules (at most 30% hidden, depth at most
0.9, line ends seen): D passes 3 of 5 (DATA, RAN IT, MAKE IT), and A, B and C pass 1 each (DATA).
