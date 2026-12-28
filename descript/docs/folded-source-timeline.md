# FST: the folded source timeline

`descript fst <project>` opens a browser editor on one composition. **You hear the composition as it plays; you see what it threw away**, folded back in as grey waveform. Two lanes: the composition with its cuts put back, and under it the recording each clip came from.

Where things are: the browser client is `client/`, the server `cli/fst/`, the pure parts both use `lib/fst/` (map: [CLAUDE.md](../CLAUDE.md#fst-web-client-client)). Flags: `descript help fst`. More on:

- the problems list and the keys: [fst-triage-design.md](fst-triage-design.md)
- playing one stretch again and again: [audition-design.md](audition-design.md)
- edits, History and undo: [edits-and-undo.md](edits-and-undo.md)
- what a tab believes about the document: [editor-sync.md](editor-sync.md)
- the spectrogram: [spectro-lane.md](spectro-lane.md); questions on rows: [questions.md](questions.md)
- running it without Descript, for tests: [fst-offline-plan.md](fst-offline-plan.md)

## A fourth axis

Besides the three clocks ([coordinate-system.md](coordinate-system.md)) the composition lane has its own axis, **x**. It is neither composition time (cut material takes room on it) nor the recording's time. The lane below runs on the clip's ref clock: sequence time in an ordinary project.

## View segments

`deriveViewSegments` (`lib/fst/derive-segments.ts`) turns the composition's clips into an ordered list. There is no clip type of the view's own: a segment points at its clip by `tauId`. A clip with no sound of any length (a text-only clip, an anchor) is left out first.

| Segment | What it is | Plays |
|---|---|---|
| `kept` | a clip of a recording | yes |
| `silence` | a spacer: a space in the composition, drawn striped with its length | yes |
| `struck` | an ignored clip. It takes no composition time; `drawn` is only its room on screen | no |
| `visible-cut` | a gap in the recording between two clips, up to the threshold: drawn as grey waveform | no |
| `collapsed-skip` | a longer gap: a marker | no |
| `source-change` | the next clip is from another recording: a marker | no |
| `jump` | the next clip is from earlier in the recording: a marker | no |

The threshold is a control in the page. The types are in `lib/fst/types.ts`.

## Where a segment is drawn

`lib/fst/layout.ts`, pure and tested without a page:

- `layoutSegments(segs, { pxps, collapse })` gives each segment an `{ x, w }`. What plays, and a visible cut, is as wide as it is long; markers have small widths of their own. With `collapse` on, removed material has no width, which is how Descript plays it.
- `compToX` answers -1 where nothing plays at that time, and `xToComp` null over removed material. `compToXClamped` and `xToCompHeld` always answer, for a gesture that must land somewhere.

The playhead moves in composition time, so it hops over a cut. That is what happened to the audio.

## What a press at a cut takes hold of

With removed material collapsed, two clips' edges are at one x, so the height of the pointer says which is
meant (`client/trim-drag.ts`, `client/space-drag.ts`):

| Clips drawn | Top | Middle | Bottom |
|---|---|---|---|
| at least `THREE_TARGETS_PX` tall | end of the left clip | the space between | start of the right clip |
| lower | end of the left clip | (none) | start of the right clip |

A space has ends of its own, grabbed on its inside; outside the same line it is the clip's edge. One too narrow
to show two edges is taken hold of in the middle.

## Drawing

- Only what is on screen is drawn, on a canvas as wide as the window. A canvas as wide as the episode is over the browser's limit.
- The waveform is min and max per bin from raw samples (`lib/audio/wav-peaks.ts`), which shows clicks at a seam. What decides cuts (snapping, lints, silence) reads RMS instead (`lib/audio/audio-energy.ts`). So the picture and the decision are not one signal.
- A clip is coloured by who is louder in each bin.
- Heights are scaled to the loudest peak on screen, for both speakers alike, so one stays quieter than the other when they are.
