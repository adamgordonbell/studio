# Music beds

`descript beds` lays music WAVs (a bass loop, a ring-out tail) under a composition's speech as pinned audio layers. Each layer has a gain, fades and optional volume keyframes. It can also open a silence in the speech at a word so the music has room. Code: `lib/music-beds.ts` (plan, anchors, gap), `lib/media-ref.ts` + `lib/register-media.ts` (registering the WAV), the `addMusicLayer` / `addMediaRef` edits in `lib/store/handlers/` (`pins.ts`, `library.ts`), and the CLI in `cli/beds.ts`.

```bash
just descript beds <project> --comp <name> plan.json            # dry run: every layer + the save gate
just descript beds <project> --comp <name> plan.json --apply    # upload new WAVs, gate again, save
just descript beds <project> --comp <name> --score /abs/score.md   # compile a score to a plan, print it, dry run
```

The dry run uploads nothing. A music file not yet in the project is registered in memory under placeholder ids, so the plan and the save gate run on the real shapes. `--apply` checks the gate, uploads each new file once, rebuilds the plan with the real refs, gates again and saves. A file already in the project is reused: same `displayName`, and the same size (`assetJson.size`, once the server has filled it) or else the same duration to the millisecond. A second run uploads nothing.

## Plan

```json
{ "assets": { "loop": "/abs/path/loop.wav", "tail": "/abs/path/tail.wav" },
  "beds": [ { "at": "37.2", "gapBefore": 4.8, "anchor": "each", "clips": [
      { "asset": "loop", "repeat": 5, "crossfade": 0.25, "gain": 0.6, "fadeIn": 0, "fadeOut": 1.5,
        "keyframes": [{"offset": 0, "value": 1}, {"offset": 5, "value": 0.6}] },
      { "asset": "tail", "gain": 0.6 } ] } ] }
```

| field | meaning |
|---|---|
| `assets` | name → absolute path. Files are probed (ffprobe) and md5'd; two names on one file upload once. |
| `at` | Where the bed starts. Composition seconds (`37.2`, `"1:17.2"`) or `"word:<w>#<n>"`, the n-th kept occurrence of the word (1-based, default 1, compared normalized). |
| `clips: []` | A gap-only bed: opens `gapBefore` of silence and lays nothing. Used to open the ring-out silence at the word a bed should end on. |
| `gapBefore` | Seconds of silence opened right before the start word. A time `at` snaps to the nearest word start (warned when > 0.5 s away). The bed starts at the start of the silence. |
| `anchor` | `"each"` (default) or `"bed"`; see Anchors below. |
| `keyframes` | Volume automation for the whole bed, `offset` in seconds from the bed's start. Each layer gets the slice under it, with interpolated edge values. Use this or per-clip keyframes, not both. |
| `clips[]` | Played back to back. |
| `clip.repeat` | N layers; each starts `duration - crossfade` after the previous one. |
| `clip.crossfade` | Inner edges of a repeat fade over this. The next clip starts this much before the group ends. |
| `clip.fadeIn` / `fadeOut` | The group's outer edges, seconds. |
| `clip.gain` | `audioSegment.gain`, linear, default 1. |
| `clip.keyframes` | Volume automation. `offset` is seconds from the start of the clip group and `value` is a linear multiplier. They are spread over the repeats, with values interpolated at each repeat's edges. |
| `clip.offset` / `duration` | Trim the file, in source seconds. The default is the whole file. |
| `clip.name` | The layer name in the app. The default is the asset name, plus `i/N` for repeats. |

Beds are applied latest first, so a gap opened by one bed never moves a time given for another: every `at` and every reported time is on the loaded composition's clock. The save gate counts only structural errors this edit adds; findings the project already had are noted and do not block (`ProjectStore.gate`). Layers already laid move with their anchor words, because applyEdits re-anchors pins by source time after every split.

## Score files

`--score <file>` takes a score instead of a plan: the composition's dump with bracketed cues between the lines (the cue vocabulary is in the compile rules below). `lib/score.ts` compiles it against the loaded composition. The dry run prints the plan JSON; save it as `plan.json` to hand-edit and pass it back. Paths are read from the `descript/` directory, so give absolute ones.

The kit is `--kit <kit.json>`, else `kit.json` beside the score, else `$DESCRIPT_MUSIC_KIT` (a kit.json path). The music files are not in this repo, so one of the three is required. A kit.json overrides any subset of the asset paths (relative to the kit.json), lengths and levels in `Kit` (`lib/score.ts`); the defaults are the timings of the kit the compiler was built against. The run refuses a kit file whose probed length disagrees with the kit.

Compile rules:

- **Words.** Speech is the `>` lines, which is all a comp dump writes, with the `speaker:` label stripped. A line starting with `[` is a cue line. Every other line is ignored, so a prose preamble and `#` headings are safe. A `(note)` right after a cue is ignored too. Score word i must be composition word i, compared normalized; punctuation-only words are skipped on both sides. The first mismatch fails, naming its line and both words. A score may stop before the composition does.
- **Clock.** Cue times come from the loaded composition. A bed's music is rigid (`anchor: "bed"`), but the bed's own lead and every `[space]` inside it push the later words back. So a cue sits at `t(word) − t(start) + the gaps at words start…word` on the bed's clock.
- **Three cues.** `[music starts]`, `[music stops]` and `[space ~N s]`, plus the optional `[music louder]` / `[music quieter]`.
- **`[music starts]`** is a bed at the next word. It lays the opener, then the loop from 2.5 s. A `[space]` right after it, on the same word, is the lead: it becomes the bed's `gapBefore`, and the music plays alone in it.
- **`[music stops]`** is where the music resolves: the ending's ring point (kit `ringAt`, 5.0 s into the ending) lands on the next word. If a `[space]` follows, the resolve is at the start of that silence. So the ending is laid to start `ringAt` earlier, and its fill plays under the words before the stop. A stop after the last word resolves at the composition's end.
- **Hand-over grid.** The ending was generated as a continuation from loop position 8.0 s, not from a bar line. So the loop hands over to it only at a loop position equal to kit `endingJoin` (8.0) modulo kit `riff` (5.0, the 2-bar riff): 3.0 or 8.0 s into a pass. From the loop's entry at 2.5 s the candidates are 0.5 + 5k s of loop. The compiler picks the one whose resolve is nearest the stop. Full passes become one `repeat` group and the remainder a trimmed last pass of 3.0 or 8.0 s. The grid is 5 s, so a stop can be up to 2.5 s from the nearest resolve. Beyond 1.25 s is a warning that says to move the cue or change a gap.
- **Joins.** Every join is a 50 ms crossfade: the layers overlap by 50 ms, the earlier one fades out and the later one fades in over it. The bed's first fade-in and the ending's fade-out stay at 0. Each join pulls what follows 50 ms earlier; the arithmetic counts that.
- **Too short for an ending.** When even the shortest ending can't resolve by the stop (17.9 s with the default kit timings), the bed is a hard stop at the stop word with a 1 s fade. That is a note for a bare `[music stops]` and a warning when a ring-out space follows.
- **`[space ~N s]`** takes its role from the cue before it. Right after `[music starts]` it is the lead. Right after `[music stops]` it is the ring-out: a gap-only bed, and the report prints where the ring-out falls against the silence. After the composition's last word it opens nothing, because no speech follows; the music runs past the end, the report says how far, and nothing is stretched to match N. Anywhere else it is a pause: a gap-only bed.
- **Old forms.** `[music starts, plays alone ~N s]`, `[music ending starts]` (the ending starts at that word) and `[space ~N s, music rings out]` still compile, each with a warning. `[music starts, louder]` is a start plus a louder cue on the same word.
- **Segment length.** A bed whose music runs longer than kit `maxSegment` (default 50 s) from its start to the ending's start, or to a hard stop, is a warning, because the loop gets repetitive. The old sessions ran 15 to 50 s per segment.
- **Volume** starts hot, then ducks. Every clip has gain 1.0, and the levels are bed `keyframes` from kit `levels`: `lead` 1.0 while the music plays alone, `under` 0.30 under speech and for `[music quieter]`, `louder` 0.50 for `[music louder]`. Each change ramps over 1 s and completes at its word. The music leads until the first word after the opening gap, then goes under, unless the bed's first volume cue is `[music quieter]`; then the lead lasts until that cue. A volume cue after the bed's music has ended is ignored with a warning.
- `[music builds]` and the old `[loop repeats]` are descriptive. Any other bracket, such as `[speech ends; music runs ~8 s past]`, is read as a description: its words are not transcript words, nothing is compiled for it, and the run warns naming its line.

## Anchors

A layer's position is not stored as a time. It is a `tauAnchor` plus a nudge:

- `tauAnchor.location` is a character index (an integer caret) into the anchor tau's `text.string`.
- `offsetFromBaseTime` is a signed seconds nudge from that caret's time.

`compTimeToAnchor` maps a composition time to the caret of the last kept word starting at or before it, plus a nudge of 0 or more. `wordToAnchor` maps a word spec to its caret with nudge 0. `anchorToCompTime` reads an anchor back for the report. Carets tile the text as `formatted + trailing` per word, which is the rule `saveSourceAnchors` re-anchors by. A word-start caret is read as that word's start on the composition clock. A caret at 0 is used only when the clip starts on its first word.

- `anchor: "each"` anchors every layer to the word at or before its own start, with a small nudge. This is the app's own convention.
- `anchor: "bed"` anchors every layer to the bed's start caret, with the nudge equal to its offset in the bed. A later speech edit then cannot pull a loop's repeats apart. Nudges of many seconds are something the app has not been seen writing.

With a gap, the first layer sits on caret 0 of the clip after the gap, nudged back over it (`-gapBefore`).

Not verified: how the layers look and play in the Descript app, and how Descript itself converts a mid-tau caret to a time. The app-made layers sit on word boundaries (location 233 is the end of "but", 452 the start of "And", 1063 the start of "this"). Carets at 0 of a piece split at a word start are exact either way.

## Gap

The gap is one composition `replaceTau` that splits the clip at the word into `[before] [spacer] [after]`. The spacer is `{mediaRefId: undefined, offset: 0, duration, gain: 0, suppressAutoMerge: true}`. When the word starts the clip, the split is `[spacer] [clip]`. A clip's first word that starts more than 5 ms into the clip has no anchorable caret (caret 0 would be ambiguous). A gap at that word still opens, at the clip's start: `[spacer] [clip]`, and the lead-in audio stays with the clip (`compGapPoints`). Word specs for beds with a gap resolve against that list. A mid-clip word without an anchorable caret still fails. Media pieces omit `text`, so applyEdits carves each one's words for its own span. The sequence is not touched.

A spacer's text is a blank, `" "`. It is never carved from the recording: a spacer's offset is 0, and the words there are not its own. The save gate does not check spacer text.

## What is written

These shapes were captured from the app on 2026-10-23. A WAV was dropped onto a throwaway clone as three layers, one with fades, volume keyframes and a nudge. The slimmed capture is `test/fixtures/music-layer/app-made-layer.slim.json`, and `test/music-beds.test.ts` compares our output against it key for key.

**mediaRef** (`addMediaRef`):

```
{id, assetKey: id, displayName, isBounced: false,
 audio: {duration, channelCount, appliedDiarizationWizardResult: false, diarizationRequested: false,
         roomtoneRequested: false, energies: {hz: 10, rmsValuesEncoded}, diarization: {segments: [{speaker: 0,
         timeRange: {offset: 0, duration}, distance: 0}], speakerCount: 1}},
 assetJson: {url: "new-asset:///alignment-<hex>.json"}, isGlobalAsset: true, assetGuid,
 voiceover: {recognitionFailed: false, wasImportedForAlignment: false, wasRecordedInDescript: false,
             metadata: {voRefMetadataVersion: 1, assetJson: {url}, alignment: []}, regenerateRecognition: false}}
```

The ref is registered in `rootMediaFileFolder.items` as `{id, type: "media_reference"}`. A `transcripts[]` scene is added too: `transcriptVoiceoverRefId` is the ref, it has one full-length tau of empty text, and its id goes in `rootMediaFolder.items`. We do not write the app's speech-pipeline fields (`transcriptReceiptId`, `transcriptionType`, `transcriptionLanguage`, `fillerWordsDetected`), because we never transcribe music. The server fills `assetJson` (quality, size, guid) later, as it does for `descript create`. `create-project` builds its refs and transcript scenes with the same `lib/media-ref.ts` builders, using its own `style`.

**pinScene**, one per layer:

```
{type: "pin", id, name, gain: 1, pan: 0, isMuted: false, isSoloed: false, effects: [], suppressRoomtone: false,
 timeline: {id, superTau: {id, type: "superTau", taus: [ONE tau], effects: [], gain: 1, pan: 0},
            noAudioTrack, LEGACY_voiceoverMetadataTrack: {id: "temp:vo-meta-track", …}, pins, cards}}   // no cues track
```

**The clip tau**:

```
{id, text: {string: "", attributes: []},
 audioSegment: {mediaRefId, offset, duration, gain, suppressAutoMerge: false, speed: 1,
                effects: [{id, type: "volume", isDisabled: false, keyframes: [{offset, value}]}],   // optional
                audioFades: {fadeInDuration, fadeOutDuration}},                                    // optional
 ignoreAlignment: false, isBlocked: false}
```

Fades are positive seconds with no shape fields; that is today's app form. `addAudioPin` (patch-word) still writes its single `fade` as negative durations with shape 0, an older observation from an app-made project. Volume keyframe values seen from the app run from 0.58 to 4.0.

A volume keyframe's `offset` is a time in the WAV, not in the clip: the clip's own `offset` plus the time into the clip ([document-format.md, Splitting and trimming a clip](document-format.md#splitting-and-trimming-a-clip)). The plan's keyframes count from the start of the bed or clip, and the write adds the clip's `offset`. It matters for a clip that starts partway into its WAV, as the first loop of every scored bed does. (The captured layers all start at 0, where the two are the same.)

**component**, on `composition.timeline.pins.components[]`:

```
{type: "sceneComponent", id, offsetFromBaseTime, offsetFromAnchor: 0, tauAnchor: {tauId, location},
 sortTiebreaker, isBlocked: false, baseType: "trackComponent", shortName: "component", sceneId,
 endAnchor: {type: "endOfComposition"}}
```

The app writes a wall-clock `sortTiebreaker`. Ours comes from the shared component-order pass, because ids and values in the apply path must be deterministic. Every id is `deterministicId` seeded from the anchor, nudge, ref, span and plan position, so re-applying the same layer is refused.

A gap and its layers are one row in History for each bed, all of a run undone together (`descript revert <project> --run <id>`). A recording that was uploaded for them stays in the project.

## A score in bars and words

`descript music add <project> --comp <name> score.json` builds beds from bars, not seconds. The fields are in `descript help music`; this is how they are carried out (`lib/bar-score.ts` reads, `lib/bar-score-plan.ts` plans, `cli/music-add.ts` uploads and saves).

```json
{ "take": "/abs/riff.wav", "bpm": 120,
  "beds": [
    { "in": "end:kettle#1", "inGap": 0.4,
      "pieces": [ { "bar": 0, "bars": 4 }, { "bar": 8, "bars": 4 }, { "bar": 20, "bars": 2, "toEnd": true } ],
      "talk": [ { "word": "word:so#1", "bar": 2 } ], "next": { "word": "word:today#1", "after": 4.6 } },
    { "in": "word:thanks#1", "pieces": [ { "bar": 0, "bars": 8 } ] } ] }
```

- **Joins.** A piece starts on its bar with a 10 ms fade in; the one before runs on 14 ms past the bar, so the two cross at 0.707 each and the sum stays within 0.75 dB.
- **Where a line starts** is the first sound over the voice's 90th-percentile level less 27 dB, not the word's time, which can be 0.35 s off. The words before and after a cut stay on their own clips, and the cut is at the quietest place between them. Room in the pause is opened there, or silence is trimmed; a sound is never cut.
- **Levels** are measured: the voice within 20 s of the bed, and the bars that play. What `level` leaves out comes from `lib/fst/music-limits.ts`, by whether the music is mostly bass. A generated take may come back several dB hotter than another, so the takes of a bed are first brought to the loudness of the first, each by the bars of it that play, and `gain` goes on top; `"match": false` leaves them as loud as their files. A take of which only the last note plays is not matched. Four bars more than 2.5 dB off the rest of their take, with no `gain`, are named with the gain that evens them, and left alone. Loudness here is that of the mix: a LUFS meter gives a file with two like channels 3 dB more than the same sound with one, so a gain read off such a meter is off by that. A layer in `over` is measured by itself, so its `level` is what is heard.
- **The end.** Descript plays nothing past a composition's last clip, so a bed that outlasts the talk gets a pause at the end to play in. Building it again fits that pause to the new length; `remove --spaces` does not close it.
- **Again.** Building a score again replaces the bed that plays one of its takes there, uploads nothing (but where a recording now lands on another of its bars: its name says which), and leaves lines alone that are already in place. To change a bed that has layers over it, change the score.
- **File names.** The tempo and the landing go into the uploaded file's name (`riff 120bpm lands 42s.wav`), which is where Music mode and `list` read them. A layer over a bed is named `over: …`.

It does not do: time stretching (all takes of a bed have its tempo), metres other than four beats, or a volume line drawn by hand (`music level --from --until` after it does; building again puts back the score's).

`descript export-wav` mixes the beds in, so a piece can be heard or sent without the app: `--range word:so#1-end:done#1 --out sample.mp3`.

## Changing the music that is there

`descript music` works on the beds under a composition however they came there. Every verb but `list` is a dry run until `--apply`, goes through the save gate, and leaves a row in History that `descript revert` takes back to the byte. The operations are Music mode's own (`lib/fst/music-ops.ts` over `music-edits.ts` and `space-edits.ts`).

```bash
just descript music list   <project> --comp <name> [--json]
just descript music move   <project> --comp <name> --bed 2 --land "end:home#1" --apply      # or --to <place>, --by <s>
just descript music length <project> --comp <name> --bed 2 --bars -1 --edge start --apply
just descript music level  <project> --comp <name> --bed 2 --by -3 --apply                  # or --to <dB>
just descript music level  <project> --comp <name> --bed 2 --from "end:home#1" --until "word:so#4" --by 4 --ramp 0.3 --apply
just descript music space  <project> --comp <name> --at "word:so#4" --seconds 1.5 --apply   # 0 closes it
just descript music remove <project> --comp <name> --all --spaces --apply                   # or --bed <bed>
just descript music copy   <project> --comp <name> --into <other composition> --apply       # or one: --bed <bed>
just descript music run    <project> --comp <name> ops.json --apply                         # a list, as one undo
```

- **A bed** is named by its handle in `list`, which is the start of the id of any of its layers and stays with it as it moves, or by its number, counted when the operation runs. Two beds that come to touch, or hang on one word, are one bed from then on.
- **A place** is a composition time, `word:<w>#<n>` (where the n-th `<w>` starts) or `end:<w>#<n>` (where it ends). A space goes before a word: a time takes the word that starts nearest, or the space it is in.
- **`list`** gives each bed's time, bars and tempo, level, volume line, layers, the spaces it plays over, and how far its last note is from the end of the nearest spoken line. In the JSON, levels are dB (−120 for silence) and times are seconds; `variety.dull` lists what repeats too much.
- **`list` and `add` say how much a bed repeats itself**, in a line and a letter for each bar: `variety: 4 different bars of 16, longest run 7 (bars 9–15)`, `AAAB AACD AAAA AAAD`. Bars that sound the same have one letter (`lib/audio/note-frames.ts`: the strength of 48 semitones, 100 times a second, alike at 0.85). They are read as heard, in the order the layers play, up to the last note; what plays `over:` a bed is not looked at. The same bar more than 3 times running, or fewer than 5 different ones in some 16 (in a bed of 8 to 15 bars, fewer than 3 in all of it), is named with its place, here and as a `comp-music-repeats` row in fst. Nothing is refused for it. The limits were set by one listener's ear: the beds he liked have 6 or more in 16 and no bar twice running, the one that bored him had 2 and a run of 7. A bed with no tempo in its file's name has no bars to compare, and the line says so.
- **`list` says how loud each bed is beside the voice**, as heard, with every gain, fade and volume line: `alone −5.4, under talk −10.6 dB beside the voice; biggest step between pieces +1.1 dB; no clipping`. *Alone* is where the talk is silent for 1.3 s or more, *under* the rest, both up to the last note. What is out of range has a line with its time, and a `comp-music-level` row in fst. The aims for bass are 5.5 dB under the voice alone and 10.5 under talk, for fuller music 5 and 15. Said are, for bass, anything outside 3 to 9 under alone (in a stretch of 2 s) and outside 7 to 13 under talk (in 8 s); for fuller music outside 0 to 12 and 10 to 20; and a step of more than 4 dB where one piece follows another. The numbers come from 165 beds in 28 published episodes (`lib/fst/music-limits.ts`).
- **`level --from --until`** changes only that stretch of the volume line. The ramps are outside it. `--by` keeps the shape the line has there; `--to` makes it flat.
- **`space`** splits the clip where nobody is in a word. Beds begun earlier play on. One that lands on a later line gets longer or shorter with it where that is whole bars, and is named where it is not.
- **`remove --spaces`** closes every pause the bed plays over, whoever opened it, but for those another bed plays over. The dry run lists them. No speech goes.
- **`copy`** finds each word music hangs on, and each word a space is before, in the other composition: the same word of the same recording, or, for another take, the one place where the five words from there are said. A bed whose word is missing or played twice, or that would run into music already there, is listed under "Not done" and not placed; the exit code is then 3, or 1 when nothing could be placed.
- **`run`** takes the same verbs and flags as JSON: `[{"do": "level", "bed": 1, "by": -3}, {"do": "space", "at": "word:so#4", "seconds": 1.5}, {"do": "remove", "bed": "all", "spaces": true}]`. If one cannot be done, nothing is.

A project the editor has open is not saved behind its back: use Music mode there, or close it first.

## In the editor

fst (`descript fst`) plays the beds at 1x with their gain, volume line and fades, past the last word if they go on; `u` mutes them. Above 1x they are muted until `u` turns them on. `b` goes into Music mode and out of it: the lanes that cut are hidden and their keys do nothing. The address has `&music=1` while the mode is on, and a link with it opens there. In the mode a button with a loudspeaker says whether the music is heard (waves) or muted (a cross, in a dashed box). While cutting, a strip under the lane shows where the music is, filled when it is heard and an outline in dashes when it is muted; a click on a bed goes to Music mode at that place.

| gesture | does | command |
|---|---|---|
| drag a bed's middle | moves it. Its start, or the note it lands on, snaps to the start or end of a word; ⌥ for anywhere | `move` |
| drag the volume line | the level of the whole bed, in tenths of a dB | `level` |
| drag an end | whole bars more or less, looping the recording; the ending is left whole | `length` |
| `S`, then drag the clip after the split | opens, adjusts or takes out the space before that clip, with all after it. Beds begun earlier play on | `split`, `space` |

Each drag is one `edit.music` (`lib/fst/music-edits.ts`) and one undo. The clip's first word snaps to the bars and beats of the music it is over. Where that music lands on a later line, whole bars of space snap too, and the bed gets as much longer in the same edit.

What a document does not say, and where it comes from (`lib/fst/music-view.ts`):

- **Which layers are one bed**: those that hang on the same word, and those that meet end to end or fade into each other.
- **How long a bar is**: `<n>bpm` in the file's name, four beats to a bar. Without it, one pass of a loop laid more than once. Without either, an end moves freely, as far as the recording goes.
- **The note the ending lands on**: `lands <s>s` in the ending's file name, else one bar into an ending whose name has a tempo. Without either there is no mark.

Layers of a bed that say words (a pinned speech patch) are neither drawn nor played here. The code: `client/widgets/music.ts` (the lane), `client/widgets/music-strip.ts` (the strip while cutting), `client/music-frame.ts` (what is where, and how far a drag goes), `client/music-audio.ts` and `client/music-schedule.ts` (the sound).
