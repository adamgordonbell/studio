# The Coordinate System

How time works across the three levels of a Descript project, and how every operation uses it.

Read with it: [places-and-addresses.md](places-and-addresses.md) for naming a moment so that it survives an edit, and [validity-and-drift.md](validity-and-drift.md) before changing a field that pairs a clip's text with its words.

## Three clocks

A Descript project has three nested timelines. Each has its own clock:

| Clock | What it measures | Where it lives |
|-------|------------------|----------------|
| **Track time** | Position in the original recording | `AlignmentWord.startTime`, track `audioSegment.offset` |
| **Sequence time** | Position in the combined multi-track timeline | `seq.formattedWords[].startTime`, combined-ref `audioSegment.offset` |
| **Composition time** | Position in the edited output | Computed by walking composition taus |

**Say which clock: track, sequence or composition.** Much of the code calls track time `src`, `source` or `raw`. "Source" is also relative: every container maps its own clock to the clock its clips point into, and `coordinate-clock.ts` calls that the source. For a composition that is sequence time, for a track it is track time.

**A conversion that fails is an answer.** The instant is in a spacer, or in cut material. Never put the other clock's value in its place (`seqToTrack(..) ?? seqT`). On an unedited recording the two are equal, so it looks right in every test, and it is minutes off once spreads have been applied (185 s on one long interview).

### The clocks are types

`lib/clock-types.ts` gives each clock its own number type, used by the server, the lint rules and the FST client alike:

| Type | Clock | Made with |
|------|-------|-----------|
| `TrackT` | track time | `asTrack(n)` |
| `SeqT` | sequence time | `asSeq(n)` |
| `CompT` | composition time | `asComp(n)` |
| `RefT` | a clip's own clock, whichever of sequence or track its media ref runs on (`SeqT \| TrackT`) | `asRef(n)` |

A bare number becomes a time only through one of the `as*` markers, at the place where the clock is known (reading a label file, a request body). Lint holds that to the files listed as `CLOCK_EDGES` in `eslint.config.ts` (`studio/mint-clock`), and a cast to a clock to the two clock modules (`studio/cast-clock`). Everywhere else a time moves along its clock with `plus`, `earlier`, `later` and `between`, and to another clock through a converter: `clipOut`/`clipSrc` for a clip and where it starts, `outOf`/`srcOf` for a laid-out piece (`lib/coordinate-clock.ts`), the same two on `pieceIn(clip)` for a clip in the editor's view (`lib/fst/layout.ts`). From there the compiler carries it: the sequence↔track conversions in `lib/audio/track-clock.ts` take and return typed times, labels and energy envelopes are `TrackT`, lifted labels `SeqT`, the spread planner `SeqT`, the FST edit requests each name theirs (redact: track, restore and lane range: sequence, fold range: composition, cut: the clip's clock). A length that is kept or passed on says whose seconds it counts: `RecDur`, seconds of a recording (a clip's `duration`, a layer's `offsetFromBaseTime`), or `PlayDur`, seconds as heard (a silence's length, a pad, a limit on what is worth a cut, any length the user reads). They differ on a clip whose speed is not 1, and `playedLen`/`recordedLen` are the way across. A plain number is taken as either; one kind is not taken for the other, and `npm run check:clocks` says so where the two meet in arithmetic.

**A lint finding's span** (`srcStart`/`srcEnd` in `Issue.data`) is not on one clock across the rules, so it travels with a `spanClock` tag (`lib/lint/finding-span.ts`):

- `"track"`: `tau-filler`, `tau-cut-sound` (and the retired `tau-energy-cut`, whose stored ignores and resolved rows still carry track spans). The span is on `speaker`'s own track and never moves.
- `"seq"`: every other spanned rule. The span is on the clip's ref clock and shifts for everything after an inserted spacer.

Rules build the pair with `trackSpan(..)` / `seqSpan(..)`; readers that act on it use `trackSpanOf` / `seqSpanOf`, which refuse a span on the other clock. Stored entries (ignores, the resolved log) keep only rule + span, so `spanClockOfRule(rule)` answers for them, and `durableSpans(entry)` in `lib/fst/finding-id.ts` gives an entry's place on the track clocks — the only place that survives edits. A recorded sequence time is stale after any upstream spacer; use it only when there is nothing else.

Where one thing needs two clocks, it carries both rather than converting on the fly at the point of use: a `tau-filler` row has its track span plus `seqStart/seqEnd` (what a cut takes); a redact offer (`mutes[]`, or a track-clock row's own span) has its track span plus `seq` / `spanSeq` (where it plays on the sequence, which is what the A/B preview's shared window needs).

**What carries a type**, so that using it on the wrong clock does not compile:

| Thing | Type |
|-------|------|
| A word's `startTime`/`endTime` (`FormattedWord<C>`) | `TrackT` on a track, `SeqT` on a sequence, `RefT` in a composition |
| A clip's `audioSegment.offset` | `TrackT` on a track, `RefT` in a composition |
| A laid-out clip (`TrackSeg` / `CompSeg`, `ViewSegment`) | plays at `SeqT` / `CompT`; its source is `TrackT` / `RefT` |
| The editor's playheads (`headC` / `srcHead`) and the times under its pointer | `CompT` / `SeqT` |
| Sequence → composition conversions (`seqToCompMapper`) | take `SeqT`, return `CompT` |
| Edit specs (`lib/fst/edits.ts`) and the FST client's edit commands | the clock each one takes |
| A stored finding's span (`FindingId`, ignores, the resolved log) | `RefT`, read through `spanClockOfRule` |
| A history lane's bands / its track anchor (`AppliedLane.bands` / `.src`) | `RefT` / `TrackT` |
| A lint row as the FST client reads it (`LintRowLike`) | `CompT`, `RefT`, `SeqT`, `TrackT` per field |

The mixes that must not compile are listed in `test/clock-types.test.ts`. Types only check assignment and arguments; comparing or subtracting two clocks still compiles, and an `as*` marker is an unchecked claim. `npm run check:clocks` (`cli/clock-audit.ts`, run on commit) reads the program's types and fails on an operation mixing two clocks, a marker put on a value already typed on another clock, and a marker that adds nothing; `--all` also lists every place a clip-clock time is narrowed and every boundary marker. It sees only typed operands, so a typed time against a bare number passes. Two tests cover the rest by behaviour. `clock-shift-invariance.test.ts` (lint) and `edit-shift-invariance.test.ts` (edit builders, every batch step, history revert) lay one recording out with the clocks pulled apart, including a layout where the two speakers' track clocks disagree with each other, and require the same result as the plain layout. A new rule, batch step or edit builder belongs in one of them.

The FST client has its own tsconfig: `npm run check:client` (also run on commit).

Track time is ground truth. It comes from STT alignment and never changes. Sequence time is derived by laying out each track's taus end-to-end. Composition time is derived by laying out the composition's taus end-to-end.

Three *clocks* is the right count for time, but note the track clock is shared by **two objects** in [the four layers](document-format.md): the raw-file `MediaRef` (layer 1, which holds the alignment) and the `SequenceScene` track (layer 2, whose taus cite track time). And the raw alignment itself is **shared across sequences** — so a track-time edit propagates to every sequence built on that recording.

## The data model

Everything is built from **taus** -- atomic timeline clips:

```
Tau {
  text: "Hello, world."          // formatted display text
  audioSegment: {
    mediaRefId: "abc123"         // which recording to play
    offset: 13.0                 // where in that recording (track time)
    duration: 4.7                // how long to play
    speed: 1.0                   // playback rate
  }
}
```

A **spacer** is a tau with duration but no `mediaRefId`. It takes up time in the timeline but produces no audio.

Taus are laid out sequentially. Each tau's **position** is the sum of rendered durations of all preceding taus. This is what creates the mapping between track time and the timeline's own clock.

### Containers

Three container types hold taus, each at a different level:

**Track** (SequenceScene): One speaker's recording. Taus reference the speaker's source mediaRef. One tau per unedited track; splits and spacers appear after edits.

**Sequence**: Multiple tracks merged into a combined timeline. Has a combined mediaRef that mixes all tracks. Each track's taus define where that speaker's content sits in the sequence.

**Composition**: The edited output. Taus reference the combined sequence mediaRef (or per-track mediaRefs for duplicate-audio tracks). This is what the user exports.

## FormattedWord

The bridge between alignment data and display text:

```typescript
interface FormattedWord {
  bare: string;           // from alignment: "hello"
  formatted: string;      // from tau text: "Hello,"
  startTime: number;      // clock depends on which level
  endTime: number;
  speaker?: { speakerId: string };
  trailing: string;       // whitespace after: " ", "\n", ""
}
```

Each level computes its own `formattedWords[]`. The times on those words match the `audioSegment.offset` values at that level, so slicing words by `[offset, offset + duration]` always works directly.

## How each level is built

### Track level (track time)

`formattedWordsForTrack(taus, alignment)`:

1. Filter alignment to words covered by audio taus (skip spacer gaps)
2. For each audio tau, slice alignment words to `[offset, offset + duration]`
3. Pair each tau's text tokens against the sliced alignment words (strict 1:1 lockstep)
4. Output: `FormattedWord[]` in **track time**

This is the ground floor. Every word has exact timestamps from STT, paired with the tau's formatted text.

### Sequence level (sequence time)

`formattedWordsForSequence(tracks)`:

1. Take each track's `formattedWords` (track time)
2. **Remap** each to sequence time using that track's taus (see formula below)
3. **Merge** all tracks via the roll-up (`sequenceRollup`, `lib/text/app-rollup.ts`) -- interleave by time, insert `\n` at speaker changes, and **drop dominated words** (see "Cross-speaker dedup and replay" below)

Output: `FormattedWord[]` in **sequence time**, with all speakers interleaved. **This is fewer words than the sum of the per-track word counts** — the merge discards the quieter word wherever both mics caught the same instant.

### Composition level (sequence time)

`formattedWordsForComposition(taus, sequenceWordsById)`:

1. For each composition tau, look up pre-computed words by `mediaRefId`
2. Slice to `[offset, offset + duration)` (half-open interval)
3. Re-pair the sliced words against the composition tau's text (composition has its own formatting)
4. Concatenate across taus

Output: `FormattedWord[]` in **sequence time** (since composition taus reference sequence-level words).

> **What a draft is matched against** is the sequence's own word list, split by speaker (`routeWords`, `lib/build/route-words.ts`): the word list of the layer the clips will cite. A word that is on a track but not in the sequence cannot be placed, and a draft line written from such words fails loudly. Matching the raw track words would place it, over an instant the sequence gives to the other speaker.

### The remapping formula

For a word at track time `S` in an audio tau with cumulative position `P`, audio offset `O`, and playback speed:

```
sequenceTime = P + (S - O) / speed
```

**Common case** -- one unedited tau at offset=0, position=0, speed=1:

```
sequenceTime = 0 + (S - 0) / 1 = S
```

Identity. Track time = sequence time. This is true for simultaneous co-timed recordings (both speakers recorded together, both tracks start at 0).

**When it diverges:**

- **Non-simultaneous tracks**: Track B starts with a 5s spacer, then audio at offset=0. Position=5, so track time 0 maps to sequence time 5.
- **Edited tracks**: Remove-continuers inserts spacers replacing excised content. If the replacement spacer has the same duration as the removed range, the mapping stays identity. If not, it diverges.
- **Speed changes**: A tau at 2x speed renders in half the source duration. Track time advances twice as fast as sequence time within that tau.

The system detects the identity case — a co-timed track whose audio was never moved — and skips allocation. Identity requires **all** of: no spacer taus, no speed changes, and source-*contiguous* audio clips (each clip's `srcStart` equals the previous clip's `srcEnd`). Equivalently: every clip plays at its own track time. A track's clips play back to back from 0, so a first clip taken from partway into the recording plays at 0, as the app places it: **not** identity. "No spacer taus" alone is NOT sufficient: a track edited by pure cuts (adjacent audio clips, no spacer between, whose source ranges skip the removed material) has no spacers yet is not identity — its post-cut words sit at a sequence time earlier than their track time and must be remapped.

The transform lives in one place, `lib/coordinate-clock.ts`: one walk (`layout`), read as `trackSlots`/`trackSegs`/`trackTauStarts` and `compSlots`/`compSegs`/`tauCompStarts`, and asked through `clip`/`toSource`/`toOutput`. New code uses it and never writes the arithmetic again: the copies that did dropped the `/speed`.

What can be asked of a timeline is a closed list, all in that module, and `test/clock-laws.test.ts` states what is true of each for every clip list:

| Operation | Function | Answer |
|---|---|---|
| lay out | `trackPlaces` / `compPlaces` (`trackSegs` / `compSegs`: only what plays) | where each clip stands |
| at | `toSource`, `segAt` | what plays at an instant |
| preimage | `toOutput` | every place an instant of a recording is heard |
| restrict | `clip` | a window, as a timeline of its own |
| compose | `compose` | one timeline played through another |
| image | `seqSpanToTrack`, `stretchToComp` | the part of a span that plays, first to last |
| nearest | `toCompClamped` | where to land for an instant that does not play |

Spans are half-open: an instant on a cut belongs to the clip that starts there (`holds`), with one allowance for float noise (`SAME`, 1 µs). Three callers have another rule, and each says why where it is: a point on a timeline up to a millisecond before a cut is still the clip that ends there (`segAt`), a word starting that close belongs to the clip cut at it (`playsInstant`), and the fold lane draws a time on a cut at the end of the clip before it (`compToX`). Starts are not rounded: rounding each to 1 µs adds up over hundreds of clips to more than the noise it removes, and moves stored words.

**A struck composition clip takes no time.** What follows a struck clip (`isBlocked`) starts where the struck clip would have. Two things say so. In a live test on 2026-09-27, striking one word on a project clone made the app's audio export shorter by exactly that word's length (8:18.6 against 8:19.4; `lib/patch-word-edits.ts`). And our port of the app's own clip code gives a struck clip a played length of 0 (`AppClip`, `lib/app-clips.ts`). So a length added up over a composition's clips is `playsFor`, not `renderedDuration`, which is what the clip would play. A struck or sped clip on a TRACK is unproven: no document we have holds one. There we keep the old arithmetic (it holds its time: `STRUCK_ON`, `lib/coordinate-clock.ts`), and nothing reports such a clip. See "One clock" in [app-rollup.md](app-rollup.md).

## What flows between levels

**Formatting does NOT flow up.** Each level pairs from its own tau text. A composition can format "Hello world" as "Hello, world." while the track has "hello world". Multiple compositions can format the same sequence differently.

**What flows up:** which words are active (track spacers kill words), timing (remapped per level), and speaker identity.

## Cross-speaker dedup and replay

Two different things happen where the levels meet, and "overlap" is the wrong word for both. They live on **different axes** — one collapses real simultaneity, the other duplicates audio in time — and conflating them has repeatedly caused confusion.

```mermaid
flowchart TB
  subgraph SRC["① track time"]
    A["Track A · Host"]:::trk
    B["Track B · Guest"]:::trk
  end
  M{{"cross-speaker dedup<br/>louder word wins · quieter is dominated"}}:::ded
  subgraph SEQ["② sequence time"]
    C["Combined sequence<br/>(fewer words than A + B)"]:::seq
  end
  subgraph COMP["③ composition time"]
    D["Composition · 1-D timeline<br/>one audio source at a time"]:::comp
  end

  A --> M
  B --> M
  M --> C
  C -->|"slice + replay possible"| D

  classDef trk  fill:#dbe7ff,stroke:#3b6fd4,color:#10243f,stroke-width:2px
  classDef seq  fill:#ffe6c7,stroke:#d98a1f,color:#3d2600,stroke-width:2px
  classDef comp fill:#ecdcff,stroke:#8a5cd4,color:#2a1550,stroke-width:2px
  classDef ded  fill:#e3e3e8,stroke:#6b6b78,color:#1e1e28,stroke-width:2px
```

Dedup is the gray hexagon at track→sequence (the only place real simultaneity collapses). Sequence→composition is a pure slice — replay is the *only* "overlap" there, and it's along the time axis, not stacking.

### track → sequence: cross-speaker dedup (the count gotcha)

When both mics catch the **same instant** (both people talking at once, or one mic bleeding the other), each track carries its own word over that span. The merge keeps only the **louder** word and discards the quieter one. The discarded word is a **dominated word**: it still lives on its own track (track time), but it is **absent from the combined sequence**. This is the roll-up's pick (`lib/text/app-rollup.ts`), run by `rebuildSequenceFromTracks`.

**The consequence that keeps catching us out:**

> The combined sequence word count is **NOT** the sum of the per-track word counts. It is **less**, by exactly the number of dominated words. On one long two-speaker interview, ~1,056 words (3.7%) are dominated — so `sum(per-track) ≈ 28,000` but `combined ≈ 26,944`.

So any check of the form "per-track totals should add up to the combined total" is **wrong by design** and will fail on every real two-mic episode. Words in cross-talk regions do not roll up one-to-one; they roll up *minus the dominated ones*. When you need a word that's in a cross-talk region and it's "missing" from the combined sequence, look for it on its own **track** — it's a dominated word, not a lost one.

This is also why a redact can't be patched word by word: silencing a track removes a dedup *competitor*, which can **surface** the other speaker's previously-dominated word in that span. So the span is re-merged (`rebuildSequenceFromTracks`) — but **only the span**: a rebuild re-merges just the regions whose track words changed in the batch (grown so no overlap cluster is split) and keeps the stored words elsewhere (`spliceRebuild`), moved along when the batch put time in or took it out (`onTodaysClock`). Inside a span, a word the batch did not change, beside the same neighbour as before, keeps its stored spacing, so an edit and its undo give back the stored text byte for byte even where it differs from what a full rebuild writes. The merge is the port of the app's roll-up (`lib/text/app-rollup.ts`) on our inputs (docs/app-rollup.md), which differs from the pairwise "louder word wins" above: it walks both tracks with 0.25 s placeholders in the gaps, prefers a real word over a placeholder and a non-filler over a filler, then the louder, lets the previous speaker hold the floor, and skips every word that starts before a pick ends. `full: true` re-derives everything (project creation, recovery, the `seq-stored-vs-rebuilt` fix).

### sequence → composition: duplicated playback (replay)

This is **not** dedup and **not** overlap. The composition is a **1-D timeline**: its taus are laid end-to-end, and **exactly one piece of audio plays at any instant**. Two taus can never sound at the same composition-time moment — the data model has no layering dimension for audio (this is structural, not a UI restriction).

What *can* happen: two **consecutive** taus cite **overlapping ranges of the same sequence** (e.g. tau1 = combined `[10s,15s]`, tau2 = combined `[14s,20s]`). Played back-to-back, the `[14s,15s]` audio is heard **twice, in sequence** — *duplicated playback / replay*, never simultaneity. Only our draft→sequence matcher creates this; `reconcileOverlaps` (build Step B, `lib/build/overlap.ts`) drops/trims/flags it. A hand-edited Descript project never has it.

### Why the distinction matters

- Real simultaneity is resolved **once**, at track→sequence (dedup). The sequence is a single mixed waveform; the composition never re-resolves two-things-at-once.
- The composition's "overlap" is replay along the time axis — a build artifact, handled separately, and **above** the layer most transcript work touches.
- Anything operating at the track↔sequence layer (e.g. a transcript-correction importer) deals with **dedup only**, never replay.

## How the coordinate system is used

Operations return `Edit[]` describing what should change. `applyEdits()` uses the coordinate system to handle text derivation, splitting, and cascade. The coordinate system functions below are called by `applyEdits()`, not by operations directly.

### Splitting taus (carveText)

When a `replaceTau` edit splits a tau into pieces, `applyEdits()` calls `carveText` to preserve text:

1. Pair the tau's text with the words of what it plays, so each word has a time
2. For each new piece, take the words in the piece's own span
3. Write each as the tau had it, or as what it plays has it where the piece reaches past the tau

What a cut keeps, separators and all: [text-and-rollup-laws.md](text-and-rollup-laws.md).

### Track edits and the rebuild

A `replaceTau` on a track clip changes what the sequence says, so the batch must have a `rebuildSequenceAlignment` after it for every sequence that contains the track (`rebuildsForTracks`, `lib/track-sequences.ts`). Without one, `applyEdits()` refuses the batch. The rebuild writes the sequence's words, its transcript and the text of every composition and layer that plays it, from the words the tracks now play.

### Trim silence (word snapping)

Silence detection produces cut/keep regions in **rendered time** (position within the virtual audio stitched from all taus). These are converted to **mediaRef-offset space** before snapping:

```
offsetTime = audioSegment.offset + (renderedTime - renderStart)
```

For combined-ref taus, this is sequence time. For per-track-ref taus, this is track time. The `WordTimingMap` routes each mediaRefId to the matching coordinate system (`seq.formattedWords` or `track.formattedWords`), so keeps and words are always comparable.

Word snapping ensures cuts don't split words: if a boundary straddles a word, snap backward (for start) or forward (for end) to include the full word.

**Pads across a clip boundary.** Each cut keeps a front pad (0.35 s) after the sound before it and a back pad (0.15 s) before the sound after it. Where one silence spans a clip boundary (a cut the build made), each pad stays on the clip that holds the sound it adjoins, and the cut slides, at the same length, to make up what that clip can't hold from the other side (`placeCut` in `lib/audio/trim-silence.ts`). Otherwise a pad reaching across the boundary would leave a scrap of the other clip as a clip of its own with no words between two cuts. For the same reason, the word clamp that re-bases pads on word edges counts only the words a clip plays, never one just past its end in source that the composition cut.

**A kept word is never trimmed.** Silent means under a bar set by the speech within 8 s, so words said quietly beside loud ones can be under it. A silent region with words of its clips in it is planned as the silences between them (`silencesBetweenWords`), each its own row, and none where what is left is not worth a cut.

### Drift validation

Every clip's text is held to the words its media has in the clip's span, on that media's clock: the sequence's for a clip of a sequence, the recording's for a clip of a track (`textProblems`, `lib/checked-clips.ts`). It does not compare a track with the sequence: the merge leaves words out by design.

Which check to trust for what: [validity-and-drift.md](validity-and-drift.md#which-check-sees-what).

### Script conversion (toMappedSegments)

Converts composition taus into speaker-labeled segments for export:

1. Slice `comp.formattedWords` to each tau's time range
2. Resolve speaker from the words' `speaker.speakerId`
3. Split overlapping taus at word boundaries using `w.startTime`

### Remove continuers

Edits at the track level, like the spreads, `redact-bleeds` and the mute of a filler. Detection uses `TrackWord {startTime, endTime, text}` mapped from `track.formattedWords` at the bridge (`remove-continuers-edits.ts`). The detection logic (`groupIntoUtterances`, `getFloorHolderByEnergy`, energy burst detection) operates on the narrow structural type, decoupled from both `AlignmentWord` and `FormattedWord`.

### Clean transcript (diffStrikethrough)

Compares struck markdown (`apply-strikes`) against `formattedWords` to determine which words to delete:

1. Slice `formattedWords` to the tau's time range
2. Map struck words to their `startTime`/`endTime` boundaries
3. Create new TauSpecs with precise timing from the surviving words

## Per-track vs combined-sequence references

Composition taus normally reference the **combined sequence mediaRef**. But when duplicate-audio tracks are detected (same recording, different cameras), composition taus use **per-track mediaRefs** instead for clean single-speaker resolution.

The exception fires only when every track is the same recording. **A two-speaker podcast does not use per-track refs**: its tracks have different words. The rule, and how to see which refs a project uses: [document-format.md → The four layers](document-format.md#the-four-layers).

This creates a coordinate subtlety: combined-ref taus have offsets in sequence time, but per-track-ref taus have offsets in track time. The word lookup must use the right coordinate:

- Combined ref tau -> slice `seq.formattedWords` (sequence time)
- Per-track ref tau -> slice `track.formattedWords` (track time)

`resolveProject` builds the `sequenceWordsById` map to handle both cases, keying each mediaRefId to the appropriate `formattedWords` array.

## Track names and media ref ids

A recording track is identified two ways, and both are strings at runtime. `lib/id-types.ts` gives each its own type so one cannot be passed for the other:

- **`TrackName`** — the speaker's display name from the voice map, lowercased (`"host"`, `"guest"`). It keys the scene clocks (`sceneClocks`), label files (`readTrackLabels`), per-track energy (`TrackEnergy.name`), filler labelings, review marks and history lanes (`AppliedLane.track`, `src.track`). It originates in `trackMeta` (`lib/audio/resolve-energy.ts`) and `trackSpeakerName` (`lib/fst/edits.ts`).
- **`TrackRefId`** — a track's own media ref id, `ResolvedTrack.mediaRef.id`. It is what `trackMediaRefId` holds in the redact / restore / silence-range specs, the `setTrackWords` edit, the FST route bodies and the client's `refTrackIds`.
- **`SeqRefId`** — a sequence's combined media ref id, `ResolvedSequence.mediaRef.id`. It is what `rebuildSequenceAlignment`, `adjustSequenceDuration` and `stretchCompReferences` take.

Both ref kinds are given their type in `resolveProject` (`lib/resolve-project.ts`): a sequence scene's media is a track ref, a ref with `audio.trackSceneIds` is a sequence ref. A composition clip's `audioSegment.mediaRefId` can be either (see the per-track exception above), so it stays a plain `string`, as do `MediaRef.id` and `mediaRefById`. The `as*` markers are for strings read from a request, a fixture or the raw document. Code that reads the tracks' audio or words under a clip asks `citedRefs` (`lib/audio/cited-ref.ts`), which says which kind the ref is, which tracks may be read, and how clip time maps to each of them.

A finding's `speaker` and an edit spec's `speaker` stay `string`: a crosstalk finding's speaker is `"both"`, and an edit spec also accepts a lane name.

## Answering "what happens when?"

The coordinate system lets you answer timing questions at any level:

**"What word is playing at composition time T?"**
Walk composition taus to find which tau contains T. Compute the offset within that tau. Look up `comp.formattedWords` where `startTime` falls in range.

**"What's the source recording timestamp for a composition word?"**
The word's `startTime` in `comp.formattedWords` is on its clip's own clock: for a clip that cites a sequence, sequence time. To get track time from that, find the sequence track tau containing that time and reverse the remap: `sourceTime = O + (seqTime - P) * speed`.

**"If I delete words 5-10 from a track, what happens to the composition?"**
The track edit creates a spacer replacing those words, and the rebuild after it takes them out of the sequence and out of the text of every clip that plays it. `resolveProject` recomputes all `formattedWords`.

**"Which speaker is talking at time T in the composition?"**
Slice `comp.formattedWords` to time T. The word's `speaker.speakerId` resolves to a voice name via `voiceMap`.

## Constraints from the app

- **Every edit checks the whole document.** One broken composition, also one nobody is editing, blocks every edit in the project ([document-format.md → When it runs](document-format.md#when-it-runs)).
- **Two components at one spot need rising `sortTiebreaker`s** (two markers from headings in a row). `applyEdits` gives them (`lib/store/anchors.ts`).

## Summary

Track time is the ground truth from STT. Sequence time is track time remapped through track taus. Composition time is sequence time remapped through composition taus. `FormattedWord` arrays are pre-computed at each level with times matching that level's clock. Every operation slices these arrays by `[offset, duration]` to get exactly the words it needs, with formatting and timing already resolved. The remap formula (`P + (S - O) / speed`) is the single transform between levels.
