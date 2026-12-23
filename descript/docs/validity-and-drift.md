# Validity, Drift, and the Alignment-Text Invariant

> What the app checks, when, and what it skips is written up from the current build in
> [document-format.md → What the app checks](document-format.md#what-the-app-checks), and
> `lib/app-validate.ts` is that check. File and line numbers below are from an older build
> (`chunk-5007`), which also trusted `validity.isAlignmentValid`; the current one does not read it.

This document explains how Descript decides whether a project is "valid" — specifically, whether `validity.isAlignmentValid` is true — and what triggers the drift underline UI. Understanding this is essential before mutating any field touched by the alignment-text pairing.

Companion doc: [ui-data-mapping.md](ui-data-mapping.md). Fields are catalogued in [document-format.md](document-format.md). Time math is in [coordinate-system.md](coordinate-system.md).

## The invariant

For every audio-bearing tau in every scene (composition tau, sequence transcript tau, per-track transcript tau, per-track sequence-scene tau):

> **The tau's `text.string` must pair word-for-word with the alignment words from `mediaRef.voiceover.metadata.alignment` whose `startTime` falls inside `[audioSegment.offset, audioSegment.offset + audioSegment.duration]`.**

If even one tau anywhere violates this, Descript's `checkAlignmentValidity` returns false and the entire document's `isAlignmentValid` flips to false. The UI then renders drift underlines on every clip in the affected scene/comp.

## The pairing function (`lJ`)

In Descript's deobfuscated frontend (a local extraction under `reference/deobfuscated/`, gitignored and not in the repo) at `chunk-5007/80399.js:432` (also `chunk-5007/69140.js`), the function `lJ(subAlignment, text)` walks the tau's text tokens against the sub-alignment words in lockstep:

```js
export function lJ(e, t, n = false) {  // (subAlignment, text) → wordRanges or undefined
  // For each alignment word (in slice order):
  //   if next text token doesn't normalize-match the alignment word → "Word mismatch"
  //   if text runs out before alignment slice does → "Not enough words in str"
  //   if text has more tokens than alignment slice → "Too many words in str"
  // On any failure: returns undefined
  // On success: returns [wordRanges, wordRangesWithPunc]
}
```

If `lJ` returns undefined for any tau:
- That tau's cached `getTauData(tauId).hasInvalidAlignment` becomes true (at `chunk-5007/69140.js:222`'s cached selector via `_Z`)
- `checkAlignmentValidity(doc)` (at `chunk-5007/63782.js:680` and the import-path version at `63782-document-parser.js:1136`) iterates all scenes and returns false the moment it sees any `hasInvalidAlignment: true`
- The doc's `validity.isAlignmentValid` is set to false on save (`computeValidity`, `63782-document-parser.js:1123`)

## What gets compared

The "sub-alignment" for a tau is computed by `computeSubAlignment` (`chunk-5007/69140.js:111` → `WA` → `VA` → `d3` at `chunk-5007/80399.js:333`) — a **50%-occupancy time-window slice** of the raw alignment array. A word is kept when at least half its duration falls inside `[offset, offset+duration]`, and asymmetric `<` vs `<=` thresholds at the boundaries ensure a word straddling adjacent slices appears in exactly one. Our `sliceFormattedWords`, `resolvedAlignmentForTrack`, and `activeWordsInRange` (`lib/text/resolve-formatted-words.ts`, `lib/active-words.ts`) mirror this rule. **Strict containment is wrong** — boundary words straddling tau cuts get dropped from text on both sides while `lJ` keeps them via occupancy, which produced layer-1/3 drift on continuer/silence splits.

That means our cross-talk dedup must already have been applied to the array stored in `mediaRef.voiceover.metadata.alignment` for the combined ref. If the array claims words that aren't in the tau text (or vice versa), drift fires.

### The check is per-layer — word counts diverge across layers by design

`lJ` runs **separately on each scene** against **that scene's own mediaRef alignment**. It never compares a per-track scene against the combined sequence, or the combined sequence against a composition. So the invariant is local to one (scene, tau) pair.

This matters because **word counts at different layers do not match each other**, and aren't supposed to:

- **Per-track alignment** (`Guest.voiceover.metadata.alignment`) — every word that was transcribed from that one recording, including words spoken while the other speaker was also talking ("crosstalk").
- **Combined sequence alignment** (`Guest and Host.voiceover.metadata.alignment`) — the per-track arrays merged together with **crosstalk dedup** applied: when both speakers had words at the same time, only the floor-holder's word survives. Words that "exist" on a track but were dominated by the other speaker simply aren't in the combined array.
- **Composition** — references the combined sequence's alignment via time slices; same word set as the combined.

So if Host was speaking and Guest briefly said "hey" overlapping, Guest's "hey" lives in `Guest`'s per-track alignment but is absent from the combined and from any composition. Guest's per-track scene's transcript shows "hey"; the combined sequence and the script don't.

Practical consequence: when an edit (silence, retake, continuer removal) deletes audio from a per-track scene, *those words may already be gone from the combined/composition view because of dedup*. The cascade still has to consider the per-track edit, but the visible word count change at the combined/composition layer can be smaller than (or zero compared to) the per-track word count change. Don't treat "track word count == combined word count" as an invariant — it's only equal when there was no crosstalk in the affected range.

When debugging drift errors, always note which scene the error is on (per-track / combined / composition) — that tells you which alignment array is being checked, which tells you which side of the invariant is wrong.

## Parallel structures that must stay aligned

For a sequence and any composition referencing it, mutating one of these without consistent updates to the others breaks the invariant:

| Field | What it holds | When it must be regenerated |
|---|---|---|
| `combinedRef.voiceover.metadata.alignment` | merged combined word array (all speakers, post-dedup) | when any per-track alignment changes word *shape* or *count* (not just endTimes) |
| `combinedRef.voiceover.metadata.alignmentSource` | contiguous `{offset, duration, sceneId, tauId}` time intervals partitioning combined time by owning track tau (RLE runs of word ownership, boundaries at word-gap midpoints) | whenever `(1)` changes. **NOT advisory and NOT auto-regenerated** — "Shorten word gaps" reverse-attribution (`854634` `xk`) binary-searches it and passes sceneId/tauId straight to `getTrackData` with no validation; a wrong-schema or stale entry throws `"no track for id"` (whole-editor crash when the comp carries `features.shorten_word_gaps`). We previously wrote a made-up `{index, offset: 0, mediaRefId}` shape here on the belief Descript regenerated it; that belief was false and caused the 122 roundtrip-lab crash (root-caused 2026-07-10). Built by `buildAlignmentSource` in `lib/store/sequence-alignment.ts`. |
| combined `Transcript.timeline.superTau.taus[*].text.string` | rendered display text of the entire combined sequence | whenever `(1)` changes — must be `renderFormattedWords` of the same merged source array |
| every `Composition.timeline.superTau.taus[*].text.string` referencing the combined ref | display text per comp tau | whenever the alignment slice over the tau's range changes — render directly from the slice via `renderFormattedWords(sliceFormattedWords(merged, offset, duration))`. **Never re-pair against the existing tau text** (e.g. via `formattedWordsForTau`) — that preserves the old word count and trips `lJ` |
| per-track `mediaRef.voiceover.metadata.alignment` | raw per-track word array | rare — typically only for repairs (e.g. clamping degenerate endTimes from STT) |
| per-track `Transcript.timeline.superTau.taus[*].text.string` | rendered display text for that track | only if the per-track alignment word *shape* changed. Pure endTime edits don't require resync. |

## A track scene can have many audio-bearing taus — replaceTau must respect their boundaries

Operations that split a track around regions to remove (silence trim, retake removal, continuer removal) think of the track as one continuous timeline. But `sequenceScenes[i].timeline.superTau.taus` may already contain multiple audio-bearing taus from prior edits — e.g., a Descript-side silence trim leaves `[audio, spacer, audio]`.

The `replaceTau` / `carveText` path (`lib/store/carve.ts`) can only fill in text for new taus whose `[offset, offset+duration]` falls **inside the original tau's range**. If you take `taus[0]` as a stand-in for the whole track and produce a new tau spanning `[0, late_continuer_end]` that crosses past `taus[0]`'s end, `carveText` slices `containerWords` to `taus[0]`'s range, can't fill the rest, and the resulting tau has fewer text words than the per-track alignment slice — **layer-1 drift**.

Rule: any operation that splits track audio must iterate over each audio-bearing tau in the scene and produce one `replaceTau` per containing tau, scoped to that tau's range. Continuers / silences / retakes that fall in pre-existing spacer taus are dropped (already removed). See `descript/lib/remove-continuers-edits.ts` for the canonical pattern.

## Safe mutations

These never violate the invariant on their own:

- **Clamping word `endTime`** (our load-time `clampWordEnds`, `lib/load-heals.ts`). Word count and content are unchanged, and a word whose clip would change by it is left as long as it was, so all paired text still matches. Validated by running `pairTextWithAlignment` on per-track transcripts after clamp — passes 100%.
- **Adding/removing a track tau** that splits an existing tau into two with concatenated text. The `rebuildSequenceAlignment` that must follow it in the batch keeps the sequence and the comp text in sync.
- **Setting `audioSegment.duration` smaller** (subtractive). Range shrinks; if old text still pairs against the smaller slice (because the original text was a prefix of the words), the clip's text is carved to the words it still holds.

## Unsafe mutations (require parallel-structure update)

- **Replacing `combinedRef.voiceover.metadata.alignment` with a different word count.** All four parallel structures must be rewritten from a single source array.
- **Adding/removing words from per-track alignment.** Per-track transcript text must be re-rendered AND the combined sequence rebuilt as above.
- **Changing word `startTime` past the next word's startTime.** Alignment must remain monotonic — `lJ`'s sequential walk will desynchronize.

## Worked example: `rebuildSequenceAlignment`

The current implementation at `rebuildSequenceAlignment` in `descript/lib/store/handlers/sequence.ts` is the canonical example of an unsafe mutation done correctly. It:

1. Re-merges per-track formatted words via `formattedWordsForSequence` (cross-talk dedup baked in)
2. Writes the resulting array to `combinedRef.voiceover.metadata.alignment`
3. Builds `alignmentSource` (Descript-schema `{offset, duration, sceneId, tauId}` intervals via `lib/store/alignment-source.ts`) and writes it
4. Renders `combinedText = renderFormattedWords(merged)` and writes to the combined transcript's tau
5. For each comp tau referencing the sequence: `text = renderFormattedWords(sliceFormattedWords(merged, offset, duration))` — no re-pair
6. Calls `invalidateAlignment(doc)` so Descript recomputes validity on next read

After this, the lint round-trip passes with no `--force` and the UI shows no drift.

## Where to look in the deobfuscated code

| Concept | File:line |
|---|---|
| `lJ` pairing function | `chunk-5007/80399.js:432`, `chunk-5007/69140.js` (cached selector at `:222`, called by `_Z` at `:129`) |
| `computeSubAlignment` (slice) | `chunk-5007/69140.js:111` |
| `checkAlignmentValidity` | `chunk-5007/63782.js:680`, `63782-document-parser.js:1136` |
| `computeValidity` and `updateValidity` | `63782-document-parser.js:1110`, `:1123` |
| Auto-correction when `hasInvalidAlignment` | `chunk-5007/66594.js:228` (function `le`), `chunk-5007/deobfuscated.js:105287` |
| `alignmentSource` consumer (multicam) | `chunk-5007/93688.js:4246` (`zr` binary search) |
| `alignmentSource` consumer (Shorten word gaps reverse-attribution) | chunk `854634` (`Ge`/`xk`) → `getTrackData` (chunk 8298, throws `"no track for id"`) |
| `alignmentSource` regeneration on invalid sceneId/tauId | `chunk-5007/58349.js:362` — **narrow**: fires only for entries that HAVE the native schema with dangling ids; never repairs a wrong-schema array |

## How to detect drift (and why `--force` is a trap)

The app's own check, ported, is `appWouldReject` (`lib/app-validate.ts`). It runs in the save gate (`lintForSave`, on problems the loaded document did not have) and before a project is imported. `validateDocumentDeep` (`lib/transport/validate-project-lib.ts`) is older and narrower. It runs automatically:

- During `createBackup` / `store.load` (fetch-time, against the server's current doc)
- During `store.save` (post-edit, before pushing commits to Descript)
- During `replayCommits` (after applying CRDT commits in `lib/transport/projects.ts`)

Its drift detector pairs text with raw alignment slices, in **track scenes only**: a clean result says nothing about compositions, transcripts or pinned layers.

There is also `lib/validate-drift.ts` (`validateDrift(project)`), which re-derives expected text from our deduped `formattedWords` rather than the raw alignment array. It is useful as a development tool for catching cascade bugs in tests, but **over-reports drift on Descript-set state** on projects last rolled up by our older merge (before 2026-10-25 it differed from Descript's; the roll-up is now the app's own — docs/app-rollup.md). It runs at save as a *consistency warning*, not a blocker. Expect non-zero counts on freshly-loaded projects that Descript itself considers valid.

`descript lint` runs the `tau-text-drift` rule (`lib/lint/rules/tau-text-drift.ts`) on every clip the app checks (`lib/checked-clips.ts`): compositions, transcripts, track scenes, pinned layers and restorable scenes, struck clips included. It is close to `lJ` but not a copy: it takes the same 50% occupancy slice (`lib/word-slice.ts`) without the app's tolerance of one audio sample at a clip's edge and without its exception for a tagged sound, and it compares words by `normalizeWord`, which keeps only unaccented letters, digits, `_` and `'`, where the app keeps accented letters and emoji and splits Chinese and Japanese by character. The exact port is `textProblem` (`lib/app-clips.ts`), which `appWouldReject` runs; where the two disagree, that one is what the app does. Use this to sweep an existing project for drift without round-tripping through Descript's UI. The rule also runs in the test suite (`test/lint-tau-text-drift.test.ts`, plus a "no new tau-text-drift after applyEdits" check in `test/remove-continuers-edits.test.ts`) — regressions get caught in CI.

Other lint rules (`alignment-word-overlong`, `tau-overhang`, `alignment-suspect-gap`, `anchor-location-fractional`) catch *causes* of drift; `tau-text-drift` catches drift itself.

### The second axis: consistency is not completeness

Everything above — the invariant, `lJ`, `tau-text-drift`, Descript's own
`isAlignmentValid` — compares **text against alignment inside one layer**. That
check cannot see a sequence whose alignment is *missing words the tracks
actually carry*, because the transcript text was rendered from that same
alignment. Both sides come from one source, so they agree, and every drift
check passes. The document is internally coherent and externally wrong.

That is exactly what happened on one episode (2026-07): ~20 draft lines placed
against words present in the tracks and in the transcript but absent from the
stored combined alignment, with a clean `tau-text-drift`, a clean Descript UI,
and no drift underline anywhere. Measured on a lab project the gap was 43
words; on that episode, 4.5%.

So there are two independent axes, and both are needed:

| axis | rule | compares |
|---|---|---|
| consistency (within a layer) | `tau-text-drift` | tau `text.string` ↔ its alignment slice |
| pairability | `seq-text-unpairable` | whether the combined text pairs with the combined alignment *at all* — when it doesn't, `resolveProject` falls back to a track roll-up and every reader silently gets derived data |
| **completeness (across layers)** | **`seq-stored-vs-rebuilt`** | **stored combined alignment ↔ a fresh roll-up from the tracks** |

The completeness axis is the one nothing checked before, and it is the only one
that can catch a sequence built by a derivation other than the canonical
`rebuildSequenceFromTracks`. A clean `tau-text-drift` is **not** evidence of a
healthy sequence.

Related trap: `validity.isAlignmentValid === false` says nothing either way. Every edit of ours
sets it (`invalidateAlignment()`) so the document does not claim what we have not checked. It is not
a defect signal, and it is not protection: the current app throws on a drifted document whatever the
flag says.

### `--force` skips validation

`--force` is accepted by `descript edit`, `descript lint`, and the underlying `store.load` / `store.save` / `createBackup`. With it:

- Validation errors are logged as `WARN (--force): N validation errors skipped` and the operation proceeds.
- Subsequent edits base their carving on now-broken state, so corruption compounds.

**Almost always the wrong move.** Use it only when you've already proven the drift is benign (e.g., a Descript-side server quirk that re-fetching around resolves) or you're explicitly working *around* a known broken state to capture a debug snapshot. For a normal "this won't save" path, investigate root cause — the drift is telling you something is wrong upstream of the save, and that something will keep getting worse.

## Reference: how to verify locally

A `lJ` round-trip check on the combined alignment of a project (a scratch script, recreate as needed) is short: it builds `merged = formattedWordsForSequence(...)`, renders text, and verifies token count after `normalizeWord` equals `merged.length`. If the round-trip is clean, any tau whose text was rendered from a slice of `merged` will pair cleanly with the corresponding alignment slice.

The same check works for per-track transcripts — useful to confirm a per-track mutation didn't break the invariant.
