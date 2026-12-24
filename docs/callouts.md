# Screenshot cards and marks

Two verbs for showing something on screen and pointing at it while the speaker talks:

- `screenshot` pops an image in over the frame as a card: rounded corners, a soft shadow, a slow push-in. It sits beside the person, using the face track.
- `mark` draws a hand-drawn stroke at a spoken word: an arrow, circle, underline, box or highlighter. It goes on a card or on the frame. Its target can be text that Apple Vision finds in the image.

```
it opened this **pull request**. I reviewed it, it looked good, and so I **merged it**.
> [1]: screenshot shots/pr.png id=pr crop=0.06,0.12,0.75,0.42 dur=4.6
> [2]: mark circle on=pr text="Merged"

it's now **failing in staging**.
> [1]: screenshot shots/staging-error.png id=err in=slide
> [1]: mark underline on=err text="Value '$LATEST' at 'name' failed to satisfy" pad=0.9
```

Only the native engine draws them (the default engine). Remotion leaves them out, as it does editorial type. The native preview (`preview --engine=native`) shows them and updates them on each recompile.

## `screenshot <image>`

An image file (png, jpg or webp). Paths resolve like `img` and `shot`; a bare `stills/x` finds `media/stills/x.png`. It is timed like any overlay (`pad=`, `dur=`; it holds 4 s by default, 12 s at most).

| Argument | Default | What it does |
|---|---|---|
| `id=` | the file's name | The name a `mark on=` uses. |
| `place=` | `auto` | `left`, `right`, `center` or `auto`. With `auto`, the card goes beside the face, on the side with more room. It uses the median face box over the card's time, mapped through whatever is drawing the camera at that moment (full frame, a PiP or a split). With no face it goes in the centre. On a portrait frame (`FRAME 9:16`) there is no room beside the face, so `auto`, `left` and `right` put the card across the frame under the chin, 90% of the width unless `size=` asks. |
| `in=` / `out=` | `pop` | `pop`: a quick spring from 86% with a small turn. `slide`: in from the card's own side (from below when centred), with motion blur. `fade`: a plain fade. `cut`: no motion. |
| `size=` | 0.56 beside, 0.62 centred | The card's width as a fraction of the frame, or `auto`. A side card shrinks to keep clear of the face, but never below 0.42. Every card stays inside the frame and within 80% of its height. `auto` reads the image's text with OCR and picks the width that makes its median line 2.4% of the frame height (0.36 to 0.66 wide), still keeping to the room beside the face. A number here is taken as asked, even where it reaches over the face: `studio lint` names a card that covers the face (`face-covered`). |
| `zoom=` | `off` | `on` makes the card zoom to its marks (below). |
| `crop=x,y,w,h` | the whole image | The part of the image to show, as fractions of it. |
| `push=` | 1.05 | How far the slow push-in gets by the end (1 = none). |
| `focus=x,y` | the centre | The point the push-in moves toward, as fractions of the crop. |
| `tilt=` | 0 | A turn in degrees (±20). One or two degrees reads as placed by hand. |
| `dim=` | off | Darkens the frame behind the card: `on` (0.45) or a value from 0 to 1. It fades with the card. |
| `radius=` | 14 | Corner radius in px at 1080p. |
| `shadow=` | `on` | `off` drops both the shadow and the hairline edge. |

**Zoom to the marks.** With `zoom=on`, a card with marks on it zooms to them. By default it does not: a zoom that cuts lines reads worse than smaller text. The card's frame stays where it is, and the image inside moves in to the region the marks cover, with room for the marks themselves. It aims for text 3.2% of the frame height (up to 2.4×), then snaps to whole lines using the OCR line boxes. Every line the window takes in is kept whole across, and the window widens (zooming out, down to text 2.4% tall) until they fit. Its top and bottom edges move off any line they would cut. When a line is still too long, the window keeps its left edge and fades out the edge that cuts the line over 5% of the card, so the cut reads as a zoom and not as a crop. The move takes 0.6 s and lands just as the first mark starts to draw. With less time than that after the card arrives, the card opens already zoomed. Less than 1.15× is skipped.

The card is drawn on its own layer, over the camera and under captions. Two cards may overlap in time; the later one draws on top.

## `mark <kind>`

`arrow`, `circle`, `underline`, `box` or `highlight`. Each one draws on over a fraction of a second, from its word. The shapes are hand-drawn but deterministic: a circle goes a little past round and spirals out slightly; an underline rises a touch and sits just under the baseline (0.15 text heights below it, never at the card's edge); a box fits its target with 0.3 text heights of air (6 to 16 px, however tall the target), stays on the card, and overshoots at its corners; an arrow has a gently curved shaft, then two barbs. Every render of the same cue draws the same stroke.

| Argument | What it does |
|---|---|
| `on=` | A screenshot's `id`, or `frame` (the default). A card mark moves, scales and turns with its card and goes when the card goes. Without `dur=` it stays until then. The card must be up when the mark's word is spoken. |
| `text="…"` | The words to mark, found by OCR in the card's image (or, for a frame mark, in the frame under it). The match ignores case and runs across the line's words, so `text="kubectl apply"` finds it inside a longer command. A match inside a word is cut to its share of the characters. |
| `nth=` | Which match to use, counted in reading order (default 1). |
| `rect=x,y,w,h` | The target as fractions of the card's crop (or of the frame). `at=` is the same thing. |
| `to=x,y` / `from=x,y` | An arrow's tip and tail, as fractions. With a target but no `from=`, the tail picks the side that keeps the shaft off nearby words and inside the card. |
| `color=` | Defaults to `#FF3B30`, a red that shows on both dark and light screenshots and carries a faint shadow. A highlighter is yellow: multiplied at 0.9 over light content (a page), and a 0.32 wash over dark content (a terminal). The pixels under the target decide which. |
| `width=` | The pen width in px at 1080p (arrow 9, circle 8, underline 8, box 7). |
| `draw=` | Seconds to draw on (about 0.3 to 0.55 by kind). |

A mark that ends before its card fades out over 0.2 s.

A circle keeps at least 0.35 text heights clear of its target. When the text sits on a shape of its own, a pill, badge or button whose fill differs from the page, that shape is the target, so the ring goes round the pill and never through it. Among the ellipses that do, it takes the one whose ring crosses the fewest neighbouring words and stays on the card. In a tight line it may still cross a neighbouring glyph. An arrow stays wholly on the card: its tail tries every direction (so it flips to the side with room), keeps off other words, and is shortened if nothing fits.

## OCR

`text=` uses Apple Vision's `VNRecognizeTextRequest` at the accurate level, with language correction off so code survives. A small Swift tool (`src/tools/helpers/ocr-text.swift`) is compiled once into `~/.cache/studio/bin/`. Results are cached by the image's contents in the project's `out/analysis/`, so OCR runs once per image.

- **On a card**, OCR reads the screenshot file, and the match is turned into fractions of the crop. Text outside the crop can't be marked, and `nth=` doesn't count it.
- **On the frame**, OCR reads the topmost picture at the mark's first frame: a still as it is, a video at that frame (extracted with ffmpeg). The box is then mapped through that picture's crop and position.

When the text isn't found, compile fails with what OCR did read, so the cue can be fixed. Off macOS, or without Xcode's command-line tools, a `text=` mark is left out with a warning; `rect=` marks still draw.

## How it fits together

- `src/callouts/args.ts`: the two verbs' arguments.
- `src/callouts/resolve.ts`: a compile step after planning. It ties each mark to its card (copying the card's timing and props into the mark), runs OCR, and decides the highlighter's light or dark mode.
- `src/compositor/callout-card.ts` and `callout-mark.ts`: layout, motion and ops. A card is a still picture op (plus a fill for the dim). A mark is a `stroke` op: polylines with a width per point, drawn by `renderer/src/stroke.rs`.
- The planner stamps face samples into a card's props, as it does for editorial type. The layout is decided once per entry, so the preview re-evaluates a card's whole span when anything under it changes.

The existing `card` verb (an alias for `img pos=center anim=slide-down`) is unchanged.
