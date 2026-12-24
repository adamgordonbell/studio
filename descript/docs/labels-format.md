# The labels file — `<projectId>/<slug>.<rec>-<words>.labels.json`

One file per recording and its words, whatever its tracks play of it, produced ahead of time by the Python label passes
(`cli/ensure-labels.ts` orchestrates them), read at app time by the TS consumers
(`detectFillers`, the lint rules, FST). In TypeScript what a file says is a `Tiling` (`lib/tiling.ts`).
Shared constants (lexicon, dB tiers, conf thresholds) live in
`descript/labels-contract.json` — both sides load that file.

## Where they are

`~/.cache/studio/descript/labels/<projectId>/` (`LABELS_ROOT`; `STUDIO_LABELS_DIR` names another place), one store
for every checkout of the repo. Decoded audio (`.audio-cache/`) and the tiler's kept work (`.tile/`) are beside them.
A checkout's own `descript/.labels/`, where they were kept before, is still read; `ensureLabels` copies what the
store lacks from it and never changes it.

## The file name: which file is a track's

A labeling measures one recording (its tiles are in that recording's own time) by the words of its
transcription (`{w,t,e}`, which the tiler snaps): all of them, played by a track or not. The name is keyed
by exactly those two:

```
<slug>.<rec>-<words>.labels.json        the labeling
<slug>.<rec>-<words>.transcript.json    the words it was tiled from (the tiler's input)
```

- `rec` — the first 8 characters of the track's recording asset guid (`mediaRef.assetGuid`,
  else the ref id). The guid, not an audio hash: every reader finds the file from the document
  alone, and the document carries the guid but no hash. Sequence twins cite the same recording
  ref, so they share it.
- `words` — sha1 of the word list, 12 hex. A word corrected, retimed, put in or taken out of the
  recording is another key. A mute, a trim, a move or a spread on a track is not.
- `slug` — the speaker name, for people reading the folder; not part of the identity.

So twins share one file however each is cut. What a track's edits do is laid over the labels when they are
read ([The two forms](#the-two-forms)).

Until 2026-12-24 the word list was the words the track played, so a mute made its labels old. A file made that
way is right for a track while every word it plays is one the file was made from, and all the file's words are
still the recording's: the words it lacks are where the track is silent. It counts as current then, so
those projects need no re-tile. One is needed when a track plays a word its file lacks: a
word muted when the file was made and played again, or a twin that cuts less.

`trackLabelFile` in `lib/labels.ts` is the one resolver every reader and `ensureLabels` go
through. For a track it returns, best first: the file for its key, or one that lacks only words the track does
not play (**current**); the old `<slug>.labels.json`, only when every track of that name in the whole document
plays this recording (and the old `index.json`, where it names the audio, agrees) — current by the same
test of its sidecar's words; else the newest file for the same recording (**stale**: same audio, other words). A file for
another recording is never read. Name-only callers (the lint layer, FST's label routes) go
through `readTrackLabelsByName`, which reads nothing when the name is ambiguous (an unscoped
project over twins).

`ensureLabels` renames old name-keyed files to their keyed names first (`adoptLegacyLabels`: the
words part is the hash of the words their sidecar holds), so a project labelled before the change
needs no re-tile. After a run it prunes (`pruneLabels`, judged on the whole document): it keeps
each file that is current for a track; for a recording that still has a track without one, the newest file; and
of a recording's other files the 8 newest under 30 days old, since an undo, or another checkout, can be at
those words. The rest are deleted, labels and sidecar. `.gz` files (committed fixtures) and the checkout's
old folder are never pruned.

## Top level

```json
{
  "tiler": "tile-v15",
  "contract": "contract-v1",
  "wordsHash": "87680820856e",
  "windowStart": 0.0,
  "labels":   [ ...tiles, the source of truth... ],
  "words":    [ ...derived: the word tiles only... ],
  "silences": [ [s,e], ... ],
  "noise":    [ [s,e], ... ],
  "imprintVersion": "imp-v4",
  "imprintCal": { "like": { "thr": 0.0882, "thrStrict": 0.0712, "seedMedian": 0.0513,
                            "seeds": 94, "exemplars": 40, "negatives": 259,
                            "scored": 465, "pass": 147 }, ... }
}
```

`tiler`, `contract` and `wordsHash` say what made the file: `tile.py`'s `ALGO_VERSION`,
the `version` of `labels-contract.json`, and the hash of the word list, as in the file's name.

`labels` is a complete `word | silence | noise` cover of the track (every boundary
shared, overlap impossible); `words`/`silences`/`noise` are convenience views of it.
All times are track-source seconds. Two producers, two freshness keys:

| Producer | Writes | Freshness key |
|---|---|---|
| `python/tile.py` | the tiles + edge fields + `sttOk` | `ALGO_VERSION` (cache hash, currently `tile-v15`) |
| `python/imprint_fill.py` | `imprint*`, `startR/endR` refinements, `imprintCal` | `imprintVersion` (currently `imp-v4`, pinned again in `cli/ensure-labels.ts`) |

## The two forms

A reader is given `tilings` and takes one of two, which are different types (`lib/tiling.ts`). Both are on the
recording's clock; `Tiling.lift` puts either on the sequence's.

| | What it says | Who takes it |
|---|---|---|
| `recorded` | the recording as measured | a clip that plays the recording itself and no sequence; anything about the file |
| `edited` | the same with the track's clips laid over (`editedTiling`) | all that asks what is heard: the editor's lanes, the lint rules, spreads, filler removal, where a build's cuts land |

In `edited`, what the track does not play is `silence`, and its `muted` says what the recording has there (`word`,
`noise` or `silence`). A word stays one where half of it or more plays, cut to that and with `part: true`; what
is heard of any other word is `noise`. A track that plays its whole recording has the recording's
labels, tile for tile (`test/label-edits.test.ts`).

## Reading one

`readTrackLabels` (`lib/labels.ts`) is the one loader. It returns the `tilings`, how much of the recording it
covers, and its `state`:

| `state` | Means |
|---|---|
| `fresh` | right for the recording's words as they are now, by a tiler the file names |
| `stale` | made from this recording with other words |
| `unknown-origin` | the file does not say what made it (every file from before 2026-12-23) |

A file that is not a labeling (bad JSON, another `kind`, a tile with no times, a hole or an overlap) has no
`tilings`, and `refused` says why, with the file's name. Two things older tilers wrote are put right on reading:
a word of no length is left out, and tiles up to 2 ms apart are made to meet.

Code that works something out from a track's labels gets them from `currentLabels`, which gives them only
when they are today's, and otherwise the reason:

| `is` | Means | What a command does |
|---|---|---|
| `current` | whole, and made from the words as they are (or no record says otherwise) | uses them |
| `older` | made from this recording's older words; they are under `older`, so using it is a choice | a spread makes them again first, and stops if it cannot; a build or swap makes them again, and its dry run says it went by older ones; removing fillers makes them again, and stops if it cannot; so does resolving slivers, which then leaves that track out and says so |
| `missing` | no file for this recording | a spread goes by the transcript's word times, and says so; the others say so |
| `unusable` | not a labeling, or cut short | never used to decide; the reason is printed |

`labelNotes` is the same for a whole project, a line per track: `lint`, `check` and the dry runs print it. `check`
gives it as a note, since nothing it compares reads labels. The lint rules and the editor's pictures go by
`labelsToDecide`, which gives older labels too; the lint command, FST's log and the editor's banner say when
they are older, and the editor's how long a new labeling takes.

The commands that write a recording's words (`replace-sequence-transcript`, `carry-transcript`, `insert-words`,
`repair-timings`, `restore-alignment`) make the labels again themselves after the save when that is quick
(`labelsAfterWords` in `cli/ensure-labels.ts`): the audio is on this machine and decoded, and at most one
ten-minute chunk needs its sound measured. The tiles are then today's, and the filler pass's scores are carried to
the words that did not move; the next `label` makes that pass again. Otherwise they say what to run and how long it takes.

## A word label — the tile vs the diagnostics

```json
{
  "kind": "word", "w": "right",
  "start": 1624.151, "end": 1624.496,

  "startKind": "word", "endKind": "silence",
  "startDb": 21.5, "endDb": 0.0,

  "sttOk": true,
  "imprint": 0.0624, "imprintOk": true,
  "startR": 1624.175, "startDbR": 20.3
}
```

**The tile** (first two blocks) is what everything cuts on:

- `start`/`end` — the corrected word anchors.
- `startKind`/`endKind` — the neighbour tile's kind on each side
  (`silence`/`noise`/`clip` ⇒ that face is structurally free; `word` ⇒ embedded).
- `startDb`/`endDb` — edge freedom as a number: the quietest fine-RMS within
  ±20ms of the boundary, in dB above the track's noise floor (~0 = dips to real
  silence; formulas in `python/finelib.py`). One value per boundary, so a word's
  `endDb` equals the next word's `startDb`.

**The diagnostics** (rest) are independent second opinions ABOUT the tile —
verdicts on whether its anchors can be trusted, never corrections applied to it:

- `sttOk` / `sttWhy` — does the input Descript mark structure corroborate this
  tile 1-to-1 (long enough to be spoken, exactly one overlapping mark, same
  text, mark mostly inside the tile)? Computed at label time by `tile.py
  _stt_ok`; the single-word case of `wordConfidence` in `lib/filler-detect.ts`.
  `sttWhy` present only when false. Absent entirely on pre-v9 labels.
- `imprint` / `imprintOk` — filler-lexicon words only: DTW log-mel match
  distance against the episode's own free+trusted exemplars of the same word
  (lower = more like a real freestanding instance), and whether it clears the
  word's calibrated threshold (`imprintCal[word].thr`). The acoustic opinion
  behind `conf=rescued`.
- `startR`/`startDbR`, `endR`/`endDbR` — wide-dip seam refinement: the true
  silence dip near a boundary when a wider search (±120ms, bounded by neighbour
  words, same finelib math) beats the raw ±20ms edge. Present only when it wins
  by ≥1dB. Consumers act on these ONLY two-signal style (`imprintOk` must also
  hold), and the result presents as `conf=rescued`.

## Why the diagnostics stay sidecar (never folded into the tile)

Every diagnostic exists because tile anchors are sometimes off by 30–120ms. It
is tempting to "fix" the tile in place — overwrite `start` with `startR`, drop
the evidence — but each of these fields is a *measurement of tiler error*, and
folding them in would hide exactly the signal the long-term fix needs
(make the tiler more accurate, not the compensations smarter). Sidecar means:

1. Every rescue/upgrade surfaces in FST with its reasoning (`⚑ rescued: …`), so
   a bad one stays catchable by ear.
2. The counts are the tiler-accuracy KPI: rescues + seam-refinements per episode
   should trend toward zero as tiling improves. Folded in, the tiler looks
   perfect and the trend is unmeasurable.
3. Consumers stay honest about provenance: a snapped cut face is presented as
   `rescued` (review-tier), never as native tiler confidence.

## Consumers

- `lib/filler-detect.ts` — reads edge fields for category (free/near/embedded),
  `sttOk` for conf, `imprintOk` + `startR/endR` for the rescue and the
  two-signal upgrade.
- `lib/lint/rules/tau-filler.ts` → FST rows (conf chip, `⚑ resc`/`⚠ low-conf`).
- `lib/remove-fillers-edits.ts` — batch cut; `conf=low` never cuts.
- `python/imprint_fill.py` — reads `startDb`/`endDb` + `sttOk` to pick its own
  seed exemplars (self-bootstrap).

Optional extras not covered here: `logicalSegments` (LLM thought-groups,
[logical-segments.md](logical-segments.md)). How the tiler works, how good it is and what is not
known: [word-boundary-tiling.md](word-boundary-tiling.md).
