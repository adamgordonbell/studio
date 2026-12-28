# Filler words — detection, review, and auto-apply

What a "filler" is in this system, the tiers it's sorted into, what **auto-apply**
means, the guards that make it safe, and the known ways it goes wrong. The thresholds
were set by ear on one long two-speaker interview.

## What counts as a filler

The speaker's **own** throwaway words — hesitations (`um, uh, uhh, uhm, umm, hmm, mm,
mhm, er, erm`) plus two review-worthy discourse markers (`like`, `right`). Defined in
`labels-contract.json` (consumed by `lib/filler-detect.ts` as `DEFAULT_FILLERS`).
This is distinct from `remove-continuers`, which strips the *other* speaker's
backchannels.

The core insight: removing a span makes ONE seam joining the audio before it to the
audio after it. The removal is only clean if **both faces of that seam sit near
silence** — otherwise it clicks or clips a breath.

## Detection pipeline

1. `just descript label <project>` runs `python/tile.py` → `~/.cache/studio/descript/labels/<projectId>/<track>.<rec>-<words>.labels.json`:
   per-track word/silence/noise tiles with `startDb`/`endDb` (dB above the noise floor
   at each word boundary; ~0 = the edge dips to real silence). File format:
   [labels-format.md](labels-format.md).
2. `detectFillers` (`lib/filler-detect.ts`) scans those labels for lexicon runs and
   categorizes each hit by its **worst edge on the speaker's own track**:
   - **free** — both edges under 10dB above floor → the seam should be clean. It is one
     short frame of quiet near the edge, not proof: about three in ten free fillers have a
     word right beside them ([Limits](word-boundary-tiling.md#limits))
   - **near** — both under 30dB but not free → close; *listen before cutting*
   - **embedded** — a side is loud (the word runs into the speaker's own speech) →
     cutting would click; never surfaced as removable

   These say what may be **cut**. Whether a filler may be **muted** is a second fact on the
   same row, worked out once by the lint rule and read by everything that offers or makes a mute
   ([below](#free-to-mute)).

   Separately, each hit carries **`otherTalking`**: another speaker is voiced somewhere
   in the span a cut would take. This is not a category. A cut removes its stretch of the
   composition for every speaker, so a filler under talk can never be **cut**; it can be
   **silenced** on its own speaker's track, which keeps the time and leaves the other
   speaker alone. It is judged on what plays together now (through the scene clocks,
   `othersAsPlayed`), not on the two recordings at the same instant: a spread offsets
   the speakers between its two spacers.
3. The same detector feeds both the `tau-filler` lint rows in FST and the batch apply —
   one predicate, so what you review is exactly what gets applied.

**The cut span is word + tail**: a filler cut takes the word plus its
trailing silence (0.15s lead-in kept, capped at 1.0s, never crossing the other
speaker's onset). This is why cadence holds with no silence re-pass afterward — the
remaining pause is the already-cadenced pre-gap, not two pauses merged into one.

## The confidence gate (conf=low) — the important safety layer

Word tiles are sometimes wrong (a scrap of silence, two words in one): 19 of 153 in a
by-ear review of that episode. Cutting on one removes the wrong audio. So every hit gets
a boundary-confidence verdict:

- word tile ≥ 0.10s, AND
- a one-to-one Descript-STT cross-check (matched STT word ≥50% inside the tile run)

Fail either → `conf: low`. **Low-conf hits are NEVER batch-cut**, no matter the pool —
they stay in the FST lint under the `conf:` chip with a ⚠ suffix for eyeball review.
On that review it flagged all 19 bad ones and kept 218 of 294 good ones. The verdict is
computed at label time (`sttOk`/`sttWhy` per word); `detectFillers` reads it for
single-word runs and cross-checks multi-word runs itself.

### conf=rescued — the voice-imprint rescue

A third conf state between high and low. The conf gate blocks on *text-alignment*
evidence; the imprint is an independent *acoustic* opinion: per episode,
`python/imprint_fill.py` builds exemplar sets from the episode's own free+trusted
instances of each lexicon word (self-bootstrap, ≥12 seeds required), DTW-matches
every candidate-tier instance over log-mel, calibrates thresholds against
impostor/shifted/merged negatives, and writes `imprint`/`imprintOk` onto the word
labels (+`imprintCal` top-level). `detectFillers` then lifts a conf=low
single-word hit to **`rescued`** when its label says `imprintOk`. `imprintOk` uses
the **2%-FA threshold capped at 2× the strict zero-false-accept bar** (the cap
guards against an acoustically easy negative pool — one speaker's "right" ran away to
0.111 without it); `thrStrict` is kept alongside for flipping back without a
rescore, and a `⚠ LOOSE` warning prints when thr drifts >3× the seed median.

- Runs by default inside `label`/`edit remove-fillers` (`label` opts out with `--no-imprint`);
  own freshness key `imprintVersion`.
- By ear, 29 of 29 rescues were right (one episode).

### Two-signal seam upgrade — near→free on dip + imprint

The same pass also runs a **wide dip search** per scored word: the raw edge
margin only looks ±20ms around the labeled boundary, so a 30–120ms anchor error
hides a real silence dip. It searches ±120ms (mostly outward, bounded by
neighbour WORD boundaries: into a silence tile, never into a word, whose soft onset
it could take) and writes
`startR/startDbR/endR/endDbR` when the dip beats the raw edge by ≥1dB.
`detectFillers` upgrades a single-word **near** hit to **free** ONLY when both
signals agree — `imprintOk` (the word is real) AND the refined faces both dip
under freeDb (cross-track checked at the dip positions) — snapping the cut faces
to the dips. Upgrades present as conf=rescued (`two-signal upgrade: imprint … +
end dip -31ms 18→0dB`). The pass strips all its own fields before
rescoring, so none outlives what earned it.

Rescues and upgrades are cut like any trusted hit: the batch filter is `conf !== "low"`,
in `lib/remove-fillers-edits.ts` (`trusted`) and `client/widgets/problems.ts`
(`updateRemoveAll`). `edit remove-fillers` is one command end to end: it brings the labels
up to date first (`ensureLabels`), and does nothing there when they are current.

### The Python/TS divide — label time vs read time

Rule: **everything that happens ahead of time (tiling, imprint, refinement) is
Python; everything in-app (detect, lint, batch, FST) is TS; shared facts live in
one place.** Three mechanisms enforce it:

- **`labels-contract.json`** (in `descript/`) — the single source for constants both
  sides need: the filler lexicon, `freeDb`/`candDb`, and the conf-check
  thresholds. TS imports it; Python loads it. Change values there, never in code.
- **`python/finelib.py`** — the fine-RMS / noise-floor / edge-margin formulas
  (5ms hop, floor = p20×1.5 clamped, dB-above-floor), used by both tile.py's
  in-memory framing and imprint_fill's streaming reader.
- **`sttOk`/`sttWhy` per word label** — the conf verdict, computed once
  at label time. Version keys: `ALGO_VERSION` in `python/tile.py` (cache) and `imp-v4` (`imprintVersion`,
  pinned again in `cli/ensure-labels.ts`).

**The direction is a better tiler, not cleverer compensation.** Each rescue or refinement
is a measurement of tiler error, so the diagnostics stay beside the tile and are never
folded into it ([labels-format.md](labels-format.md#why-the-diagnostics-stay-sidecar-never-folded-into-the-tile)).

## What "auto-apply" is

Batch-removing a reviewed pool of filler hits as **one commit = one undo**. Two
equivalent entry points, same server code (`computeRemoveFillerEdits` in
`lib/remove-fillers-edits.ts`):

- **FST**: isolate exactly ONE pool chip → F8 through the rows → **Ignore** the keepers
  → the **"Remove all N (X.Xs)"** button appears in the problems header. Two-click
  arm/fire ("really remove N?", 4s timeout) instead of a blocking confirm dialog.
  Posts `/edit/remove-pool`.
- **CLI**: `just descript edit remove-fillers <project> --composition <comp> --pool <name>`.

This is the cut. To mute fillers instead, see [a light pass](#a-light-pass).

What actually happens per hit: the same interior cut the FST Remove button makes —
`keptPiecesAfterCuts` → `replaceTau` on the comp clip containing it (one clip becomes
two), hits in the same clip merged into one replaceTau. Hits whose span was already
trimmed away are skipped and counted.

### Mute, or cut

`descript problems resolve <ids> --mute` silences the word on its speaker's own track, for one filler or for many
in one write. Nothing gets shorter: the pause is then the one before the word, the word, and
the one after, which inside a phrase sounds like a pause. Where that is longer than the silence trim allows
(0.8 s), the trim sees one silence and shortens it to its usual 0.5 s, like any other
(`problems resolve <ids> --trim`, or `edit silence`). A clip at gain 0 in the composition itself, as a patched
word is, stays as it is. The word leaves the sequence's text with its sound, so `descript sync` follows.

`--cut` takes the time out as well, from this composition alone, and joins the two pauses' ends: quicker, and the
join can be too tight. It says first which cuts would leave under 0.25 s of quiet between the words on either side
(by level: a transcript's word often runs on over the pause after it); add `--list` to be told and cut nothing.

### A light pass

Take out the ums and uhs that go cleanly, thin the likes and rights that do no work, and leave the length alone.
**[`descript tidy`](tidy.md) is this pass as one command**, with the long pauses and the cuts that run two thoughts together. By its parts:

1. `descript fst <project>` opens the project. The mutes are made through its server.
2. `descript problems list --rule filler --mutes --comp <name>` lists them in three groups, under the other speaker or not.
   Nothing is changed yet. If it says the rule did not run, `descript label <project>` first.
3. `auto`: paste its `problems resolve … --mute` line. Every um and uh goes in one write; what was left out is named, with the reason.
4. `judge`: read the likes and rights by the [rubric](filler-rubric.md), and mute those that do no work: `problems resolve <id> <id> … --mute`, or
   `resolve --ids <file.json> --mute` with the ids in a file. Where a stretch is thick with them, `--dense` in place of
   `--mutes` says which to take first.
5. Listen. The receipt has the `descript revert` line that takes the whole write back, and the one that takes back a single
   filler by its row. `descript sync <episode>` brings the transcript and drafts up to date.
6. `descript problems list --rule silence --comp <name>` has the pauses this left over the limit; `--trim` shortens them.

Several fillers are one write (`/edit/silence-fillers`), so the sequence is rebuilt and checked once: 71 mutes on a
three-hour, two-track sequence take 18 s, and taking them back 15 s. Each still has its own row in History. Two that touch are one silence
and share a row, so they go back together.

### Free to mute

A mute makes no join, so it asks for less than a cut: somewhere quiet to start, and somewhere to stop. Each
filler row says what it has (`quiet`, the stretch to mute; `noQuiet`, the side that has none), from the
speaker's own track (`lib/filler-quiet.ts`):

- **Quiet** is 40 dB under that speaker's speech, for 40 ms. From 20 to 40 ms (`shortQuiet`) the two words are almost run
  together. The tiers above count from the noise floor instead. On a
  gated or denoised track the floor is digital silence, which makes "within 10 dB of it" −70 dBFS, and an ordinary
  pause between two words often gets only to about −62. That is why a filler can be `near` or `embedded` with a pause either side.
- **Beside it** is within 0.15 s, and never past the next word, however short. In "it's, like" the quiet is before
  "it's": muting from there takes "it's" too, and the transcript may go on showing it.
- **Quiet before it is enough**, when it lasts and the label can be trusted. Where the next word follows at once, the mute ends at
  the dip between the two: the quietest 10 ms in the last 20 ms of the filler's tile, and never past where the next word starts.
  Of 34 muted like this on one episode, the 8 heard one by one all sounded clean. The transcript can show the next word starting a
  little later, or the one before ending earlier: on the four where it did, by up to 0.09 s, the levels show the label moved and no sound was lost.
- **Joined to the word before** (no quiet before it, or a very short one): offered for a like or right alone, with a trusted label, an edge near
  quiet and quiet on its other side. The mute then starts at the word's own edge. In one episode's hand edits, 19 of 20 such mutes were
  kept (18 as mutes, one as a cut); nobody muted an um so joined, so those are not offered. One editor and one episode: listen to these.
- **No quiet on either side is not enough**: the mute would clip a word.
- **Under the other speaker** is its own fact (`otherTalking`), whatever the quiet says.
- In a run ("right, um") with a word against it, or a cut through it, each word is looked at alone.

A row that is there only for its mute has the category `embedded` and the chip `filler·mute`. No cut pool takes those,
so this changed nothing about what may be cut. Such a row still needs quiet on both sides: with a loud edge the dip
after the filler is often no dip at all.

`list --rule filler --mutes` sorts every filler row of the composition, and changes nothing:

- `auto`: um and uh, quiet before them, a trusted label. One command, no reading.
- `judge`: like, right and mixed runs, as safe by their sound or joined to the word before. Each is shown in its sentence,
  with `KEEP?` where it may be doing work ("he's like", "like thirty years", a "right?" the other person answers).
- `unsafe`: the rest, each with why: a hmm (an answer more often than a filler), no quiet before it, a very short one, a doubtful label, a word the transcript does not have there.

With `--json` it is `{auto, judge, unsafe}`, for a reader or a model to choose from. Each item has `id`, `at` (seconds in the
composition), `time`, `speaker`, `text`, `sentence` (the filler in `[brackets]`), `context` (25 words before and 15 after, with
`Name:` wherever the speaker changes), `under` (someone else is talking), `quiet` (`both`, `before` or `after`), `joined` (to the word before it), and `keep`, the hint, where there is
one; `unsafe` items have `why`. `resolve --ids <file>` takes a JSON list of ids, or of objects with an `id`.

Of several ids, one that is not safe by its sound is left out and named, and so is one whose mute, with the others made, would
take more than half of any other word. One id alone is muted all the same, with a warning, unless it would take another word.

Both go by where the words are written to start and end, which can be 0.1 s out where two words run together. So a filler
left out is one to listen to, not one proven to take a word: of five this held back on one episode, muted all the
same, four lost only the filler, by level and by two transcribers before and after, and one lost the "it's" before it.

### Where they are thickest

`descript problems list --rule filler --dense --comp <name>` counts um, uh, like and right within 10 s either side
of each one, one speaker at a time, and prints the stretches that go far over that speaker's own normal, worst
first, with the words around them (`lib/filler-density.ts`). In each it marks fillers that could go (trusted label,
quiet before it, nobody else talking), an um or uh before a like or right, counting again after each and
stopping at the speaker's normal: the aim is to thin the worst, not to scrub. It ends with the ums and uhs as one `--mute`
command, and the ids of the likes and rights to choose from, and changes nothing. It counts words, and cannot tell "it was, like, huge" from "it's like chess".

It also holds the composition against episodes already published with the same people in them. `descript
filler-baseline <name>=<backup>#<composition> …` makes that file (`~/.config/studio/filler-baseline.json`; it is one
person's, so it is not in this repo), and with no arguments makes it again from the same sources. Only a composition
gives all four words. A published transcript has had its ums and uhs cleaned out, so from one of those like and right
alone are counted, and the two are never mixed. Who is talking matters as much: a script read alone has a third of
the like and right of the same person in conversation. Below five episodes the report calls it a rough guide.

### The pools (tiers of "safe to remove")

Predicate in `inPool()` — **must stay identical to the FST chip classification**
(`isAutoFiller` / `isSeamSafe` / `isWordSafe` in `client/widgets/problems.ts`) or review and apply
drift apart.

| Pool | What | Why it's its own tier |
|---|---|---|
| `auto` | free-tier pure hesitations | The safest: a quiet seam, and the word is disposable |
| `seam-safe` | free-tier non-hesitations (`like`/`right`) | Quiet seam; whether the word carries meaning is editorial → review first |
| `word-safe` | near-tier pure hesitations | Word disposable, seam suspect → listen first |
| `near-word` | near-tier non-hesitations (`like`/`right`) | Both risks at once — suspect seam AND editorial word. The riskiest tier; deliberately OUTSIDE `default`, opt in per-run |
| `default` | union of `auto` + `seam-safe` + `word-safe` — **not** `near-word` | What is safe is decided by the conf gate and FST ignores, not by tier |

`default` is the plain `edit remove-fillers` behavior via `edit-defaults.yaml`
(per-op CLI defaults; explicit flags override). Non-auto pools refuse to run without a
projectId — no ignore list means no review happened.

**Ignores are the veto**: an FST "Ignore" (`.fst-ignores/<projectId>.json`) means "keep
this one" and the batch op honours it. Ignores are raw-clock–keyed on the stable
word-run span (`lib/fst/finding-id.ts`) so they survive later timeline shifts AND
cut-span movement from two-signal upgrades (legacy cut-span entries bridge on the
run start).

### Never auto-applied

- **near** rows outside `word-safe`'s hesitation subset — FST shows per-row
  `Remove "word" (near)` buttons for manual listen-then-cut
- **embedded** hits — never offered as a cut (it would click); a row at all only where one is free to mute
- **anything under the other speaker** is never cut. FST shows only `Silence` on those
  rows, and [a light pass](#a-light-pass) mutes them with the others
- **conf=low** anything
- **`like`/`right` in a run with hesitations mixed** — a run counts as "pure hesitation"
  only if every token is in the hesitation lexicon

## When it goes wrong (observed failure modes + the guard for each)

| Failure | What happens | Guard |
|---|---|---|
| Mislabeled word anchor | Cut removes wrong audio / half a real word | conf=low gate — never batch-cut, ⚠ in FST |
| Near seam cut anyway | Click or clipped breath at the seam | `near` excluded from free pools; listen-first per-row buttons |
| Embedded filler cut | Audible click | Category never offered as a cut |
| Mute reaches past a short neighbouring word | The word goes too, and the transcript may still show it | The quiet is looked for only up to the neighbour's tile; a mute that would take another word is refused |
| Filler under the other speaker cut | Their words go with it | `otherTalking` rows are in no cut pool; Silence only |
| Upgrade dip is actually a soft word onset | Cut takes part of the NEXT word | Outward dip search stops at neighbour word boundaries; rescued rows stay reviewable |
| Batch creates NEW seam problems | New `tau-cut-sound` or `tau-suspect-seam` rows where the cuts landed | Post-apply re-lint runs automatically; new rows land in the problems panel (the "ear queue") |
| Comp times shift under you | A 45s batch moved every downstream lint row's timestamp | Rows re-derive on re-lint; finding identity is raw-clock so ignores/resolved survive |
| Word already edited away | Hit's span no longer inside any kept clip | Skipped + counted in stats (`covered` vs selected) |
| One mute of many was wrong | — | `descript revert <project> --open --row <row> --apply`, with the row the receipt gave it |
| Regret | — | One undo reverts the whole batch; hard rollback anchor = the `pre-edit` snapshot comp taken before the mechanical passes |

## Where things live

| Piece | File |
|---|---|
| Shared constants (lexicon, tiers, conf thresholds) | `labels-contract.json` |
| Label file format | [labels-format.md](labels-format.md) |
| Detector + categories + conf gate | `lib/filler-detect.ts` |
| Free to mute, and from where to where | `lib/filler-quiet.ts` |
| The whole pass, `descript tidy` | [tidy.md](tidy.md) |
| The three lists of `--mutes` | `lib/filler-mutes.ts` |
| Which of several mutes would take another word | `lib/mute-together.ts` |
| Hints of a like or right worth keeping | `lib/filler-keep.ts` |
| Pools + batch edit computation | `lib/remove-fillers-edits.ts` |
| Word-tail concept | `lib/labels.ts` (`tailEnd`) |
| Interior-cut primitive | `lib/fst/edits.ts` (`keptPiecesAfterCuts`) |
| Lint rule (review rows) | `lib/lint/rules/tau-filler.ts` |
| FST chips + Remove all + per-row buttons | `client/widgets/problems.ts`; server `/edit/remove-pool`, planned in `lib/fst/write-plan.ts` |
| Ignores (the veto) | `lib/fst/ignores.ts`, `.fst-ignores/` |
| Per-op CLI defaults | `edit-defaults.yaml` |
| Label-time passes | `python/tile.py`, `python/imprint_fill.py`, `python/finelib.py`, orchestrated by `cli/ensure-labels.ts` |
| How good the word tiles are | [word-boundary-tiling.md](word-boundary-tiling.md) |
