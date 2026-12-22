# Filler words — detection, review, and auto-apply

What a "filler" is in this system, the tiers it's sorted into, what **auto-apply**
means, the guards that make it safe, and the known ways it goes wrong. Calibration
evidence comes from a review campaign on one long two-speaker interview (2026-07-13..15).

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

1. `just descript label <project>` runs `python/tile.py` → `.labels/<projectId>/<track>.<rec>-<words>.labels.json`:
   per-track word/silence/noise tiles with `startDb`/`endDb` (dB above the noise floor
   at each word boundary; ~0 = the edge dips to real silence). File format:
   [labels-format.md](labels-format.md).
2. `detectFillers` (`lib/filler-detect.ts`) scans those labels for lexicon runs and
   categorizes each hit by its **worst edge on the speaker's own track**:
   - **free** — both edges under 10dB above floor → seam clean by construction
   - **near** — both under 30dB but not free → close; *listen before cutting*
   - **embedded** — a side is loud (the word runs into the speaker's own speech) →
     cutting would click; never surfaced as removable

   Separately, each hit carries **`otherTalking`**: another speaker is voiced somewhere
   in the span a cut would take. This is not a category. A cut removes its stretch of the
   composition for every speaker, so a filler under talk can never be **cut**; it can be
   **silenced** on its own speaker's track, which keeps the time and leaves the other
   speaker alone. It is judged on what plays together now (through the scene clocks,
   `othersAsPlayed`), not on the two recordings at the same instant: a spread offsets
   the speakers between its two spacers.
3. The same detector feeds both the `tau-filler` lint rows in FST and the batch apply —
   one predicate, so what you review is exactly what gets applied.

**The cut span is word + tail** (`01390c1`): a filler cut takes the word plus its
trailing silence (0.15s lead-in kept, capped at 1.0s, never crossing the other
speaker's onset). This is why cadence holds with no silence re-pass afterward — the
remaining pause is the already-cadenced pre-gap, not two pauses merged into one.

## The confidence gate (conf=low) — the important safety layer

A by-ear review of that episode's seam-safe pool found the labeler **mislabels ~12% of word anchors**
(micro-slivers, merged words) — 19 bad in 153 reviewed. Cutting on a bad anchor removes
the wrong audio. Response (`aa0c9a1`): every hit gets a boundary-confidence verdict:

- word tile ≥ 0.10s, AND
- a one-to-one Descript-STT cross-check (matched STT word ≥50% inside the tile run)

Fail either → `conf: low`. **Low-conf hits are NEVER batch-cut**, no matter the pool —
they stay in the FST lint under the `conf:` chip with a ⚠ suffix for eyeball review.
Calibration on that episode: flagged 19/19 of the known-bad, kept 218/294 of the good.
Since tile-v9 the verdict is computed at label time (`sttOk`/`sttWhy` per word);
`detectFillers` reads it for single-word runs and still cross-checks multi-word runs.
Failure corpus + upstream-fix notes: [word-boundary-tiling.md](word-boundary-tiling.md).

### conf=rescued — the voice-imprint rescue (2026-07-15)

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
- Feasibility: in the prototype, 0/17 human-confirmed mislabels passed the strict threshold.
- Graduation evidence (2026-07-15): 29/29 rescues played clean by ear.

### Two-signal seam upgrade — near→free on dip + imprint

The same pass also runs a **wide dip search** per scored word: the raw edge
margin only looks ±20ms around the labeled boundary, so a 30–120ms anchor error
hides a real silence dip. It searches ±120ms (mostly outward, bounded by
neighbour WORD boundaries — v3.1: silence tiles remain fair territory, words
don't, after one upgrade grabbed the next word's soft onset) and writes
`startR/startDbR/endR/endDbR` when the dip beats the raw edge by ≥1dB.
`detectFillers` upgrades a single-word **near** hit to **free** ONLY when both
signals agree — `imprintOk` (the word is real) AND the refined faces both dip
under freeDb (cross-track checked at the dip positions) — snapping the cut faces
to the dips. Upgrades present as conf=rescued (`two-signal upgrade: imprint … +
end dip -31ms 18→0dB`). The pass strips all its own fields before rescoring — a
stale `endR` once survived a version bump because nothing cleared fields that no
longer earn themselves.

**PROMOTED 2026-07-15** (after ear-check: 29/29 rescues + 3/3 post-fix upgrades
clean): batch filters are `conf !== "low"` in `remove-fillers-edits.ts`
(`trusted`) and `client/widgets/problems.ts` (`updateRemoveAll`) — imprint rescues and
two-signal upgrades ride `default` pool filler removal. `edit remove-fillers`
is **one command end-to-end**: it self-labels via `ensureLabels` (tile +
imprint, freshness-guarded no-ops when current; source audio through the fetcher: the asset's slot in the audio cache) before computing the batch.

Two traps found doing this, both fixed: (1) the edit path's ensureLabels used to
re-tile silently because a fresh download always looks newer than the labels —
`preferExisting` now trusts an existing label file whose transcript inputs are
unchanged (explicit re-labels use `--force`); (2) the download-decode wrote a
tmp file without a .wav suffix, so ffmpeg couldn't infer the output format
(`-f wav` fixed). Also: on a network-level save failure (fetch failed / timeout)
the CLI self-checks — it re-fetches the commit graph, looks for the commit's
deterministic ref, and reports plainly whether it landed ("it landed — no retry
needed") or not ("did NOT land — safe to retry"); only if the re-check itself
fails does it fall back to asking you to compare the commit count.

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

**Long-term direction (2026-07-15): make the tiler more accurate, not the
compensations smarter.** The tile-fields vs sidecar-diagnostics distinction — and
why diagnostics are never folded into the tile — is in
[labels-format.md](labels-format.md). Short version: each rescue/refinement is a
measurement of tiler error, and the per-episode rescue rate is the
tiler-accuracy KPI.

## What "auto-apply" is

Batch-removing a reviewed pool of filler hits as **one commit = one undo**. Two
equivalent entry points, same server code (`computeRemoveFillerEdits` in
`lib/remove-fillers-edits.ts`):

- **FST**: isolate exactly ONE pool chip → F8 through the rows → **Ignore** the keepers
  → the **"Remove all N (X.Xs)"** button appears in the problems header. Two-click
  arm/fire ("really remove N?", 4s timeout) instead of a blocking confirm dialog.
  Posts `/edit/remove-pool`.
- **CLI**: `just descript edit remove-fillers <project> --composition <comp> --pool <name>`.
  `just descript edit silence-fillers <project> --composition <comp>` mutes the pool's
  fillers that sit under the other speaker.

What actually happens per hit: the same interior cut the FST Remove button makes —
`keptPiecesAfterCuts` → `replaceTau` on the comp clip containing it (one clip becomes
two), hits in the same clip merged into one replaceTau. Hits whose span was already
trimmed away are skipped and counted.

### The pools (tiers of "safe to remove")

Predicate in `inPool()` — **must stay identical to the FST chip classification**
(`isAutoFiller` / `isSeamSafe` / `isWordSafe` in `client/widgets/problems.ts`) or review and apply
drift apart.

| Pool | What | Why it's its own tier |
|---|---|---|
| `auto` | free-tier pure hesitations | Unsupervised-safe: seam clean AND the word is guaranteed disposable |
| `seam-safe` | free-tier non-hesitations (`like`/`right`) | Seam clean by construction; whether the word carries meaning is editorial → review first |
| `word-safe` | near-tier pure hesitations | Word disposable, seam suspect → listen first |
| `near-word` | near-tier non-hesitations (`like`/`right`) | Both risks at once — suspect seam AND editorial word. The riskiest tier; deliberately OUTSIDE `default`, opt in per-run |
| `default` | union of `auto` + `seam-safe` + `word-safe` — **not** `near-word` | **Graduated 2026-07-14** after that review: safety now carried by the conf gate + FST ignores, not per-tier ceremony |

`default` is now the plain `edit remove-fillers` behavior via `edit-defaults.yaml`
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
- **embedded** hits — never surfaced at all (cutting clicks)
- **anything under the other speaker** is never cut. FST shows only `Silence` on those
  rows, and `edit silence-fillers` is the batch form: same pool, confidence gate and
  ignores as `remove-fillers`, default pool `auto` (free pure hesitations)
- **conf=low** anything
- **`like`/`right` in a run with hesitations mixed** — a run counts as "pure hesitation"
  only if every token is in the hesitation lexicon

## When it goes wrong (observed failure modes + the guard for each)

| Failure | What happens | Guard |
|---|---|---|
| Mislabeled word anchor (~12% pre-gate) | Cut removes wrong audio / half a real word | conf=low gate — never batch-cut, ⚠ in FST |
| Near seam cut anyway | Click or clipped breath at the seam | `near` excluded from free pools; listen-first per-row buttons |
| Embedded filler cut | Audible click | Category never surfaced as removable |
| Filler under the other speaker cut | Their words go with it | `otherTalking` rows are in no cut pool; Silence only |
| Upgrade dip is actually a soft word onset | Cut takes part of the NEXT word | Outward dip search stops at neighbour word boundaries (v3.1); rescued rows stay reviewable |
| Batch creates NEW seam problems | One default-pool batch added 2 `tau-energy-cut` (since replaced by `tau-cut-sound`) + 1 `tau-suspect-seam` findings | Post-apply re-lint runs automatically; new rows land in the problems panel (the "ear queue") |
| Comp times shift under you | A 45s batch moved every downstream lint row's timestamp | Rows re-derive on re-lint; finding identity is raw-clock so ignores/resolved survive |
| Word already edited away | Hit's span no longer inside any kept clip | Skipped + counted in stats (`covered` vs selected) |
| Regret | — | One undo reverts the whole batch; hard rollback anchor = the `pre-edit` snapshot comp taken before the mechanical passes |

## Where things live

| Piece | File |
|---|---|
| Shared constants (lexicon, tiers, conf thresholds) | `labels-contract.json` |
| Label file format | [labels-format.md](labels-format.md) |
| Detector + categories + conf gate | `lib/filler-detect.ts` |
| Pools + batch edit computation | `lib/remove-fillers-edits.ts` |
| Word-tail concept | `lib/labels.ts` (`tailEnd`) |
| Interior-cut primitive | `lib/fst/edits.ts` (`keptPiecesAfterCuts`) |
| Lint rule (review rows) | `lib/lint/rules/tau-filler.ts` |
| FST chips + Remove all + per-row buttons | `client/widgets/problems.ts`; server `/edit/remove-pool`, planned in `lib/fst/write-plan.ts` |
| Ignores (the veto) | `lib/fst/ignores.ts`, `.fst-ignores/` |
| Per-op CLI defaults | `edit-defaults.yaml` |
| Label-time passes | `python/tile.py`, `python/imprint_fill.py`, `python/finelib.py`, orchestrated by `cli/ensure-labels.ts` |
| Labeler failure corpus / upstream fix notes | [word-boundary-tiling.md](word-boundary-tiling.md) |
