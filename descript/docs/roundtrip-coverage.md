# Roundtrip Test Coverage

`just descript roundtrip` exports a project, imports it as a new project, re-exports, and diffs the two documents. Any differences reveal fields Descript's import pipeline rejected or rewrote.

## What's verified

Tested against all 303 projects in one account (2020–2026, document versions 73–136+), the `.debackup` fixtures, and all edit operations. Everything below roundtrips with zero diffs.

### Document structure
Compositions, sequenceScenes, transcripts, mediaRefs, voices — count, identity, and ordering.

### Field-level fidelity
- **Taus:** text content, `text.attributes` (formatting/speaker labels), `isScriptClip`, `ignoreAlignment`
- **AudioSegments:** mediaRefId, offset, duration, speed, gain, effects, videoFades, audioFades
- **Effects:** type, isDisabled, keyframes (full payload, not just count)
- **Scene-level:** gain, pan, isMuted, isSoloed, videoMetadata (width, height, framerate)
- **Timeline components:** cards, pins, cues, noAudioTrack — type, id, tauAnchors, card boundary layers
- **SuperTau:** gain, pan, effects
- **MediaRefs:** assetGuid, displayName, voiceover (speakerId, alignment word count), audio (duration, channelCount, trackSceneIds), video metadata
- **Voices:** id, name, speakerId, type, color
- **Document-level:** documentVersion, validity, isStoryboard, isTutorial, highlighters, features, all folder structures

### Edit operations
- `remove-continuers` — tau deletion
- `apply-effects` — effect addition on sequence scenes
- `trim-silence` — tau splitting based on audio energy
- `speed-silence` — audioSegment speed changes

All produce documents that roundtrip clean after mutation.

### Asset handling
- `importProject` fails on asset copy failures (no silent broken projects)
- Sequential copy with retry/backoff on 429 (handles 60+ asset projects)
- Legacy refs (pre-2021, assetKey/assetJson without assetGuid) detected and warned

### From-scratch creation
`just descript create` uploads video to a temp project, builds document, imports via `importProject`, deletes temp. Single and multi-video verified.

## What's NOT verified

### Visual correctness
The document roundtrips structurally, but we can't verify it renders correctly in Descript's UI. Their web client blocks automated login (Playwright detected as bot). If a project opens but looks wrong, the roundtrip test won't catch it.

### Transcription
Projects created via `just descript create` have no alignment data. Descript transcribes server-side after import — we don't verify that happens or that the results are correct.

### Server-side normalization
If Descript rewrites a field to a functionally-equivalent value (e.g., reordering an array), our JSON comparison would flag it as a diff. We haven't observed this — all 303 projects produce byte-identical roundtrips on every checked field.

### Concurrent editing
Roundtrip tests are single-client. CRDT merge behavior with simultaneous edits is untested.

## Debugging a UI failure

When an imported project breaks in Descript's UI:

1. `just descript roundtrip <project-id>` — confirm document structure is intact
2. If roundtrip passes: the problem is in the "not verified" category — likely a field Descript's client expects that we don't generate, or a visual rendering issue
3. If roundtrip fails: check the structural diffs — those fields are being stripped or rewritten on import
4. `just descript validate <project-id>` — run deep validation (checks crash paths derived from Descript's source)

## Files

| File | Purpose |
|------|---------|
| `cli/roundtrip-test.ts` | `roundtrip [id\|--all\|--fixtures]` |
| `cli/roundtrip-all.ts` | Bulk runner (every project in the account, JWT refresh, streaming results) |
| `lib/doc-diff.ts` | Structural diff engine |
| `lib/validate-project-lib.ts` | Deep validation (crash path checks from Descript source) |
