# The audition range

One stretch of the composition can be **armed**. While it is, that stretch is all that plays: the playhead parks at its start, stops at its end, and Space plays it again. It makes a row cheap to judge: hear it, fix it, hear the join, undo and hear it back, without seeking.

The state is in the playback slice of `client/store.ts` (`audRange`, `stopAtC`, `stoppedAtEnd`, `audLoop`, and `audSource` / `audFinding` for who armed it). The decisions are pure, in `client/aud-policy.ts` and `client/aud-rearm.ts`. The transport widget acts on them; the fold lane draws the band and its grips.

## What arms it

There is one range. Arming replaces it.

1. **A finding**: a click on its row, or `n` / `p`. A long one is the band exactly. A short one, a point or a silence gets 1.5 s on each side and loops, because it is over before the ear lands on it (`findingListen`). The finding itself stays marked inside the wider band (`audCoreC`).
2. **A drag in the strip at the top of the lane.** The band is what was dragged, and its edges can be dragged again. The strip never edits anything.
3. **An edit, an undo or a redo.** After it lands, the range is armed around what changed: the join after a cut, the material after its undo. It is worked out by comparing what played before with what plays now, because composition times shift under every edit.

Arming pauses playback. It does not start it.

## Keys

| Key | With a range armed |
|---|---|
| Space | playing: pause. Stopped at the end: play the range again. Paused inside it: go on |
| `l` | loop on or off |
| Esc | disarm, after a selection, a picked clip or the source lane has been let go |

A seek outside the strip, another composition or another project disarms too. The rest of the keys: [fst-triage-design.md → Keys](fst-triage-design.md#keys).

## Why there is no preview before an edit

Applying an edit and undoing it already is listening to it. Undo gives the document back exactly ([edits-and-undo.md](edits-and-undo.md)), both re-arm the range, and what you hear is the real document, not a guess at it. Most findings are right, so the cheap order is to commit first and undo rarely.

What a preview could add is speed on one contested join: moving an edge while the stretch loops. That is not built. (A row that offers a mute does have an A/B of it: `client/widgets/preview-ab.ts`.)
