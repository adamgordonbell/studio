# Places and addresses

Two questions every finding, History row, dismissal and edit has to answer: *where in the recording is
this about*, and *which timeline is it on*. The first is a **place** (`lib/place.ts`), the second an
**address** (`lib/address.ts`).

## A place is on the recordings' clocks

A recording never changes. Everything built from it does: silence spread into a sequence, a clip cut
out of a composition, a clip moved, each shift every time after them. So a time on a sequence or a
composition is true of one version of the document, and a time in a recording is true of all of them.

A `Place` is a stretch of time per track, by the track's name. It is one stretch for what one speaker
said, and one per microphone for what was found in the mix (crosstalk, a seam): the microphones play
the same moment from different points of their recordings.

A place is **shown** by working out, now, where the timeline plays it. The answer is not a field to
keep. It can be:

- one stretch: the usual case;
- several: the composition plays the recording twice, or a cut left both sides;
- none: it is cut, struck, or silenced on the track.

| operation | | |
|---|---|---|
| `heard(clocks, place)` | project | every stretch of the timeline that plays any of it, in order |
| `placeAt(clocks, t0, t1)` | locate | what each track of one timeline plays there; `undefined` in silence |
| `samePlace(a, b)` | same | within 45 ms on a track both have; two that share none are not the same; `undefined` when either is not known |
| `goTo(clocks, place)` | for a jump | the first stretch heard, else the nearest edge still played within 3 s, else `null` |

`clocks` say what the timeline plays of each track now: `sequencesOf(project).clocks(sequence)` for a
sequence, `compClocks(project, comp)` for a composition. The time arithmetic is all in
`lib/coordinate-clock.ts`.

### Which sequence a time is on

A narrated episode has a sequence for the interview and one or more for the narration, and each has its
own clock. The seconds of one, read on another's tracks, are unrelated tape. The type `SeqT` does not tell
them apart: which sequences there are is only known when a document is open. What is written beside the
time does, and `lib/audio/sequence-of.ts` is the one place that reads it.

- `sequencesOf(project).of(hint)`: the sequence. The first of these that is there decides: a media ref, a
  clip's id, the clip that plays at a composition's time, a track's name, and last that the project has
  only one. The hint has the names a finding's payload has, so a finding is one as it stands.
- Null when the time is on none (an overdub's own file) or nothing says which. Its clocks are empty, so it
  has no place and no jump. It is never "all of them" or "the first".
- `placeAt` takes `OneTimeline` clocks. `sceneClocks(project)`, every sequence's at once, is not one and
  does not compile there. It is for looking up a track by its name (`heard`, `goTo`, a mute's span).
- Tracks are told apart by the speaker's name, so one name on tracks of two sequences is refused where the
  clocks are made (`sceneClocks`, `compClocks`). Two cameras of one sequence may share it.
- A dismissal a batch step made before 2026-12-23 can name tracks of both sequences. It still loads and matches;
  its jump takes the first track that is heard, which can be the wrong one.

The laws (`test/place-laws.test.ts`, random edits; `test/place-laws-episodes.test.ts`, whole episodes):

1. A place is heard at an instant exactly when a clip there plays an instant of it.
2. Locating where a place is heard gives that place, or the part of it left.
3. An edit that does not touch its recording leaves it the same place, so a row keeps its identity
   through a spread, a cut, a split or a move elsewhere.
4. Struck or cut it is heard nowhere, and un-struck it is heard where it was.
5. A time on one of two sequences has a place on that one's tracks only, goes to the clip it was taken
   from, and is never the same finding as one at those seconds on the other
   (`test/sequence-place-laws.test.ts`).

## An address is resolved once, or refused

A clip is named by its id. A track is named by its recording or its speaker, and neither is a track:
two sequences can play the same recordings (`lib/sequence-twins.ts`), and one speaker can be in two
sequences. What is one track in one sequence is a **track scene**, and it has an id. So a timeline is
`TimelineAddr`: a composition's id, or a track scene's.

| operation | |
|---|---|
| `clipAt(project, tauId)` | the clip, its list and its `TimelineAddr` |
| `resolveTrack(project, target)` | the one track of that recording or speaker |
| `found(what, result)` | the result, or an error saying what could not be done and why |

Both give a `Refusal` (a `reason`) when nothing matches **and when two things do**. Never the first of
two: it edits the wrong sequence and nothing says so.

## Exceptions

- **Words are the recording's, not the track's.** Changing a track's stored words reaches every sequence
  over that recording, so `rebuildsForTracks` goes by recording on purpose.
- **Entries with no place.** Old dismissals and log rows of a sequence-clock rule hold only a sequence
  time. They match and show by it, as they always did, and go stale with it.
- **Tape that plays twice** gives two rows with one place. The cursor takes the nearer; the hidden set
  and the keys cannot tell them apart.
- **Names round.** A row's key and the ids of `descript problems` print the place rounded, so a place
  that comes back a hair off across a rounding edge gets another id. Matching (`samePlace`) has a tolerance.
- **An undo's track** (`lib/fst/lane-home.ts`) is still found by name, else the first with a clip of that
  recording: the log stores no scene id. The editor always works within one twin, so there is one.
- **A message's "seq 95:17"** does not say which sequence, and neither does the key of a row with no place
  (`rowKey`): the rule's words after it usually name a track.
- **A clip that cites a recording directly** has times on the recording's clock, and is placed as if they
  were its sequence's. The two agree until that track is edited.
- **`trackSceneIds: []`** is a sequence to the mixdown, the commit splitter and one validator check, and
  not one elsewhere. Those three follow the app's own code; no document seen has it.
