# Clean into Descript

> An earlier proposal proved the **rails** (get → time-keyed sparse `setWord` → rollup) but its track
> input was **markdown**, which carries no time and so locked the track step to count-preserving 1:1.
> This design replaces that with an **STT track model** (the timed `FormattedWord[]`), which is what
> lets the *full* clean — merges, splits, paragraphs — go back in.

## Goal

Take a Descript project, run our audited LLM transcript-clean transforms on its transcript —
**everything except discourse-repair** — and write the result back into Descript **at the track
level**, so the project itself holds the clean transcript.

**The LLM passes we keep** (an external transcript-cleaning skill, called `/transcript-clean` here; passes 1–3):

- **Sentence-fix** — punctuation, capitalization, mid-sentence breaks
- **Paragraph-resize** — paragraph structure (newlines)
- **Transcript-corrector** — glossary / proper-noun corrections, **including the merge/split
  sub-class** (`core cursive → Corecursive` = 2→1; `alot → a lot` = 1→2)

**The one pass we drop:**

- **Discourse-repair** — thinning fillers (um/uh/like), collapsing restarts, dropping fragments.
  This *removes a word's audio time* — a timeline cut, not a text edit — and Descript's own ops
  (`remove-continuers` / `remove-fillers` / the strike path) already own it.

**Payoff:** the exported transcript is already clean (kills the Phase-12 re-clean), and `descript build`
runs clean-draft against clean-Descript — same text on both sides, so the matcher trivializes.

## The pipeline this fits into

This round-trip is one leg of the episode pipeline, and it shares a format with the rest of it:

```
Descript ──dump --sequence──▶ combined.md ──/transcript-clean──▶ cleaned.md
                                                                     │
   Descript ◀──replace-sequence-transcript──────────────────────────┘   (corrections back in)
      │
      │   … later, a separate editing stage …
      ▼
   draftN.md ──descript build --draft──▶ new composition            (cuts / reordering / structure)
```

**The whole pipeline speaks one format: `> speaker: text` blockquotes** — the same shape as
the episode's `transcript.md` and `draftN.md`. `/transcript-clean` runs on it, and
`build --draft` consumes it. Descript already parses and renders it: `lib/script.ts`
(`parseScript` / `scriptToMarkdown`) + `script-convert.ts` (`toScript`).

**Two boundaries this stage must hold** (they are open-thread #1 and the anchor reject, framed by the
pipeline):

1. **Dump and replace must speak the speaker format**, not the current flat `renderFormattedWords`
   output. It's the format the LLM clean, the human, and the downstream `build --draft` all use, and
   dropping the speaker heading makes our round-trip a parallel island instead of a drop-in for the
   real `transcript.md` step. **Reuse `lib/script.ts`** — don't reinvent a flat renderer. (The
   internal *routing* already uses the per-word `speakerId` in the alignment, so this is about the
   interchange text, plus feeding the LLM speaker context.)
2. **Reject anything that isn't a correction.** `/transcript-clean` is corrections + punctuation +
   paragraphs only — a *text/alignment* edit over the *same* audio. Structural editing (cuts,
   reordering, the `draft → draftN` work) happens **downstream at `build --draft`**, which builds a
   *new composition*. So if the LLM returns a rewrite the lift can't map back, refuse it here — that
   work belongs at the compose stage, not this one. This is exactly what the anchor-density floor does.

## Scope — the line that divides in from out

**Text/alignment-only edits are IN; timeline/audio edits are OUT.** Everything in scope only
re-labels or re-partitions the *same* audio span — no word's audio time is added or removed:

| In (text/alignment) | Out (timeline/audio) |
|---|---|
| corrections (`cloud → claude`) | filler removal (`um` leaves the mix) |
| punctuation, capitalization | restart collapse (`I went, I went → I went`) |
| paragraph breaks (newlines) | fragment drops (`The—`) |
| merge (`core cursive → Corecursive`) | — |
| split (`alot → a lot`) | — |

This is cleaner than "count-preserving": glossary merge/split *do* change word count but stay **in**,
because they re-partition one span across fewer/more words with the audio untouched. Discourse-repair
is the only pass that cuts time, so it's the only one out.

## The model — STT is the track format, markdown is the editable surface

The track's real representation is the timed **`FormattedWord[]`**, which already pairs everything a
clean touches:

```ts
interface FormattedWord {
  bare: string;        // the STT word (alignment)
  formatted: string;   // display token — punctuation, capitalization
  trailing: string;    // whitespace — carries the "\n" PARAGRAPH breaks
  startTime; endTime;  // timing
  speaker?; energy?; otherTrackEnergy?; trackIndex?;  // + dedup inputs
}
```

Markdown has only `formatted`+`trailing` and **no time** — which is exactly why a markdown track input
is forced into positional 1:1. So:

- **combined / combined′ = markdown** — the human/LLM editing surface (`/transcript-clean` runs here).
- **tracks (and track′) = STT (`FormattedWord[]`)** — machine-internal, timed; both dump and replace.
- **combined′ STT = the bridge** — the cleaned markdown lifted back to timed STT before it returns to
  the tracks.

Descript supports the wholesale replace: `mediaRef…voiceover.metadata.alignment` is settable; the
scene-tau text and standalone `Transcript` re-render from the new words via `renderFormattedWords`.

## The flow — one glossary replace, end to end

`core cursive → Corecursive` (a 2→1 merge) traced from Descript, out to markdown, cleaned, and back.
The one move that matters: **markdown has no time**, so before the cleaned text returns to the tracks
it passes through the **STT bridge (④)**, which re-acquires time.

```mermaid
flowchart TB
  subgraph D1["① DESCRIPT — as recorded (source of truth = per-track STT)"]
    direction LR
    TA["<b>Track A · Host</b> (STT)<br/>… love <b>core</b>[10.0–10.3] <b>cursive</b>[10.3–10.8] the …"]:::stt
    TB["<b>Track B · Guest</b> (STT)<br/>… <b>yeah</b>[10.4–10.6] …<br/><i>(overlaps Host, quieter)</i>"]:::stt
  end

  TA == "GET · rebuild + energy-dedup + render &nbsp;(T0)" ==> CM
  TB -. "Guest's 'yeah' is DOMINATED → dropped from combined" .-> CM

  CM["② <b>combined.md</b> &nbsp;— markdown, <u>no times</u><br/>'… I love core cursive the podcast …'"]:::md

  CM == "GLOSSARY REPLACE &nbsp;(T1 · /transcript-clean)<br/><b>core cursive → Corecursive</b>" ==> CMp

  CMp["③ <b>combined′.md</b> &nbsp;— markdown<br/>'… I love <b>Corecursive</b> the podcast …'<br/><i>2 words → 1</i>"]:::md

  CMp == "LIFT md → STT &nbsp;(T2)<br/>diff vs combined-STT · re-time the merge" ==> CMpFW

  CMpFW["④ <b>combined′ STT</b> &nbsp;— the 'composition STT' BRIDGE<br/>… love <b>Corecursive</b>[<b>10.0–10.8</b>] the …<br/><i>merge = union of the two spans → time recovered</i>"]:::bridge

  CMpFW == "DISTRIBUTE STT → STT &nbsp;(T3)<br/>route each word to its ORIGIN track by provenance" ==> TAp
  CMpFW -. "Guest has no change here" .-> TBp
  TB == "re-insert his dominated word, untouched" ==> TBp

  TAp["⑤ <b>track A′ STT</b> · Host<br/>… love <b>Corecursive</b>[10.0–10.8] the …"]:::stt
  TBp["⑤ <b>track B′ STT</b> · Guest<br/>… <b>yeah</b>[10.4–10.6] …<br/><i>(dominated — passed through)</i>"]:::stt

  TAp == "REPLACE · set alignment + re-render taus &nbsp;(T4)<br/><i>count-free, time-driven — no positional zip</i>" ==> D2
  TBp ==> D2

  subgraph D2["⑥ DESCRIPT — corrected"]
    direction LR
    TA2["Track A″ · Host"]:::stt
    TB2["Track B″ · Guest"]:::stt
    CPP["<b>combined″</b> + every composition<br/><i>ROLLUP (T5): one rebuildSequenceAlignment</i><br/>'… I love Corecursive the podcast …'"]:::comp
    TA2 == "dedup FORWARD" ==> CPP
    TB2 ==> CPP
  end

  CPP -. "✓ VERIFY (T6): combined″ == combined′" .-> CMp

  classDef stt    fill:#dbe7ff,stroke:#3b6fd4,color:#10243f,stroke-width:2px
  classDef md     fill:#ffe9c7,stroke:#cc8a1a,color:#3a2806,stroke-width:2px
  classDef bridge fill:#ecdcff,stroke:#8a5cd4,color:#2a1550,stroke-width:3px
  classDef comp   fill:#dbe7ff,stroke:#3b6fd4,color:#10243f,stroke-width:2px,stroke-dasharray:5 3
```

**Legend.** 🟦 STT (`FormattedWord[]`) · 🟧 markdown (editable, no time) · 🟪 the STT bridge.

## The transitions

| # | Transition | In → Out (format) | Status |
|---|---|---|---|
| **T0** | GET: rollup + render | tracks-STT → combined-STT → **combined.md** | ✅ have (`rebuildSequenceFromTracks` + `renderFormattedWords`) |
| **T1** | CLEAN | combined.md → **combined′.md** | ✅ have (`/transcript-clean` minus discourse) |
| **T2** | **LIFT md→STT** (the bridge) | combined′.md + combined-STT → **combined′-STT** | ✅ `liftCleanToSTT` (`lib/clean-into-descript.ts`) |
| **T3** | **DISTRIBUTE STT→STT** | combined′-STT + provenance + tracks-STT → **track A′/B′-STT** | ✅ `distributeToTracks` (same file) |
| **T4** | REPLACE (count-free) | track′-STT → set alignment + re-render taus | ✅ `setTrackWords` Edit (`apply-edits.ts`) |
| **T5** | ROLLUP | tracks′-STT → combined″ + every comp | ✅ have (`rebuildSequenceAlignment`) |
| **T6** | VERIFY (PutGet) | render combined″ → assert `== combined′` | ✅ have |

**T2 is the keystone, and it lives at the combined level on purpose:** diff `combined` vs `combined′`
once, with the timed `combined-STT` in hand, so the markdown↔STT tokenization reconciliation
(contractions, stray `...`/`+`) happens against a *single* alignment, not twice against two tracks.
**T3 is then pure alignment routing** — every word is already timed. The precise rules for both are
below.

## Algorithm — T2 lift and T3 distribute

Both functions live in `lib/clean-into-descript.ts`. Read `test/clean-into-descript.test.ts` (the
`runClean` helper) as the **executable spec** — it drives T2→T3→T4→T5→T6 end to end.

### T2 — `liftCleanToSTT(combined: FormattedWord[], cleanedMd) → LiftResult`

1. **Tokenize the clean** (`tokenizeWithTrailing`): split on `/(\S+)(\s*)/g`, keeping each word's
   trailing whitespace — this is where the paragraph `\n` rides. A token that normalizes to empty
   (standalone `...`, `+`, a lone `—`) is **not** its own word: it folds into the previous word's
   `trailing` (break #8 — mirrors `pairTextWithAlignment` on the export side, so the token stream has
   the same shape STT would produce).
2. **Diff the normalized bares**: `myersDiff(combined.map(bare→norm), cleanTokens.map(norm))`. The
   `equal` ops are the **anchors**; each run of `del`/`ins` between anchors is a **change cell**.
3. **Classify each cell by its shape `(N before : M after)`** and emit timed words:

   | Cell | Shape | Emits | Time recovery |
   |---|---|---|---|
   | **equal** | 1:1, bare unchanged | one word — **keep `bare`**, update `formatted`+`trailing` | inherits the matched span (carries punct/caps/**paragraph**) |
   | **correction** | 1:1, bare changed | one word, fresh `bare` from the new spelling | inherits the matched word's span |
   | **correction (N:N)** | N:N, no anchor | N words, **zipped positionally** (word i ↔ word i) | each inherits its positional source span — **text-only, no timing** |
   | **merge** | N:1 | one word | span = `[first.startTime, last.endTime]` (union) |
   | **split** | 1:N | N words | subdivide the one span **proportional to display length** (midpoint approx; `tile.py` re-times later) |
   | **redistribute** | N:M, N≠M, no anchor | M words | **timing fallback** — distribute across the sources' union span by display length; flagged so a caller can see text alone wasn't enough |
   | **delete** | N:0 | — | → `deletions` (a legal cut; the gate accepts/rejects by **count**) |
   | **insert** | 0:N | — | → `unsupported` ("insert — no audio") |

   The first six all map a cleaned word back to audio. A **deletion** (N:0) is a legal cut — recorded in
   `deletions`, not an error: a *handful* is an in-scope corrector edit, a *flood* is discourse-repair,
   and the gate decides by count (one episode: 1 in-scope vs ~173 discourse). The only truly unsupported cell is
   a bare **insert** (0:N) — a word with no audio to anchor to. Note an `equal` cell is **not** a no-op: it
   still carries the clean's punctuation, capitalization and paragraph break (via `formatted` / `trailing`)
   while keeping the STT `bare` and time.

   **N:N vs N:M is the whole text-vs-timing question.** An equal-length anchor-less run (`Tom Verhaeghe →
   Thom Verhave`) is resolved by position — pure text, no timing. Only an *unequal* anchor-less run needs
   timing (`redistribute`). On real in-scope cleans this never fired: the two drift-free episodes lift back **100% with
   `redistribute=0, inserts=0`** (`test/clean-into-descript/real-episodes.test.ts`, Tier 1) — i.e. plain
   text was sufficient. The `redistribute` count is the live signal for *if/when* a clean ever needs timing.

   Returns `{ lifted, words, deletions, unsupported }` — `words` is the timed **combined′-STT** (the
   bridge), each word tagged with the original `sources` it came from (the provenance T3 routes by).

### T3 — `distributeToTracks(lift, seq) → TrackUpdate[]`

1. **Route by provenance.** Build `speaker → trackMediaRefId` from the tracks; each lifted word routes
   to the track of its `sources`' speaker. If a cell's sources span **>1 track** (a cross-speaker
   merge/split), throw — that isn't a real clean.
2. **Re-time to source.** Convert each routed word's sequence time to that track's own track time via
   `seqTimeToSourceTime(t, taus)`. An edit that would put a word in a silence, where no clip plays
   it, has no such time and gets none made up: its original words stay and it is listed in `skipped`
   (`keepUnplayableEdits`). The rest of the clean goes ahead.
3. **Re-insert dominated words.** A track carries words that never reach `combined` because cross-speaker
   dedup dropped them (the quieter overlapping speaker). T3 finds them **by elimination**: build the
   *retained set* = the combined words routing to this track, converted to track time; a track word is
   **dominated iff its `startTime` is not in the retained set** (within `EPS`). Then
   `track′ = dominated ∪ routed-cleaned`, sorted by `startTime`. Dominated words pass through
   byte-for-byte, so the one-way collapse survives the rebuild.
   **The words no clip plays** (under a silence) go back too, exactly as stored:
   the alignment holds every word of the recording, and a restore reads them from it.

   > **The canonical definition of "dominated" lives in the dedup, not in this rule.**
   > The roll-up (`lib/text/app-rollup.ts`; written up in `app-rollup.md`) is what *decides* which overlapping word loses and is dropped from combined.
   > T3's retained-set test is the **inverse** of that decision, recovered after the fact — it finds
   > "whatever combined didn't keep." If the dedup rule ever changes (a different winner), this read-back
   > still works, but the *meaning* of dominated is owned by the dedup. Treat the dedup as the spec and
   > this elimination test as its read-back; keep them consistent.

## Interface

**Low level — four primitives (3 read, 1 write).** Reused whole alongside: `rebuildSequenceAlignment`
(rollup, T5) and `validateDrift` (verify, T6).

| # | Primitive | Signature | Status |
|---|---|---|---|
| 1 | dump sequence markdown | `renderFormattedWords(seq.formattedWords) → string` | ✅ |
| 2 | dump sequence STT | `seq.formattedWords → FormattedWord[]` | ✅ (data) |
| 3 | dump track STT | `track.formattedWords → FormattedWord[]` | ✅ (data) |
| 4 | **set track STT** | `setTrackWords(track, FormattedWord[])` | ✅ Edit type, `apply-edits.ts` |

\#2/#3 return `FormattedWord[]` (carries `formatted` + `trailing` + times), not raw `AlignmentWord[]`.
**#4 is the only new code** — a generalization of `setTrackTranscript`: take `FormattedWord[]` not
`string[]`, **drop the count guard**, set `mediaRef…alignment` wholesale, assign each word to the tau
whose span `[offset, offset+duration)` holds its `startTime`, re-render from `(formatted, trailing)`.
Count-free, time-placed.

**High level — one CLI.** `descript replace-sequence-transcript <project> <combined-clean.md>` — input
is only the cleaned markdown. Internally: dump current sequence → diff vs clean → validate cells → T2
lift → T3 distribute → T4 `setTrackWords` → T5 rollup → T6 verify → save (live) / verify-only
(`.debackup`). **Work at the sequence level; verify at the composition** (the rollup cascades into
comps; the comp render is what Descript underlines).

**Validation is pre-flight cell classification** — alignment is *recovered by the diff*, never supplied.
Cells that map to audio are accepted: unchanged / punct / caps / paragraph / correction (1:1 and N:N
positional) / merge (N:1) / split (1:N) / redistribute (N:M, timing). The gate refuses on two signals:
any **insert** (0:N — a word with no audio), and a **deletion flood** (discourse-repair leaked in — keyed
on count, since a few in-scope deletions are fine). A non-zero **redistribute** count is a softer flag
(text alone couldn't align a rewrite) — surface it, since on real cleans it should be 0.

**What markdown can / can't map (anchors).** The diff recovers alignment from **anchors** (unchanged
words). Any *real* clean — however heavy: many punct/paragraph edits, N splits, M combines — stays
densely anchored (85%+ words unchanged, order preserved), so it maps back transcript-to-transcript in
markdown; diff cost scales with #changes. A *local* anchor-less run between two anchors is still handled
(positional corrections if equal-length, `redistribute` if not). The one thing that breaks the model is a
**globally** anchor-less transform (reverse/rewrite every word) — no dense shared subsequence at all, so
there are no anchors to bound the change cells. That isn't a clean (cf. a re-recorded narration at ~19% anchor); the
validation rejects it from the markdown path with "rewrite, not a clean."

## Code map

Where each transition lives, for poking around:

| File | What's there |
|---|---|
| `lib/clean-into-descript.ts` | **T2** `liftCleanToSTT` (+ `tokenizeWithTrailing` / `respell` / `mergeWords` / `splitWord` / `redistribute`) and **T3** `distributeToTracks`. The head of the pipeline. |
| `lib/store/apply-edits.ts` | **T4** `setTrackWords` Edit + `applySetTrackWords` — sets `mediaRef…alignment` wholesale, re-renders scene taus via `renderTausFromWords`. |
| `lib/text/transcript-diff.ts` | `myersDiff` + `bareFromFormatted`, used by T2. |
| `lib/store/sequence-alignment.ts` | **T5** rollup — `rebuildSequenceFromTracks` (the `rebuildSequenceAlignment` Edit type dispatches to it in `apply-edits.ts`). |
| `lib/store/partial-rebuild.ts`, `alignment-source.ts` | The parts of T5: which stored words a rebuild keeps, and which clip owns each stretch of the sequence. |
| `lib/resolve-formatted-words.ts` | `seqTimeToSourceTime` (sequence↔track time), `formattedWordsForSequence`. |
| `lib/text/app-rollup.ts` | the roll-up: which track's word the combined text keeps — **defines "dominated"**. `lib/text/formatted-word.ts` has `renderFormattedWords`, `normalizeWord`. |
| `lib/validate-drift.ts` | **T6** `validateDrift` — combined″ vs combined′. |
| `test/clean-into-descript.test.ts` | The `runClean` loop — the executable spec for T2→T6 (13 scenarios). |
| `test/clean-into-descript/` | Real-episode tests + fixtures loader (`fixtures.ts`, `real-episodes.test.ts`); `test/fixtures/<ep>/` holds the corpus. The hypothesis test on real data. |

## Known limits / assumptions

None of these is a mechanism bug — all are real constraints the next person will trip on:

- **Identity-time: now exercised live.** The offline tests assume sequence time == track time
  (`seqTimeToSourceTime` = identity). The general (non-identity) path is now **validated live** on a project
  whose host track is cut into **21 taus with `no-audio` spacers** (sequence time ≠ track time), and a
  count-changing clean rolled up with **drift 0**. Remaining untested sub-case: a sequence that *reorders*
  (not just trims / spacers) its source.
- **Shared source across sequences → all affected sequences rebuilt (handled).** A source ref's alignment
  is *shared*: if the same recording backs more than one sequence (one source ref referenced by the
  original edited track *and* a second single-track sequence), `setTrackWords` now re-renders **every**
  `SequenceScene` reading that ref, and the CLI fans a `rebuildSequenceAlignment` out to **every** sequence
  containing an edited track — so the correction propagates consistently and no sibling is left stale.
  Verified live (edit propagates to the sibling sequence; unrelated sequences untouched; drift 0)
  and `test/multi-sequence-shared-source.test.ts`.
- **Split midpoint is naive.** A 1:N split subdivides the span **proportional to display length**, not by
  audio. Enough for order + rough placement; `tile.py` is what actually re-times split words later.
- **Paragraph break at a speaker boundary is synthetic.** A break *inside* a speaker's run rides in that
  word's `trailing`; a break *at* a speaker change is dropped in T3 (`distributeToTracks`: the last word
  of a turn keeps the spacing its track already had) and **regenerated by the rollup** (T5 re-inserts
  `\n` at every speaker change). Don't try to carry it through. Until 2026-12-18 nothing dropped it,
  so a project a transcript was put back into before then has these breaks on its tracks; they show
  as a paragraph break inside a sentence once the other speaker's word there is gone. The lint rule
  `track-speaker-change-break` finds them and `lint --fix --rule track-speaker-change-break` takes
  them off the tracks (the sequence text does not change; a plain `--fix` leaves them).
- **Tokenizer parity (break #8).** `tokenizeWithTrailing` must fold the same standalone-punctuation tokens
  (`...`, `+`, lone `—`) the STT export folds, or the diff misaligns. Keep it in sync with
  `pairTextWithAlignment`.
- **`MAX_WORD_DURATION` (2.0s) clamp.** `clampWordEnds` (`lib/load-heals.ts`) caps a word at 2s, unless a clip would lose or gain the word by it. A merge of two
  *artificially long* fixture words can exceed 2s, get clamped, and shrink off a dominated word —
  surfacing it. Real transcript words are sub-second so a 2-word merge (~0.7s) never clamps; **keep
  fixtures realistic** or you'll chase a phantom.
- **Energies-present assumption.** With `mediaRef.audio.energies` the dedup is energy-based
  (text-independent — a text edit can't flip a winner). Without them it falls back to **word duration**,
  which a merge *can* perturb. Real projects carry energies; the short-word fixture keeps the duration
  fallback stable too.
- **Globally anchor-less is out of scope.** A transform with no dense shared subsequence (a rewrite) has
  no anchors to bound its change cells — rejected from the markdown path as "rewrite, not a clean." Real
  cleans stay 85%+ anchored. (A *local* anchor-less run between anchors is fine — see `redistribute`.)
- **`redistribute` leans on timing; positional N:N does not.** An equal-length anchor-less run is zipped
  by position (text-only). An unequal one is distributed across the source span **proportional to display
  length** — a midpoint approximation, same naivety as split. On the real corpus this never fired
  (redistribute=0 on both drift-free episodes), so it's untested against a real unequal in-scope rewrite; if one ever
  appears, that's the case to validate the distribution heuristic (or reach for finer per-word timing).

## Status — low level built + tested (offline + real episodes)

T2/T3/T4 are **built and proven offline** (no Descript). `test/clean-into-descript.test.ts` runs the
whole low-level loop — dump combined markdown → "clean" it → `liftCleanToSTT` (T2) →
`distributeToTracks` (T3) → `setTrackWords` ×track (T4) → `rebuildSequenceAlignment` (T5) → assert
`combined″ == combined′` + drift 0 + dominated word preserved (T6) — across **13 scenarios**: 1:1
correction · punct+caps · merge (N→1) · split (1→N) · **N:N positional corrections** · **N:M redistribute**
· paragraph break · mixed clean · PutGet · idempotency · a deletion recorded in `deletions` + applied
through the round-trip · a cross-speaker merge throws.

On top of that, **real `/transcript-clean` episodes** (`test/clean-into-descript/real-episodes.test.ts`,
fixtures in `test/fixtures/`) test the actual hypothesis on historical data — see that directory's
`README.md`. Tier 1 (drift-free in-scope cleans, two episodes) is the bar: **every cleaned word lifts back
from plain text alone** (`redistribute=0, inserts=0`, 100% mapped).

```bash
npx vitest run test/clean-into-descript.test.ts test/clean-into-descript/real-episodes.test.ts
dvc pull   # real-episode dump tiers need the per-word STT (DVC); markdown tiers run without it
just typecheck                                     # tsc --noEmit, both projects
```

## To finish

**Done** — the driver, the gates, and a live acceptance all landed:

- ✅ **High-level CLI** `replace-sequence-transcript <project> <combined-clean.md> [--sequence <name>] [--dry-run]
  [--allow-discourse] [--max-deletions N]` (`cli/replace-sequence-transcript.ts`, wired into `just
  descript`). Loads live → **rolls the combined up first** (so the "before" it diffs matches
  `dump --sequence`'s output; skipping this mis-reads the ~1.4% native-vs-rollup gap as edits) → T2 lift →
  gate → T3 distribute → T4 `setTrackWords` ×track → T5 rollup → T6 drift → PutGet → save (live) or
  `--dry-run`.
- ✅ **Pre-flight reject gate** `preflightGate` (`lib/clean-into-descript.ts`, 6 unit tests): refuse on any
  insert (0:N, no audio) or a deletion flood (discourse-repair leaked in); warn on redistribute.
- ✅ **Delta-aware drift gate** (in the CLI): gates on drift the edit *introduces*, not absolute drift —
  pre-existing inconsistencies in a hand-edited master are preserved (and warned), not blocked. Refuses
  only on *new* drift, keyed by scene+tau.
- ✅ **`validateDrift` majority-overlap fix** (`lib/validate-drift.ts`): a word whose audio straddles a
  mid-word tau cut is assigned to the tau it *mostly* overlaps, by the shared rule in `lib/word-slice.ts` (was strict
  end-containment). This is a
  read-only counting fix — **no tau or alignment is mutated** — that zeroed one episode's 2 false-positive
  drifts at the root.
- ✅ **Live acceptance** on real projects (clones, masters untouched): one with 23 merges (C++,
  AS/400, …), identity time, drift 0, PutGet exact; another with 1 merge (Corecursive),
  **non-identity time** (a 21-tau host track with spacers), drift 0, PutGet exact. Both committed live and
  visually verified (transcript clean, only filler-word underlines).
- ✅ **Multi-sequence shared source** — `setTrackWords` re-renders every `SequenceScene` on the edited ref
  and the CLI rebuilds every sequence containing an edited track, so a clean propagates to all sequences
  built on that recording. Verified live + `test/multi-sequence-shared-source.test.ts`.
- ✅ **Canonical 4-layer model docs** — the model (raw file → track → sequence → composition, with the
  shared source alignment as the edit target) is written down once in `document-format.md`, diagrammed in
  `resolved-project-diagram.md`, and linked from the other docs + the code (`types.ts`, `CLAUDE.md`).
- ✅ **Anchor-density reject** (`preflightGate`) — a transform whose `equal` (anchored) fraction falls
  below a floor (default 50%; real cleans sit ~99%) is refused as "a rewrite, not a clean" — Myers has no
  dense shared subsequence to align to. Tunable with `--min-anchor`; skipped on tiny inputs. Tests in
  `clean-into-descript-gate.test.ts`; real cleans stay well above the floor.
- ✅ **Speaker-constrained lift** (thread #1, *lift half*) — when the clean carries `> speaker:` blocks,
  `liftCleanToSTT` partitions both sides by speaker (via `lib/script.ts`) and diffs each stream on its
  own. Myers stays a plain string differ; the constraint is the partition around it. A repeated word can
  only pair inside its own speaker (disambiguation), and a cross-speaker move (reassignment OR a source
  word mis-tagged near crosstalk) becomes a `LiftResult.skipped` degradation that KEEPS the original word
  (output == input → zero new drift) instead of a silent mis-route — the CLI prints skips as a review
  list. Label-less input takes the original flat path (back-compat). 4 pure tests in
  `clean-into-descript-speaker.test.ts`.
- ✅ **Speaker-format dump + one unified `dump` command** (thread #1, *dump half*) — `descript dump`
  now dumps a composition (`--comp`), a sequence's combined source transcript (`--sequence`, rolled up
  from tracks), or a track (`--track`), all through the same `scriptToMarkdown` `> speaker:` renderer
  with names from `voiceMap`. `replace-sequence-transcript` inverts `voiceMap` into a name→id resolver
  and passes it to the lift, so a `> Host:` clean routes back onto the right stream. `dump → lift`
  identity round-trip test in `dump-transcript-roundtrip.test.ts`; the old `dump-transcript` command is
  gone (folded into `dump --sequence`).
- ✅ **Retired the old setWord importer** (full cutover) — `clean-import-edits.ts`, the `import` /
  `update-track` subcommands, and the `setWord` / `setTrackTranscript` primitives are gone; the two
  surviving diff primitives live in `lib/text/transcript-diff.ts`. `setTrackWords` is the sole track-STT
  edit.
- ✅ **Live acceptance of the speaker format** — fresh clone of a full episode → `dump --sequence` (`> speaker:`)
  → 34 glossary-style edits (corrections + merges + splits, applied by an LLM subagent) →
  `replace-sequence-transcript`: `equal=27725 corr=10 merge=5 split=12`, redistribute=0, inserts=0,
  **drift=0, PutGet ✅ exact** (label-aware), no skips (all within-speaker). Saved live to the clone.
  Thread #1 is fully closed — speaker format works end to end.

**Open threads** (ordered):

1. **Harden the Myers cell classification (property tests).** Add **repeated-word** (does the diff anchor
   the right instance?) and **shared-prefix** (`core` / `Corecursive`) targeted property tests. Real
   episode diffs already pass end to end; the anchor-density reject now guards the rewrite case.
