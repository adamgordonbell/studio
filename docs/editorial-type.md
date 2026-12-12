# Editorial type

Big words around the speaker's head, timed to what they say: a block of two to four lines, each fitted to one
column, so short lines come out huge. The upper lines go behind the person, placed so the head hides part of
them but every word still reads; the rest come in front, on the chest, leaving the face clear. It is the look of Oren John's Shorts; the research is in
`~/para/projects/studio-next/research/r6-editorial-type.md`. Only the native engine draws it (`--engine=native`).
Remotion leaves it out and says so.

```
**Software has gotten a lot easier**, but getting infrastructure changes into production can still be quite challenging.
> [1]: type "SOFTWARE / GOT / EASIER"
```

`type` is a verb like `title`. Its lines go in quotes, with `/` between them, top to bottom. Each line enters
as its first word is spoken. Words are matched against the transcript forward from the cue, so a line may use
the speaker's words in its own order or leave some out. A written word the speaker didn't say enters just after
the word before it. A range anchor (several bold words) is the natural length: the block holds until the last
bold word ends, then fades out over 0.15 s. `dur=` and `pad=` work as on any overlay. Captions are hidden while a
block is up.

| Argument                | Does                                                                                                                                                                              |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `place=auto`            | the default: the leading lines go up by the head and behind the person, the rest on the chest in front. Which lines go up, how low, how big and how far aside is searched (below) |
| `place=above`           | every line above the brow, in front                                                                                                                                               |
| `place=behind`          | every line up by the head, behind the person                                                                                                                                      |
| `place=below`           | every line on the chest, in front                                                                                                                                                 |
| `in=wipe`               | left to right behind a soft edge, clearing a slight blur (0.3 s). The default, except for a line behind the head                                                                  |
| `in=stretch`            | the line arrives stretched 1.9× tall and smeared, and settles (0.2 s). The default for a line behind the head                                                                     |
| `in=blur`               | letters arrive left to right, each out of a blur (0.3 s)                                                                                                                          |
| `by=word`               | each word enters on its own spoken word, instead of the whole line on its first                                                                                                   |
| `font=serif`            | the default: Noto Serif Display ExtraCondensed Black, −0.04 em tracking. `font=sans`: Montserrat Black                                                                            |
| `color=`                | CSS colour (default `#FAF8F2`, an off-white)                                                                                                                                      |
| `stroke=`               | an outline round each letter, 0.035 em wide, in this colour; `stroke=on` is near-black. For type that has to read over both a bright sky and a dark shirt                         |
| `shadow=`               | a soft drop shadow (0.05 em blur, 0.025 em down) in this colour; `shadow=on` is black at 55%. The reference uses only a faint one, over a plain wall                              |
| `occlude=more` / `less` | let the person hide more (30–55%) or less (5–25%) of a behind line than the default 15–40%                                                                                        |
| `nudge=`                | per line, a shift after the layout, as fractions of the frame's width and height: `nudge="0.05,0/0,-0.02"` (an empty part leaves a line where it is)                              |
| `behind=`               | the mattes a behind line goes behind ([layers.md](layers.md)). It defaults to `person` except with `place=above` or `below`                                                       |

## How it is placed

The layout is the planner's, done once per block, so nothing follows the head (`src/compositor/type-layout.ts`).

- **The face** comes from the face samples (`<video>.faces.json`) over the block, mapped through the picture that
  shows the recording (full frame, a PiP or a deck hole). The brow is taken low over the block, and so is the chin.
- **The column** is 75% of the frame's width, centred (90% for a block that goes behind). On a landscape frame it
  is at most 2.6 face widths wide (3.6 behind), centred on the face. Cap height is at most 24% of the frame.
- **Up:** the upper lines stack up from just over the brow, with a gap of 1.2% of the frame's height, below a
  15% top margin (6% on landscape).
- **Below:** the chest group starts under the chin (0.32 face heights; 0.12 on landscape). A group that does not
  fit its room shrinks as one.
- **How much the person hides** (`OCCLUSION` in `type-layout.ts`, one place for the numbers): before the draw list
  is written, six frames of the person's matte over the block's lifetime are read onto a 10 px grid
  (`src/compositor/type-matte.ts`; the reads are cached beside the matte). For each candidate placement — which
  lines go up, the upper group lowered by 0–12% of H, scaled to 100/90/80%, shifted aside up to 32% of W — each
  behind line's ink and each of its words is measured against the matte, the worst frame counting. A behind line
  aims for 15–40% hidden; no word may be more than 50% hidden; the key word (the line's longest) keeps its first
  two letters seen. A line hidden under 3% is in clear space and needs no band. Bigger type scores higher, and a
  block with a line in the band and lines in front gets a bonus. Without a matte the face boxes stand in.
  `STUDIO_TYPE_DEBUG=1` prints each block's choice and the hidden share per word.
- **Metrics:** the renderer shapes the lines (`studio-render --shape`, HarfBuzz) before the draw list is
  written, and the layout fits those numbers. The renderer then draws the same glyph ids at the placed
  positions, so the two agree to the pixel.

Each line becomes text ops in the draw list (`TextOp` in `src/compositor/types.ts`): glyph ids, pen xs and a
baseline, with the entrance state at that frame (opacity, blur, stretch and wipe). Behind lines come first,
marked `behind: [person]`, so the person's occluder follows them.
