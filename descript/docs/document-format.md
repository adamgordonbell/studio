# Descript Document Format

The internal structure of a Descript project's `document.json`. Reverse-engineered from backups, deobfuscated frontend code, and observation. Reference backups in `descript/test/fixtures/120/` (blank, simple, sequence stages).

Companion docs: [ui-data-mapping.md](ui-data-mapping.md) shows how each field surfaces in the UI; [validity-and-drift.md](validity-and-drift.md) lists the parallel structures that must stay byte-aligned (alignment array, alignmentSource, transcript tau text, comp tau text) and the consequences of breaking the invariant.

## The four layers

**This is the canonical model — everything else in the repo should reason in these terms and link here.** A project is four nested layers. Editing tools and drift checks all operate on them; get them straight before touching anything.

| # | Layer | Doc object | Holds | Key fact |
|---|-------|-----------|-------|----------|
| 1 | **Raw file** | a source `MediaRef` (`voiceover.metadata.alignment`; **no** `audio.trackSceneIds`) | the audio asset + its full STT **word list** (alignment) | **the alignment is the edit target** of `clean-into-descript` / `setTrackWords`, and it is **shared** — the same source ref is referenced by track objects in *every* sequence built on that recording. |
| 2 | **Track** (UI "track") | `SequenceScene` (`doc.sequenceScenes[]`, on-disk `type: "sequence"`) | a `timeline` of taus, each a **range of the raw file** (track time) | the **cut / arrangement** layer. Unedited track = **1 tau** over the whole file; an edited track = **many taus + `no-audio` spacer taus** (→ sequence time ≠ source time). Track objects are **duplicated per sequence**, even when they share one raw-file ref. |
| 3 | **Sequence** (UI "sequence") | a combined `Transcript` + its combined `MediaRef` (`audio.trackSceneIds` set) | the tracks grouped + an **interleaved combined alignment** | rebuilt from the tracks (energy-based overlap dedup). Compositions reference *this*. |
| 4 | **Composition** | `Composition` (`doc.compositions[]`) | taus referencing the **sequence's combined mediaRefId** (sequence time) | the editable arrangement. **Many compositions → one sequence.** |

**Sharing (the non-obvious part).** Layer 1 is shared; layer 2 is not. Verified live: creating a second sequence over the same recording makes a **new** `SequenceScene` (new id) whose taus point at the **same** source `MediaRef` as the original track. So the audio + alignment are shared; the arrangement is copied. Consequence: **a `setTrackWords` edit to a source ref's alignment propagates to every sequence built on that source** — the roll-up must rebuild all of them, or the un-rebuilt ones go stale (see [clean-into-descript.md](clean-into-descript.md) → *Known limits*).

**Composition-ref rule (and its one exception).** A composition tau must reference the **sequence's combined** mediaRefId, never a source ref — a source ref makes Descript render the clip "from file", bypassing the sequence. *Exception:* when **duplicate-audio tracks** are detected (same recording, multiple camera angles), per-track refs are used for clean single-speaker resolution. Detection requires **identical opening words across all tracks** (`findPrimaryTrack`, `lib/create-composition-edits.ts:111`); a two-speaker/two-mic recording never qualifies. To verify which ref a project actually uses, check a `report-assembly.json`'s `mediaRefId`s or run the `tau-pertrack-source` lint rule. That is the only case — stated here once so the scattered mentions ([architecture.md](architecture.md), [coordinate-system.md](coordinate-system.md), [ui-data-mapping.md](ui-data-mapping.md), `descript/CLAUDE.md`, `lib/types.ts`) can point here.

`clean-into-descript` edits **layer 1** (the source alignment) and rebuilds **layer 3** (the sequence); it does not touch layer 2 cuts or layer 4 comps — those re-resolve over the corrected words.

### Words carry their layer

A project's words exist at four layers, and the same moment of audio has different text at each. A recording's raw words are the speech-to-text output, unformatted. A track word is a track clip's text paired with those raw words; its `trailing` is that track's own spacing (a `"\n"` is a break in the track text, or the end of a clip). A sequence word's `trailing` comes from the combined text, which also has the speaker-change breaks the roll-up writes. A composition word is a composition clip's own text (the case, punctuation and corrections made in the edit) paired with the words its media ref serves. Code that takes words from one layer and uses them as another's has broken things before: a speaker-change break stored on a track word, and a partial rebuild that spliced track-derived words into stored sequence words. So each layer is its own type (`lib/text-layer.ts`, the text counterpart of the clock types in `lib/clock-types.ts`):

| Type | Layer | Where |
|---|---|---|
| `RawWord` | layer 1: a recording's alignment word (`AlignmentWord`), track time | `ResolvedTrack.alignment`, the input to `formattedWordsForTrack` and the roll-up |
| `TrackWord` | layer 2: a track's clips paired with its raw words, track time | `ResolvedTrack.formattedWords`, the `setTrackWords` payload |
| `TrackWord<SeqT>` | the same track words moved onto the sequence clock (`remapToSequenceTime`) — still track text | `trackWordsInSeqTime`, the roll-up's input |
| `SeqWord` | layer 3: the combined text, sequence time | `ResolvedSequence.formattedWords`, roll-up output, `spliceRebuild` |
| `RefWords` | track or sequence words, one array per media ref — whatever a composition clip cites | `ResolvedProject.sequenceWordsById` and the other by-ref maps |
| `CompWord` | layer 4: a composition clip's text paired with its ref's words, on the clip's clock (`RefT`) | `ResolvedComposition.formattedWords`, `compClipWords` |

Words get a layer where the document is read (`asRawWords` on a recording's alignment), and where they are first paired: `formattedWordsForTrack`, `sequenceWordsFromStored` and `compClipWords` (`lib/comp-words.ts`). They cross between layers only through named functions:

- **raw → track:** `formattedWordsForTrack`, over `pairTextWithAlignment`;
- **track → raw:** `trackWordsToRaw`, the alignment a `setTrackWords` edit writes back;
- **track → sequence:** the roll-up, `formattedWordsForSequence` / `sequenceRollup`;
- **sequence → track:** `seqWordToTrack` (in `distributeToTracks`). It maps times back to the track clock and leaves the speaker-change break behind;
- **track or sequence → composition:** `compClipWords` for one clip, `formattedWordsForComposition` for a whole composition;
- **track → one track clip:** `trackClipWords`, a track clip's text re-paired against its track's words (`trackClipWordsOrSlice` falls back to the track's words for the span). The silence lane's recorded text (`lib/fst/action-log.ts`) uses it.

Two of these have a fallback for text that has drifted from the words under it, and each is named so the stand-in shows where it happens: `rawStandIns` (raw words standing in for a clip's track words, bare text as the formatting) and `refWordsStandIn` (a ref's track or sequence words standing in for a composition clip's own; `compClipWordsOrStandIn` pairs or falls back).

Passing one layer's words where another's is declared is a compile error (`test/text-layer-types.test.ts` lists the mixes). The formatted layers are still plain `FormattedWord`s, so code that only reads bare words, times or speakers takes `FormattedWord` and does not care. Build a `setTrackWords` edit with `lib/recording-words.ts` (`setTrackWordsEdit`, or `carryRecordingWordsEdit` for another project's transcription), not a literal under `as Edit`: the edit replaces the recording's whole list, and the builders put back the words no clip plays, which a track's `formattedWords` leave out. The lint rules in `eslint-rules.ts` fail on a layer cast, on a mint outside the files that brand words, or on a `setTrackWords` literal. Two places serve composition and track timelines alike: the clip-text carve in `lib/store/apply-edits.ts` (`carveText`, `carveMediaText`) and anchor save and restore in `doc-helpers.ts`. Each is told the layer at the call (a `"comp"` or `"track"` tag on the carve source and on each anchor timeline) and pairs the clip with `compClipWords` or `trackClipWords` to match, so the type says which words it holds. No site is marked undecided, and The lint rules in `eslint-rules.ts` fail on a `text-layer: undecided` marker.

### Paragraph breaks

A paragraph break is a `"\n"` in a word's `trailing`. Where each layer's breaks come from:

- **Track:** the speaker's own paragraph breaks. They come from the transcription (the server's paragraphing: a break at a gap of 3 s or more, or after about 300 characters at a sentence end), and a clip's text ends its paragraph. A break where the other speaker comes in does not belong here (below).
- **Sequence:** the roll-up writes a break after every word whose next combined word has another speaker id, and otherwise copies up the track's own spacing after the word (`ourSeparator`, `lib/resolve-formatted-words.ts`).
- **Composition:** each clip's text comes from the sequence words it plays (`writeSequenceAlignment`, `compClipWords`), so its breaks are the sequence's, plus the clip's own end. A clip that plays a recording directly has every word the recording has in its span (`mediaWords`, `lib/store/clip-text.ts`), the ones its track no longer plays too: the app holds the text to the recording, not to the track. Pinned layers and restorable scenes follow the same rules.

**Speaker-change breaks belong to the sequence layer only.** The roll-up writes a `"\n"` after every sequence word that is followed by another speaker's word, whatever the tracks say. A `"\n"` on a track word that is not the last word of its clip is a real paragraph break inside that speaker's run. A track word should not carry a break where the next word in the sequence is the other speaker's. Such a break does nothing while that word follows. Once a cut removes the other speaker's word, it turns into a paragraph break in the middle of a sentence. Old cleans left these on tracks, and Descript's own transcription puts most of them there too. The lint rule `track-speaker-change-break` finds them. Its opt-in fix (`descript lint --fix --rule track-speaker-change-break`, a `setTrackTrailings` per track scene) turns each into a space and leaves the sequence text as it was. `descript revert --op lint:track-speaker-change-break` undoes it exactly. Nothing in the tools writes one back afterwards (`test/track-breaks-cases.ts`, run per fixture by `test/track-breaks-{ui-edit,120,116}.test.ts`). Re-transcribing a recording in Descript does bring them back.

**Our rule and the app's.** The Descript app joins its merge's output differently (`appJoinRule` in `lib/text/app-rollup.ts`, kept for comparison only). It groups the picked words into runs: consecutive steps of one clip with consecutive word positions. Then:

1. inside a run, it writes the clip's text between the words (so the track's own breaks are kept);
2. between runs, it writes a space if the run belongs to the same clip as the previous non-empty run (the run was interrupted: another track's silent placeholder won a step, or the merge skipped a word of the clip), and a `"\n"` for any other clip, on any track, with any speaker;
3. runs that kept no words are skipped.

Ours matches the app's text byte for byte on the words both merges keep, except in two cases. Both differences are deliberate, and `test/app-breaks.test.ts` pins them on the two app-written fixtures:

- **A clip change on one track.** The app breaks the paragraph; we write the clip's own spacing. A cut on a speaker's own track (a removed filler, a silence) lets the sentence run on instead of starting a paragraph mid-sentence. There is 1 on one fixture.
- **An interrupted run.** Where another track's placeholder wins a step between two words of one clip, the app writes a space and so drops the track's break there. We keep the track's `"\n"`: it is the speaker's own paragraph break, and the other track was silent. There are 9 on the other fixture.

**What makes the app rewrite the sequence text.** Any edit made in the app to a track of the sequence re-rolls that sequence's text by its rule: a cut, an ignore, or a moved clip. Edits to a composition do not, and neither does opening the project. The app never rewrites track text, except when it re-transcribes the recording or when a speaker is relabelled inside one track.

Observed on 2026-12-19, on a copy of a two-track episode, with track edits made in the app's sequence view:

- Deleting one word on one track rebuilt the **whole** sequence text, not the stretch around the edit. Breaks went from 900 to 1,360: the stored text had been missing about 450 breaks that its tracks carry. Word picks changed in 27 places across the episode (24 words dropped, 32 added). A paragraph break appeared at the cut, by the clip-change rule ("…four authors,\nAnd yeah…").
- The track text was untouched, except for the cut clip. That clip was split in two, and the first piece ends in a space (no break was written to the track). The other track stayed identical.
- Deleting a word on the other track, then cutting a word and moving it, rebuilt the whole text again (37 places; 57 words dropped, 38 added). The cut-and-moved clip became three pieces with offsets and durations off the 0.1 s grid (for example 1197.644 / 2.585).
- Our own full roll-up of the same tracks, against the app's stored text: the words differ in 6 places (5 words only the app's, 2 only ours), and the breaks in about 25 of ~1,350.
- Not determined: whether the rebuild happens at the edit or on switching back to the composition view (switching views usually forces it).

**Detect and reset.** The `seq-breaks-not-ours` lint (warn, CLI only) compares the stored separators with ours on the words both have, and reports the count and the first few places. `seq-stored-vs-rebuilt` compares words only. When the differences include the app's two departures from our rule, the message says the text "looks re-rolled by the Descript app". It counts breaks at clip changes on one track, track breaks dropped at interrupted runs, other separator differences, and word-pick differences. `descript edit reset-sequence-breaks <project> [--sequence <name>] [--range m:ss-m:ss]` sets those separators back to ours. It keeps the stored words exactly (no re-merge, unlike a rebuild) and changes the composition text citing them to match. `--dry-run` counts the changes by kind (break added, break removed, spacing) and by cause. It reports separately the word picks that differ from ours, which the reset leaves alone. The History row holds the old separators (each clip's own, where a composition plays the same words twice with different ones), so `revert` undoes it exactly (`test/reset-sequence-breaks.test.ts`). A separator the stored text no longer has (the words beside it changed, or it no longer holds the value the row expects) refuses the whole edit, naming the pair, and nothing is written.

**Resetting the word picks.** `descript edit reset-sequence-words <project> [--sequence <name>] [--range m:ss-m:ss]` sets the stored words to ours where the picks differ, and nothing else (`lib/sequence-words.ts`). A stretch is a run of differing words between two words both texts keep alike: the same word, times, formatting, speaker and flags (`attrs`, `tag`, `extra`). For each stretch the edit writes our words with their alignment entries, flags included. It also rebuilds the `alignmentSource` runs around them and re-renders each composition clip over the stretch. When a clip edge falls inside a stretch, both clips are re-rendered. The separators between kept words are left to `reset-sequence-breaks`. `--range` takes the stretches that start inside it. The edit holds every change as from → to (the stretches, the clips' texts and the `alignmentSource` block), so its inverse is the same edit swapped. A stretch, clip or block that no longer holds its `from` refuses the edit, naming the words, and nothing is written. `edit reset-sequence-words,reset-sequence-breaks` runs both, words first, with one History row each. Afterwards the stored text and alignment are our roll-up byte for byte, and undoing both rows gives the document back exactly, apart from `validity` (`test/reset-sequence-words.test.ts`, on three app-written fixtures). Neither row is an undo barrier, unlike a full rebuild, which re-picks every word and rewrites every composition clip.

**Word picks: our rule and the app's.** Our roll-up also differs from the app's in the energy that decides crosstalk picks: we place each track clip's energy at its true time, the app truncates it per clip, so on tracks cut off the 0.1 s grid the two pick differently. On the grid they are identical. Our rule has a version (`ROLLUP_VERSION`, now 3); `descript edit adopt-rollup` rebuilds a sequence's whole text under it and records it in the commit. Details, measurements and the version reader: `docs/app-rollup.md` "Energy" and "Versions".

**Coming back from Descript.** Composition edits in the app are safe. A track edit re-rolls the sequence text by the app's rule: a change to a track clip, adding, removing or reordering a track, re-transcribing a recording, or deleting or merging a speaker. Before anything applies changes (the editor on load, every applying command, and the report in `descript check`), the return gate compares the stored text with ours. If an app commit since ours explains the difference, the gate resets words then separators (the two resets above, as History rows). A difference under an older rule gets a notice naming `adopt-rollup`. Any other difference stops the work and lists the places, because only a bug in our tools would cause it. The table and the details are in `docs/fix-runs.md`, "Coming back from Descript".

## Top-level structure

```
DescriptDocument {
  documentVersion: string          // "137.0.0"
  projectId: UUID
  mediaLibrary: { mediaRefs }      // all media assets
  sequenceScenes: SequenceScene[]  // per-track scenes (after sequence creation)
  transcripts: Transcript[]        // per-track + combined
  compositions: Composition[]      // user-created edits
  voices: Voice[]                  // speaker identities
  rootMediaFileFolder              // mediaRef IDs + optional "Sequences" subfolder
  rootMediaFolder                  // transcript IDs
  rootSceneFolder                  // always empty in observed projects
  rootCompositionFolder            // composition IDs
  settings                         // { defaultFolders, automaticallyLevelClips, ... }
  isStoryboard: true
}
```

## Project lifecycle

Three stages observed from manual project creation (120-blank → 120-simple → 120-sequence):

| Stage | mediaRefs | transcripts | scenes | voices | compositions |
|-------|-----------|-------------|--------|--------|--------------|
| Blank | 0 | 0 | 0 | 0 | 1 (default empty) |
| Simple (media uploaded) | 2 source | 2 | 0 | 2 | 1 |
| Sequence (user creates) | 3 (2 source + 1 combined) | 3 | 2 | 2 | 1 |

Sequences are NOT auto-created on upload in Descript's UI. However, when we trigger transcription programmatically via the speech pipeline API, Descript's server auto-posts a `CREATE_SEQUENCE` commit.

## Media refs

Three types, distinguished by presence of `audio.trackSceneIds`:

### Source refs (per-file)

```
{
  id, assetKey, displayName, isBounced: false,
  isGlobalAsset: true,
  assetLocalId: UUID,             // links to uploaded asset (set by us at creation)
  assetJson: { ... },             // full metadata, filled by server via MEDIA_LIBRARY_ASSET_UPDATED
  audio: {
    duration, channelCount,
    trackSceneIds: null,           // absent — NOT a sequence ref
    defaultVoiceId: UUID,          // set by SET_AUDIO_REFERENCE_DEFAULT_SPEAKER_ID
    appliedDiarizationWizardResult, diarizationRequested, roomtoneRequested,
    energies: [...],               // waveform data (~8KB), computed client-side
  },
  voiceover: {                     // added by ADD_TRANSCRIPT_RECEIPT
    transcriptReceiptId: UUID,     // triggers transcription
    recognitionFailed, wasImportedForAlignment, wasRecordedInDescript,
    transcriptionType, transcriptionLanguage,
    regenerateRecognition, isReceiptProcessing,
    metadata: {
      voRefMetadataVersion: 1,
      assetJson: { url },
      alignment: AlignmentWord[],  // filled by TRANSCRIPTION_COMPLETED
      recognitionChunkBoundaries,
    },
  },
}
```

### Sequence refs (combined)

Created by `CREATE_SEQUENCE`. Compositions reference these, not source refs.

```
{
  id, assetKey, displayName, isBounced: false,
  // NO isGlobalAsset, NO assetGuid, NO top-level assetJson
  audio: {
    trackSceneIds: [sceneId1, sceneId2],  // the defining characteristic
    duration, localAssetKey,
    // NO channelCount, NO defaultVoiceId
  },
  voiceover: {
    transcriptReceiptId: null,            // null — transcribed via constituent tracks
    metadata: {
      alignment: [...],                   // merged from tracks
      alignmentSource: [...],             // NOT recognitionChunkBoundaries
    },
  },
}
```

**Identification**: `ref.audio?.trackSceneIds?.length > 0`

## Sequence scenes

One per track. Type is `"sequence"` (not `"sequenceScene"`). `rootSceneFolder.items` stays empty.

```
SequenceScene {
  id, name: "Guest", type: "sequence",
  includeTranscript: true,
  timeline: {
    superTau: { taus: [{ audioSegment: { mediaRefId: sourceRefId, offset: 0, duration } }] },
    noAudioTrack: { type: "noAudioTrack", components: [] },
  },
  effects: [], gain: 1, pan: 0, isMuted: false, isSoloed: false, suppressRoomtone: false,
}
```

## Transcripts

One per source track + one for combined sequence. Source transcripts created by `ADD_TRANSCRIPT_RECEIPT`, combined by `CREATE_SEQUENCE`. Tau text filled by `TRANSCRIPTION_COMPLETED`.

```
Transcript {
  id, name, type: "transcript",
  transcriptVoiceoverRefId: UUID,   // points to source or combined mediaRef
  timeline: { superTau: { taus: [{ audioSegment: { mediaRefId, offset: 0, duration } }] } },
  effects: [], gain: 1, pan: 0, isMuted: false, isSoloed: false, suppressRoomtone: false,
}
```

## Compositions

Default composition has 2 taus (one with 5ms audioSegment, one empty) plus a card boundary component. After sequence creation, gets rebound to the combined mediaRef.

```
Composition {
  id, name, type: "composition", isVideo: false,
  timeline: {
    superTau: { taus },
    noAudioTrack, pins, cues, cards,
    LEGACY_voiceoverMetadataTrack: { type: "voiceoverMetadataTrack", id: "temp:vo-meta-track", components: [] },
  },
  effects: [], gain: 1, pan: 0, suppressRoomtone: false,
}
```

## Pins (layers)

A clip laid *on top of* the script — B-roll, a caption block, a sound — is a **pin**: a scene of its own in `doc.pinScenes[]` (on-disk `type: "pin"`, the fifth scene type next to composition / transcript / sequence / restorable) plus a component on the composition's `timeline.pins` track that says where it starts. Read off two app-made projects ("neo shorts" 2057b1c2…, "neo shorts unused resources" 69a96c7d…, 2026-09-27) and the app's insert path (chunk-5007/57164.js `sU`):

```
doc.pinScenes[] = PinScene {
  id, type: "pin", name,
  videoMetadata?,                       // copied from the anchor composition (31526.js HG), even for an audio pin
  gain: 1, pan: 0, isMuted: false, isSoloed: false, effects: [], suppressRoomtone: false,
  timeline: { superTau: { taus }, noAudioTrack, LEGACY_voiceoverMetadataTrack, pins, cues, cards },
  headTransition?, tailTransition?, presetAnimations?   // visual pins only
}

composition.timeline.pins.components[] = {
  type: "sceneComponent",               // the app's `pinComponent` enum, encoded
  id, offsetFromBaseTime: 0, offsetFromAnchor: 0,
  tauAnchor: { tauId, location: 0 },    // where on the script the layer starts
  sortTiebreaker: 1, isBlocked: false, baseType: "trackComponent", shortName: "component",
  sceneId,                              // → the PinScene
  endAnchor?: { type: "endOfComposition" } | { type: "cardBoundary", cardBoundaryId }   // absent = the scene's own length
}
```

- The pin scene is **not registered in any folder** (98313.js `je` returns early for a pin), and the app-made compositions carry **no `timeline.layerOrder`** — the default stacking (pins above the script) applies.
- A pin's media type comes from its clip, not the scene: `ref.video && audioSegment.channels !== "audio"` → video, else audio (3566.js `WF`/`DK`). So **`audioSegment.channels: "audio"` is the audio-only clip of a video file** — how `patch-word` lays a donor word from the camera recording without its picture.
- Descript's alignment-validity walk (`ow`, 74064.js) iterates pin scenes too, so a pin clip's text is carved from the ref's alignment for its span (the app's sequence-as-pin path copies real taus the same way, 88023.js); the app's own default for a clip with no words is a single space.
- Component order on the pins track follows the same rule as cards/markers (component-order.ts); `addAudioPin` (apply-edits.ts) inserts then runs `restoreComponentOrder`.
- `tauAnchor.location` is a CHARACTER INDEX (an integer caret) into the anchor tau's `text.string`, not a time. `offsetFromBaseTime` is a signed seconds nudge from that caret's time. The app's own layers sit on word boundaries with nudges like -0.295 or 0.411, and carry `endAnchor: {type: "endOfComposition"}`. A music layer (a dropped WAV) differs from the shape above: no cues track, no `channels`, text `""`, positive `audioFades` and an optional `volume` effect. See [music-beds.md](music-beds.md).

## Taus

Atomic timeline unit. `text.attributes` must be an array (crashes if undefined).

```
Tau {
  id, text: { string, attributes: [] },
  audioSegment?: { mediaRefId, offset, duration, gain: 1, speed: 1, suppressAutoMerge: false, effects: [] },
  ignoreAlignment: false, isBlocked: false, isScriptClip: false,
}
```

### Splitting and trimming a clip

What the Descript app keeps of a clip it cuts up, read from its editor (module numbers; a file is under `reference/deobfuscated/chunk-5007/` unless a web bundle is named), and what we write (`keptByPieces`, `lib/clip-piece.ts`, applied by every `replaceTau`).

- **Every piece is the clip with a new span** (`IG`, module 19213 in `web-bundles/9937…`): the audio segment is copied whole, and `ignoreAlignment`, `isBlocked`, `isScriptClip` with it. So `channels`, speed and gain stay on every piece. Ours: the same.
- **A split takes the fades off the cut** (`dw`, module 32902, same bundle; called from `79346.js` and `20721.js`): the first half loses its fade-out, the second its fade-in, for `audioFades` and `videoFades` alike. Taking out a middle is two splits. Ours: the fade-in goes to the piece that starts the clip, the fade-out to the one that ends it. A cut that reaches a clip's edge takes that edge's fade with it, in the app because it splits there and drops the outer half, in ours because no piece holds the edge any more. So does a silence at the edge.
- **A trim keeps both fades**, the moved edge's too, at their full length (`UB`, `13901.js`, called from `57164.js` and `5054.js`). Ours: an edit that moves an edge says so (`trim` on `replaceTau`): `edit-comp` trim and set, the editor's edge drag, the overhang fix, and strikes, whose pieces run from first word to last. The History row records which it was, so undo and redo do the same.
- **Text**: the separator between two words stays with the first piece, and a piece with no words has the text `" "` (`tq`, `80399.js`). Joining puts the texts end to end, with a space between only where they would not pair without it (`5061.js`). Ours: [text-and-rollup-laws.md](text-and-rollup-laws.md).
- **Highlights stay on the words a piece keeps of the clip's start or end** (`IG` hands the clip's text to `tq`, `80399.js`, which takes the matching words off each end with their attributes, cropped by `uU`, `24375.js`; what lies between them is written anew with none). Each split leaves one end alone, so every piece of a split keeps its own; a trim of both edges in one step loses them. Ours: the same (`lib/text-attributes.ts`). Read from the code, not tried in the app.
- **Effects go to every piece**, all of them: the first half keeps the clip's, the second gets copies with new random ids (`dw`; `fd`, `30335.js`). Ours: the same, with ids seeded from the piece's id and the old effect's, so the editor and the server mint the same ones (`giveRepeatedEffectsNewIds`, `lib/store/handlers/clips.ts`). Never two effects with one id: older app builds refused every edit in the project, and our save gate still refuses the save.
- **Volume keyframes count on the recording's clock**, not from the clip's start: `24301.js` writes one at the clip's `offset` plus the time into the clip, and the renderer shifts them by the clip's `offset` (`34065.js`). So a trim moves none of them. Each piece, trimmed or split, has the curve **cropped to its span** (`hh`, module 19213; `jd` → `RM` → `EA`, `30335.js`): the keyframes outside go, one is put at an edge the curve is changing across, at the value it has there, and a curve flat over the whole piece is one keyframe at its edge. It plays the same uncropped, but the app's join of two clips puts their keyframes end to end (`Ts`, same file), which is only right for cropped ones. Only the `volume` effect is cropped; other effects are copied as they are. Ours: the same (`lib/clip-effects.ts`). The app crops to the clip less its fades, and to `duration / speed`; ours to the clip's whole span on the recording.
- **Undoing a cut or a silence** gives the clip its recorded effects back, one id and the whole curve (`lib/fst/rejoin.ts`). Pieces are joined only while each has what a cut leaves of the recorded curve: one whose volume was changed since stays a clip of its own.
- **Joining back**: the app merges two clips only when `ignoreAlignment`, `channels`, gain and speed agree (`5061.js`). Ours asks the same, and also that no fade crosses the seam (`mergeBlocker`, `lib/lint/rules/tau-contiguous-split.ts`).

## Voices

```
Voice { id: UUID, name: "Guest", color: "lime", type: "voice" }
```

Voice `id` is what alignment data references via `alignment[].speaker.speakerId`.

## Voiceover alignment

```
AlignmentWord { word, startTime, endTime, speaker: { speakerId: UUID, confidence: 0-1 } }
```

In `.debackup` files, alignment data may be in columnar sidecar files (`alignmentAssets/`) decoded by `mergeAlignmentAssets()`.

## CRDT commit history

Real Descript projects have 20-30+ commits. Our `generateCommits()` produces synthetic commits (4-7) that reconstruct the document — not the real history. Use `just descript history <id>` to inspect real commits.

### Typical ordering (observed from 120-sequence, 26 commits)

```
 0  Initial Commit                             full doc skeleton
 1  UPSERT_MEDIA_REFERENCES                    add raw file 1
 2  UPSERT_MEDIA_REFERENCES                    add raw file 2
 3  INSERT_MEDIA_REFERENCE_TO_RENDERED_LOCATION link to composition
 4  MEDIA_LIBRARY_ASSET_UPDATED                server fills in assetJson
 5  MEDIA_LIBRARY_ASSET_UPDATED
 6  ADD_TRANSCRIPT_RECEIPT                      creates transcript + voiceover receipt
 7  ADD_TRANSCRIPT_RECEIPT
 8  SET_ENERGIES_FOR_MEDIA_REFS                 waveform data (~8KB each)
11  ADD_SPEAKER                                 add voice
12  SET_AUDIO_REFERENCE_DEFAULT_SPEAKER_ID      assign voice to mediaRef
15  CREATE_SEQUENCE                             atomic: scenes + combined ref + transcript
16  TRANSCRIPTION_COMPLETED                     alignment data
```

Server-posted commits: `MEDIA_LIBRARY_ASSET_UPDATED`, `TRANSCRIPTION_COMPLETED`, `CREATE_SEQUENCE` (when triggered by speech pipeline).

## Transcription trigger

Transcription requires three REST API calls before the CRDT commit:

```
1. POST /users/me/transcript_receipt/pre_authorization
   { id, audio_filename, audio_duration, transcription_service: "automatic", drive_id }

2. POST /users/me/transcript_receipt
   { id, audio_filename, audio_duration, transcription_service: "automatic",
     drive_id, project_id, language: "en" }

3. POST /projects/{projectId}/speech_pipelines
   { receipt_id, audio_duration, audio_asset_id, audio_artifact_id, resampling_rate: 16000 }
   NOTE: Do NOT send audio_url — server resolves from asset/artifact IDs.
         Sending URLs (especially GCS signed URLs) causes 400 errors.
```

Then post `ADD_TRANSCRIPT_RECEIPT` CRDT commit to record the receipt in the document. Server asynchronously posts `TRANSCRIPTION_COMPLETED` with alignment data and may auto-post `CREATE_SEQUENCE`.

For retry: same three calls with `existing_transcript_receipt_id` on calls 1-2 and `retry: true` on call 3.

Live recording uses a different path (websocket to `transcription-api.descript.com`).

## .debackup format

ZIP containing: `document.json`, `project.json`, `commits.json` (synthetic), `backup.json`, optional `alignmentAssets/` and `assetJsons/` sidecars.

## What we've verified (2026-03-23)

| What | Status |
|------|--------|
| Blank project creation | Structurally identical to Descript's, opens in UI |
| Media ref addition via incremental CRDT edit | Asset linkage works via `assetLocalId` = upload `assetGuid` |
| Auto-transcription via speech pipeline API | Both tracks transcribe successfully |
| Server auto-creates sequence after transcription | Observed `CREATE_SEQUENCE` commit |

## Open questions

- **Speaker voice assignment via API**: Can we add voices and assign them to mediaRefs via CRDT commits?
- **Sequence auto-creation details**: Server posted `CREATE_SEQUENCE` with 1 scene (not 2). When does it create 1 vs 2?
- **Energies data**: Waveform visualization. Not critical — Descript computes client-side.
- **`assetJson` population**: Server fills via `MEDIA_LIBRARY_ASSET_UPDATED`. Our projects work without it.

## What the app checks

The app has one function that decides whether a document is valid, `Documents.validate`. It throws
`DocumentInvalidError` at the first problem it finds. `lib/app-validate.ts` is our port of it:
`appWouldReject(doc)` lists every reason the app would reject the document, and an empty list means
it would accept it.

Everything in this section was read in the web build 157.0.13 (document version 153.0.1), in
`reference/build-2026-12-18-157.0.13/pretty/5235.pretty.js`, and confirmed by running that build's own
code offline on our fixtures and on about sixty documents each broken in one way
(`test/app-validate-oracle.test.ts`), except where it says *inferred*. Numbers are webpack module ids
in that build. `deobfuscated/chunk-5007/` is an older build and differs, as noted below.

### When it runs

| Where | On a bad document |
|---|---|
| Opening a project | Logged as `[initial-invalid-document]`; the project still opens |
| Every edit in the editor | The edit is dropped (`[edit-document-…]` in the console, nothing on screen) |
| Merging another client's commits | The merge is refused |
| Encoding a whole document | Throws |

So a document with one bad clip opens and plays, and then every edit anywhere in the project is silently
dropped (confirmed in the real app). The document
is migrated to the current version before the first check. What a person sees for the merge and
encode cases is *inferred* from the code.

### The checks, in order (module 695141)

1. **Ids and references** (431629, over the declarations in 395486). Every id in the document is
   declared with a type, and so is every field that names one.
   - Two objects with the same id: `Multiple <type> objects with the same id`. This covers media,
     folders, compositions, transcripts, track, pinned-layer and restorable scenes, clips, markers,
     notes, pins, cards, card layers, preset animations, highlighters, voices, avatars and effect
     definitions. Objects that may share an id: effects, timelines, `superTau`s, component tracks,
     storyboard cues and their keyframes, link groups. (The older build refused shared effect ids.
     Our `doc-duplicate-effect-id` rule still does.)
   - A reference to nothing: `Missing <type> object with id`. That includes a clip's media, a marker's
     or card's clip, a word's speaker, a sequence's tracks, a highlight's highlighter, and a
     composition or media file that a folder lists.
   - A reference to an object of the wrong type: `Invalid reference type`.
   - Some references may dangle: `alignmentSource` entries, `filterToSpeakerId`, a translation's
     source, the media used to make generated media. A composition that no folder lists is fine.
2. **Storyboard documents** (`isStoryboard`; 161114, 990643).
   - Each composition that a folder lists and that has clips must have a card, and its first card must
     sit at the start of its first clip.
   - No card may hold the same avatar twice.
   - No pinned layer may be empty.
3. **Component order**, in compositions only (745745, 657115). The legacy voiceover track, the
   markers, the pins and the cards must each be in time order, with rising tiebreakers on a tie, or it
   throws `Components are in incorrect order`. Cues are not checked. A component whose text location
   is not a whole number counts as out of order.
4. **Text against alignment**, in every clip of every scene: compositions, transcripts, tracks,
   pinned layers and restorable scenes. One bad clip gives `Document has corrupt text/audio alignment
   data`, which does not say which clip.

It does not check media files, durations against the recording, overlaps, or whether a composition
agrees with its sequence.

### A clip's text (module 586347, `dA`)

A clip fails when its `text.string` is not, word for word, the words its media's
`voiceover.metadata.alignment` has between the clip's start and end. A clip is not checked when:

- `ignoreAlignment` is set;
- it is a freeze frame, or its media has no alignment array;
- it plays AI speech that is still being made, or is typed text waiting for speech;
- it has no alignment words and its text has no word characters.

These do **not** exempt a clip:

- `isBlocked` (Ignore): a struck clip is checked like any other, so we write its text by the same rule
  as a live one (`holdsRecordedText`, `lib/coordinate-clock.ts`).
- `isScriptClip`: the check does not read it.
- an alignment array that is empty: any words in the text are then too many.
- `channels: "video"`: such a clip has no alignment words, so any text on it fails.
- `validity.isAlignmentValid: false`. The older build threw only when the document claimed to be
  valid (`63782-document-parser.js:298`). This one does not read the claim, so `false` makes nothing
  safe. It only keeps the document from saying something untrue.

**Which words a clip holds** (645938 `d3`): a word cut by the clip's edge belongs to it when at least
half of the word is inside, and an exact half goes to the later clip. Times within one sample at
44.1 kHz are equal. A tagged entry (a sound, not a word) is never dropped at an edge.
`lib/word-slice.ts` is the rule we write text by; it has neither the tolerance nor the tag exception.

**When two words match** (878362): they are the same string, or they are the same once upper-cased
and stripped of punctuation, symbols and outer quotes. Letters with accents count as themselves,
unlike in our `normalizeWord`. So punctuation, case, spacing and paragraph breaks never matter, and
one word too many, too few or different always does. An alignment entry that is only punctuation
throws `No aligned word for word string` as soon as a clip's text reaches it. Text with Chinese or
Japanese characters is split a character at a time.

### How our checks compare

| Check | Against the app |
|---|---|
| `appWouldReject` (`lib/app-validate.ts`) | The port. It does not work out whether AI speech is current, so it never reports a clip playing generated speech; the app can. |
| `tau-text-drift` lint rule | Checks the same clips (`lib/checked-clips.ts`), struck clips and pinned layers included. Compares words without their accents. |
| `validateDocumentDeep` | Compares text in track scenes only. Stricter on blank clips: it counts a word the clip holds any part of, so it reports 18 clips of fixture 112, which the app accepts. |
| `validateDrift` | Checks the same clips. Compares composition clips with our own roll-up, not the stored alignment. |
| `doc-duplicate-effect-id` | Stricter: the current app accepts shared effect ids. |

The save gate (`lintForSave`) runs the port next to the lint rules, and blocks a save only on problems
the loaded document did not have. Importing a
project (`checkImport`) refuses any text problem and warns of the rest. The exact test tier runs the port
on every document `applyEdits` returns (`test/setup/app-accepts-edits.ts`); a test that breaks one on
purpose makes it inside `expectAppRejects` (`test/app-check.ts`).

### Common causes

- **An empty transcript with alignment**: a per-source transcript made before
  `TRANSCRIPTION_COMPLETED` filled in its text. If we write the alignment and leave the text empty,
  every word is missing.
- **Text the alignment does not have**, such as speaker names or labels.
- **Stale text**: the alignment changed and a clip's text did not, or the clip's edges moved.

## Validation rules

From `validate-project-lib.ts`:

| Rule | Consequence |
|------|-------------|
| `voiceover.metadata` must exist if `voiceover` exists | UI crash |
| `text.attributes` must be array | UI crash |
| SuperTau must have `taus.length > 0` | UI crash |
| `transcriptVoiceoverRefId` must reference existing mediaRef | Broken link |
| Non-sequence refs need `assetGuid` | Missing media |
| Every clip's text must be its alignment's words | `Document has corrupt text/audio alignment data` |
