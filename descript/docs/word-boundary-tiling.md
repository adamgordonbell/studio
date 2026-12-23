# Word-Boundary Tiling — tooling, golden set, and the edge-freedom roadmap

The Python sandbox (`descript/python/`) that built and validated the tiling
(the foundation the natural-edits work — labels, lints and build reading one labeling — stands on). This doc captures
the **golden test set, the labeling workflow, and the eval** so the work isn't
lost — and records the **edge-freedom plan** (now shipped; only its eval scoring
is still open — see the section below).

## What the tiling is

`python/tile.py` lays a complete `word | silence | noise` cover over a track from
the Descript transcript + audio: corrected word anchors plus silence/noise ranges,
every boundary a shared transition (overlap-impossible by construction). Energy +
silero VAD only — no re-transcription, no forced alignment. Shipped as
`just descript tile <wav> <transcript.json>` (chunked for multi-hour audio,
hash-cached). It scores **0 gross / 0 severe** vs the golden below. Algorithm
detail lives in the `tile_full` docstring; this doc is about the *test rig* around it.

**Naming, as wired into FST.** Each per-track file is a **labeling** — its
spans are **labels**, each with a `kind`: `word`, `silence` or `noise`, and nothing else (a file with
another kind is refused). The review marks FST draws on a lane (`mark:<status>`) are not labels: they
come apart from them in the `/labels` reply, as `marks`. The output key is `labels`; the cached
per-track files live at `descript/.labels/<projectId>/<slug>.<rec>-<words>.labels.json` (from
`descript label`, see [labels-pipeline.md](labels-pipeline.md)). FST serves them at **`/labels?track=N`** (one track) and
**`/labels?combined=1`** (the rolled-up combined labeling, below), with **`/vocab`**
returning the distinct kinds, marks among them, the viewer builds its layer toggles from.

**The combined labeling (cross-track rollup).** `/labels?combined=1` lifts every
track's labeling into the shared frame (`Tiling.lift`, on the coordinate clock) and folds them into one
with `Tiling.combine` (`lib/tiling.ts`): per instant, the highest-priority kind —
`word` (anyone speaking, the **union**) > `noise` > `unlabelled` (a track plays there and has no
labels) > `silence` (only where **every** track is quiet, the **intersection**). This is the cross-track silence intersection the
edge-freedom roadmap below called for, now realized for the viewer's fold lane.

## The golden test set

Hand-labeled truth, the eval target. The eval set is a directory of your own clips; none ships
with the repo (the one clip under `test/fixtures/snap/` belongs to `test/tile-word-order.test.ts`).
Layout and commands: [python/README.md](../python/README.md).

```
<dir>/
  <clip>.wav                 # the audio clip
  <clip>.json                # Descript's marks: {words:[{w,t,e}], windowStart}
  golden/<clip>.json         # YOUR labels: {words:[{w,start,end,status}], silences:[[s,e]]}
```

The set the tiler was tuned on was 14 clips from one two-speaker interview, a mix of clean
phrases and hard cases (disfluencies, run-together words, a near-silent `if`).
`status:"skip"` + null edges exclude a word from scoring (the undecidable ones). The golden is
itself a word+silence tiling — boundaries coincide — which is why it scores the tiler
directly. `ANCHORS` in `eval_bounds.py` names a few diagnostic clips: one free filler, one
word subsumed by its neighbour, one clean phrase.

## Labeling workflow (how the golden was made)

```bash
export SNAP_EVAL_DIR=<dir>
# serve the labeler (drag word start/end onto the waveform, mark silences, skip the undecidable)
uv run --project python python python/label_ui.py            # http://localhost:8799/
#    /        -> labeler.html (label a clip, Save -> golden/<clip>.json)
#    /review  -> review.html  (per-clip viewer: word/silence/noise tiles + cut points; 'g' toggles golden)
#    /points  -> review-points.json (worst-first ranking, written by eval_bounds --points)
```

To add clips, `python/find_tile_misses.py --disagree` ranks the stretches of a tiled project
worth cutting into new ones. The environment is `python/pyproject.toml`'s, made by uv on first use.

## Eval

```bash
uv run --project python python python/eval_bounds.py                     # score all tools, all clips
uv run --project python python python/eval_bounds.py --anchors           # just the 3 diagnostic clips
uv run --project python python python/eval_bounds.py --points python/.cache/review-points.json   # feed the review UI
```

**Metric** (run-aware, in `eval_bounds.py`): each golden unit is matched to the
*envelope* of the tool's words inside it, so a merged run scores on its outer edges.
Boundaries split into **edge** (silence-bounded — what matters) vs **internal**
(abutting — fuzzy, down-weighted). Per side: **bias** (mean signed offset —
calibratable, ignore), **cal_MAD / cal_p90** (de-biased scatter), **gross>100ms** /
**severe>200ms** (de-biased "randomly off"), **miss** (word produced nothing). The
bar we cleared: `tile` = 0 gross / 0 severe, p90 44ms, starts unbiased; every other
tool (raw marks, production snap, MMS/wav2vec2 aligners, Whisper/WhisperX) sat at
7–10 gross. The aligner/Whisper columns exist only for this comparison and are not
in `tile.py`.

## Edge-freedom — shipped, except its eval scoring

**Status: emitted and consumed.** `tile.py` v5 attaches per-word edge freedom — the
neighbour-tile kind (`startKind`/`endKind` ∈ `{silence, noise, word, clip}`; a
`silence`/`noise`/`clip` neighbour ⇒ free, a `word` neighbour ⇒ embedded) plus the
**floor-margin** at each boundary (`startDb`/`endDb`: quietest fine-RMS within ±20ms,
dB above the noise floor; ~0 ⇒ dips to the floor ⇒ free). `tau-filler`/`detectFillers`
and FST read these fields straight from the labeling file. On one long interview the two agree
sharply: free edges median **0.0 dB**, embedded median **30.3 dB**.

**Design as built (not a fixed enum).** Rather than a frozen 3-way label, freedom is
the continuous floor-margin (`startDb`/`endDb`) plus the categorical neighbour kind,
so each consumer thresholds its own bar (cut placement and stop-word removal want
different ones). The two do not always agree: on 7–20% of edges the neighbour says free and the level
does not, or the reverse. `freeEdge` (`lib/edge-freedom.ts`) takes which one is meant; FST's drawing goes
by neighbour, `detectFillers` by level. Cross-track: a word is free *in the mix* only where the **other
speaker is also silent** — the interval **intersection** of the two tracks' silences,
built as `Tiling.combine` / `/labels?combined=1` (see "What the labeling is" above)
and applied in `detectFillers`' cross-track check. No new RMS walk; interval math on
labels.

**Still open — score it (the one residual).** `eval_bounds.py` scores word-boundary
accuracy (the run-outer silence-bounded EDGE metric) but has **no freedom column**, and
`golden/<clip>.json` doesn't carry freedom truth — so edge freedom is validated only
informally (the medians above), not guarded against a producer regression. To
close it: (1) add a per-word freedom mark to the golden clips in the labeler; (2) add a
freedom column to `eval_bounds.py` against those labels. (Emit + consume — the old
steps 2/4 — are done; the `computeWordBounds` port they referenced has been removed,
build reads the file directly.)

## Known issue — mislabeled word anchors (and the confidence workaround)

The tiler still mislabels a fraction of word anchors, in two shapes (found by
a by-ear review of one episode's seam-safe fillers, 2026-07-14 — 19 bad of 153 reviewed, ~12%):

1. **Mis-anchored sliver** — the "word" tile is a 35–80ms scrap of silence/breath
   near the real word. Impossible durations; the cut would remove silence and
   leave the actual word (or clip its onset).
2. **Merged words** — the tile spans the filler PLUS a neighbouring word, so a
   clean-looking "free" cut would take real speech with it.

Rather than fix the producer (open), consumers carry a **boundary-confidence
check** (`wordConfidence` in `lib/filler-detect.ts`, calibrated on that review:
19/19 bad flagged, 218/294 good kept):

- `conf=low` when the run is shorter than 0.10s/word, or when it doesn't match
  its own words one-to-one in the track's STT alignment (Descript's independent
  opinion): zero STT words under it = mis-anchor, extra = merge, text mismatch,
  or <50% overlap.
- **Batch cuts (`remove-fillers`, FST Remove-all) never touch conf=low** — those
  rows stay in the lint with a `⚠ low-conf: <why>` suffix and a `conf:` filter
  chip in FST for eyeball review.

Anything else that CUTS on tile word anchors should route through the same check
before trusting a boundary. The real fix remains upstream in tile.py (better
anchor snapping / STT-seeded tiling); until then this is the containment.

**Training data for that fix already exists and keeps growing:** the FST ignore
files (`.fst-ignores/<projectId>.json`) are human-confirmed labeler failures —
each one is "the tiles said this was a clean free-standing word and a person
said no." The conf=low sets are machine-suspected failures on the same axis.
Both concentrate on "like" (short, coarticulates into neighbours — the hardest
word in the lexicon), so they're exactly the eval/regression corpus a labeler
improvement should be scored against, alongside the golden clips above.
