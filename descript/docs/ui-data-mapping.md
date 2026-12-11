# Descript UI ↔ Data Mapping

Where each thing the Descript app shows actually lives in the document, so we can verify behaviour from screenshots and write tooling against the right field.

Reference docs:
- [coordinate-system.md](coordinate-system.md) — the three time clocks (source / sequence / composition)
- [document-format.md](document-format.md) — top-level doc shape
- [resolved-project-diagram.md](resolved-project-diagram.md) — the `ResolvedProject` view

## Three levels, three views

A project surfaces at three levels in the UI — but that "three levels" is a **UI simplification of the four data objects** in [the four layers](document-format.md). The UI's single "Track" collapses two of them: the shared **raw file** (layer 1) and the per-sequence **cut** (layer 2).

| UI label                       | Data object(s) | Layer | Data field with words shown |
|--------------------------------|-------------------------|-------|----------------------------|
| **Track** (row inside Sequence view) — *raw file part* | source `MediaRef` (no `audio.trackSceneIds`) | **1 — raw file** (shared across sequences; alignment is the **edit target** of `setTrackWords`) | source `mediaRef.voiceover.metadata.alignment` |
| **Track** (row inside Sequence view) — *cut part* | `SequenceScene` (on-disk `type: "sequence"`) | **2 — cut / arrangement** (copied per sequence) | per-track `transcript` taus over ranges of the raw file |
| **Sequence** (project timeline)      | combined `MediaRef` (with `audio.trackSceneIds`) + its `Transcript` | **3 — sequence** | combined `mediaRef.voiceover.metadata.alignment` (separate from the per-track transcripts shown in the rows) |
| **Composition** (an edit)            | `Composition`           | **4 — composition** | renders from the *combined sequence* alignment via comp tau text |

The UI's "Track" row is really **layer 1 + layer 2 fused**: one shared raw file plus one per-sequence cut over it. Splitting them matters because edits land on layer 1 (shared, propagates to every sequence) while the arrangement you see is layer 2 (local to this sequence). See [the four layers](document-format.md) for why.

Sequence view shows tracks. Composition view shows the edit. They share the project but read from different fields.

---

## Project sidebar — the full inventory at a glance

![Project sidebar with Compositions, Sequences, and audio files](images/project-sidebar.png)

The sidebar groups all three levels:

- **Compositions** (top section) — every entry maps to a `Composition` in `doc.compositions[]`. Folder structure mirrors `doc.rootCompositionFolder`. Names need not be unique (the screenshot shows two compositions named `Don and Adam`).
- **Sequences** (under Files) — each entry is a combined `MediaRef` (one with `audio.trackSceneIds` set) plus its `Transcript`. The combined alignment lives in `mediaRef.voiceover.metadata.alignment` on the sequence's mediaRef.
- **Audio files** (also under Files, no group prefix) — each is a per-track `MediaRef` (raw source audio, e.g. `don_enhanced.speech100.wav`). These are referenced by the sequence's `audio.trackSceneIds` via the corresponding `SequenceScene`.

**What's not visible here:** tracks (the `SequenceScene` rows you see *inside* a sequence) don't appear in the sidebar. They exist as a pairing of `per-track mediaRef + per-track transcript` and only surface when a sequence is opened.

---

## Sequence view — what the rows actually show

![Sequence view with two speaker tracks](images/sequence-view-tracks.png)

- Title bar: `Don and Adam Sequence` — this is the **combined sequence**, backed by the combined `MediaRef` (with `audio.trackSceneIds` pointing at the two track scenes).
- Two rows: `Don` and `Adam` — these are the **tracks** (`SequenceScene` objects). Each row's audio file label (`don_enhanced.speech100.wav`) is the track's `mediaRef`.
- The per-word labels under each waveform (`Uh… All… to…`) are **per-track transcript words** — they come from that track's own `mediaRef.voiceover.metadata.alignment`, paired with the per-track transcript taus.

**The crucial subtlety:** the words rendered in each row are *not* from the combined-sequence alignment. They are each track's own transcript. So a "sequence view that looks correct" only tells you the per-track data is correct — it does **not** verify the combined-sequence alignment, which is a separate field.

### Why this matters

Compositions built from the sequence (whether via Descript's "Create composition from sequence" or via our `descript build`) read from the **combined-sequence alignment**, not from the per-track transcripts. If the combined alignment has gaps where per-track has speech, those gaps show up in the composition as long uncaptioned audio blobs — even though the sequence view looks fine.

Cross-reference checks:
- Sequence view looks right → per-track alignments are clean
- Composition view has long uncaptioned regions → combined-sequence alignment has a gap there
- See `lint` rule `alignment-suspect-gap` for the automated check

---

## Composition view — two panes, two levels

![Composition view: document text on top, sequence-level timeline on bottom](images/composition-view.png)

A composition has two panes, and each pane reads from a *different level* of the data model. This is the most important thing to internalise: **what you see in the timeline is one level deeper than what you see in the document.**

### Top pane — document/transcript

Speaker-grouped paragraphs of dialogue. The text here comes directly from each composition tau's `text.string` field, concatenated and grouped by speaker. This is **composition-level text** — exactly what gets exported and what the user edits.

- Data: `Composition.timeline.superTau.taus[].text.string`
- Edits to this text propagate via `replaceTau` (text only) — the underlying sequence/track stays untouched.

### Bottom pane — timeline / waveform

Tau blocks rendered against the underlying audio's word boundaries. The labels under each block (`If you wanna be six months behind, you`, `But right now the curve…`, `feels that way. If that cur`, …) are **not** the composition tau's own text — they are the words from the **sequence-level transcript** that the comp tau's audio range covers (or the **track-level transcript** if the comp references a per-track mediaRef directly).

- Data: comp tau's `audioSegment.{mediaRefId, offset, duration}` resolved against either the combined-sequence alignment or a per-track alignment, then sliced into per-tau windows.
- Composition-level text in the document and sequence-level word labels in the timeline can drift apart — that's how the "drift" validator catches mismatches between what the comp claims to say vs what the underlying recording actually contains.

### The thing to remember

> The UI shows multiple levels overlaid, and the level is often one deeper than the pane suggests.

| Pane | Data level | Field |
|------|-----------|-------|
| Composition document text (top) | composition | comp tau `text.string` |
| Composition timeline labels (bottom) | sequence (or per-track if no sequence) | mediaRef alignment, sliced by comp tau's `[offset, offset+duration]` |
| Sequence track row words (sequence view) | per-track | per-track mediaRef alignment + per-track transcript |
| Sequence row label (`Don`, `Adam`) | track | `SequenceScene.name` |

So if a comp tau looks "wrong" in Descript's UI, decide first which pane is wrong, then chase the corresponding data level — they're rarely the same.

---

## Track view (single track)

> _(screenshot pending)_

---

## Glossary cheatsheet

| Descript UI term | Code term | Notes |
|------------------|-----------|-------|
| Track (row in sequence) | `SequenceScene` | one per speaker's mic |
| Sequence | combined `MediaRef` + its `Transcript` | has `audio.trackSceneIds` |
| Composition | `Composition` | references combined sequence (or per-track refs in duplicate-audio cases) |
| Clip (block in timeline) | `Tau` | atomic timeline unit; has `audioSegment` with `offset`, `duration` |
| Spacer | `Tau` with no `mediaRefId` | takes up time, plays no audio |
| Word boundary (under a clip) | entry in `mediaRef.voiceover.metadata.alignment` | track-time `startTime`/`endTime` per word |
| Underline / squiggle (drift indicator) | `validity.isAlignmentValid: false` | tripped if any tau's `text.string` doesn't pair with its sub-alignment word-for-word — see [validity-and-drift.md](validity-and-drift.md) |

---

## Why the UI sometimes shows "everything underlined"

If you mutate the data model and Descript suddenly draws drift underlines across every clip (or marks a sequence as not-aligned), it's almost always because **a parallel structure that has to stay in lockstep with the alignment was left out of sync**. Each combined sequence has at least four parallel structures that must agree:

1. `combinedRef.voiceover.metadata.alignment` — word array (timing per word)
2. `combinedRef.voiceover.metadata.alignmentSource` — per-word origin index back to source track refs (advisory; auto-regenerated if invalid)
3. `combinedTranscript.timeline.superTau.taus[*].text.string` — display text of the combined transcript
4. every `Composition`'s `tau.text.string` for taus referencing the combined ref — Descript pairs each tau text against the alignment slice over `[offset, offset+duration]`

If you change (1), you must also rewrite (3) and (4) from the *same* word source. Otherwise the lockstep pairing fails and every affected tau is flagged invalid → doc-wide `isAlignmentValid: false` → underlines everywhere. See [validity-and-drift.md](validity-and-drift.md) for the exact pairing function and how to update consistently.

The reverse direction is safe: editing only word *endTimes* in `(1)` (e.g. our load-time clamp) doesn't change the word count or shape, so the parallel structures still line up — no sync required.
