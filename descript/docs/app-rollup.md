# The app's roll-up (tracks → combined transcript)

**Status:** the default for every sequence roll-up since 2026-10-25, on our inputs since rule 2 ("Energy"
below). To roll back to our old merge
(`mergeFormattedWords`), set `DESCRIPT_ROLLUP=ours`.

## What it is

A multitrack sequence has one transcript per track and a combined transcript. Descript rebuilds the
combined one from the tracks after any track edit. Our old merge (`mergeFormattedWords` in
`lib/text/formatted-word.ts`) was ported from the wrong function. It came from the app's top-down path,
which decides which track a word edited in the script goes back to. It never matched the app's
roll-up. On one two-speaker episode the two differed by about 450 words, mostly crosstalk choices.

The port is `lib/text/app-rollup.ts`, the merge. Its input builder is `appRollupInputs` in
`lib/resolve-formatted-words.ts`. How the merge works:

- **Gap fill:** each track's words get 0.25 s placeholder words in the gaps inside each clip.
- **Positions:** words are placed by position along the track's timeline.
- **One step:** take the earliest pending word plus every word overlapping it, then pick one:
  - a real word beats a placeholder;
  - a non-filler beats a filler ("um", "uh");
  - otherwise the louder one wins, by mean energy over the word at 10 Hz.
- **Holding the floor:** the previous speaker keeps it if their next 0.5 s is louder and their next
  word starts within 1 s.
- **Skipping:** every pending word that starts before the pick ends is skipped, on every track.

## Verified

A local comparison script (`rollup-compare.ts`, not in the repo) compared the stored transcript, our
merge and the port on each backup.

| Backup | Last rolled up by | Ours | Port |
|---|---|---|---|
| two-speaker episode, cloned after an edit in the app | the app | 164 / 307 off | **exact, 22,329 words** |
| the same episode, three earlier backups | our tools | 0–3 off | 300+ off |
| another episode's final project, the `fixtures/120` test fixture | our tools | exact | 7–360 off |
| three single-speaker app projects | the app | exact | exact |

Both merges are exact on whichever side wrote the transcript last.

## Quirks the port keeps on purpose

These are the app's behaviour. They explain some of the solo words it drops:

- **Swallowed words.** In one case the app dropped "You" in "Yeah, that's true. You have not been". It was
  in the pause after "true". A silent placeholder on the other speaker's track won that step, and "You" starts before
  that placeholder ends. Tracing the merge step by step at that spot shows it.
- **Blocked clips.** A blocked clip takes no time on the roll-up's word clock (see "Still open").
- **Gain wraps.** The app scales a clip's energy by its gain in a `Uint16Array` (`l[t] *= e`), so a
  gain above 1 that takes a sample past 65535 wraps instead of clipping. The input builder does the
  same (a typed-array store). No fixture has a track clip with gain above 1.

## Energy: ours, not the app's (ROLLUP_VERSION 2)

**What the app does.** Its input builder (`getSequenceTrackAlignmentAndEnergies`; re-read in the
2026-12-18 build) gives each track clip `Math.trunc(duration * 10)` energy samples and copies them end
to end, while the word clock advances by the full duration. Every clip whose length is not a whole
number of tenths pulls all later energy on its track early. Measured on the app-written fixtures:

| Fixture | Track clips off the 0.1 s grid | Energy ahead of the words by the end |
|---|---|---|
| `112` | 79 / 79 and 17 / 17 | 3.75 s and 0.99 s |
| `116` | 9 / 9 and 72 / 72 | 0.33 s and 3.38 s |
| `120-full` | 1 per track | 0.04 s |

That is the app's behaviour, confirmed against text it wrote: replaying its layout gives back the
stored words of `112` and `116` but 2 + 2 and 1 + 2 (`test/app-breaks.test.ts`).

**What we do.** `appRollupInputs` places each clip's energy at its true sequence time: 0.1 s slot
*j* belongs to the clip that plays at *j*/10 and reads the source sample that holds that instant.
The word clock is rounded to the microsecond, so a split that removes nothing leaves every later
time exactly as it was (unrounded, re-summing moves them by ~1e-13 s and the merge's exact
comparisons flip picks far away). The words' Filler flag (`attrs & 4`) is passed on, as the
current app does. The merge itself is unchanged.

**Why.** A track silence should change the text near it and nowhere else. With the app's layout
every off-grid cut moves the energy under every later word on its track
(`test/rollup-stability.test.ts`, 30 silences laid exactly where asked, no snap):

| Fixture | Ours: words changed near / farther than 2 s | App's layout: farther than 2 s |
|---|---|---|
| `120-full` | 3 / **0** | 108 |
| `116` | 0 / **0** | 54 |

(Measured on 120-full during the design: 0 far changes for 5, 50 and 745 silences, against 55, 117
and 91 with the app's layout.) Where the two disagree on `112`/`116`, our pick was the louder track
in 76–77% of places and the app's in 39–49%. A track cut into many off-grid clips with nothing
removed rolls up exactly as the uncut track (`test/rollup-energy-layout.test.ts`).

**What it costs.** On the grid (every clip's offset and length whole tenths) the energy is the app's
to the byte (a property test), so most projects keep exactly their picks. Off the grid an
app-written text and ours differ in crosstalk picks: `112` 52 stored / 67 ours, `116` 34 / 41.
`ui-edit` (written by the current app, which honours the Filler flag) comes back exactly but one
word: "that" at 6539.441, which the app's float sums started a hair inside the other track's
placeholder and swallowed (`test/rollup-filler.test.ts`).

**Our cuts are off the grid.** Track silences and cuts are laid exactly where asked (until
2026-12-19 each edge grew outward to a 0.1 s grid point where only silence lay, to keep the
truncating layout in step; the snap is gone). Our roll-up does not care, but the app's does: when
the app re-rolls a sequence's text (any track edit made in the app), every off-grid clip on a
track pulls that track's later energy early by up to 0.1 s, and its crosstalk picks drift from
ours far from any edit (the right-hand column above). The return gate handles that: before any
command or the editor applies a change, it compares the stored text with ours and, when an app
commit touched the tracks or sequence since our last one, resets the text to ours with exactly
undoable History rows (`lib/episode/return-gate.ts`; `docs/fix-runs.md`, "Coming back from
Descript"). The spread still puts its
inserts on the grid (`lib/track-grid.ts`), and `track-duration-drift` still warns about a clip a
hair under a tenth.

The app's layout stays in the code only as an explicit `"app-truncating"` parameter for those
fixture tests; `test/rollup-layout-guard.test.ts` keeps it out of `lib/`, `cli/` and `client/`.

## Versions

`ROLLUP_VERSION` (`lib/resolve-formatted-words.ts`) is 2. Rule 1 is the app's (truncated energy, no
Filler flag), which every earlier tool also wrote. A project's text moves to the current rule only
by a deliberate full rebuild:

    descript edit adopt-rollup [--sequence <name>]

Its commit note is `studio: rollup-2` (`lib/commit-note.ts`). That note is an undo barrier
(`SEQUENCE_REWRITE_NOTES`): History rows from before it cannot be undone exactly. A partial rebuild
(any track edit of ours) re-merges its spans under rule 2 whatever the project was adopted under.
If the stored text already is what rule 2 writes there is nothing to commit, so no note.

`rollupState` (`lib/episode/rollup-version.ts`) reads the log back:
`{ rollupVersion, appTouchedTracksOrSequenceSince: "yes" | "no" | "unknown" }`. The version is the
latest `rollup-<n>` note on main (none: 1). The second field says whether an app or server commit
changed the track scenes, transcripts or media library after it. Any such commit may have re-rolled
the whole text by the app's rule. "unknown" means the log could not be replayed, or a commit with no
source touched them. A load-time gate on it is not built.

## Rollout (2026-10-25)

- **Default on.** `useAppRollup()` in `lib/resolve-formatted-words.ts` returns true unless
  `DESCRIPT_ROLLUP=ours`.
- **`fixtures/120` re-rolled.** The transcripts in `test/fixtures/120/*.debackup` were rebuilt with
  this merge, so they look like what the app
  stores. `golden-rc.json` was regenerated too: its texts read slightly
  better, e.g. "that must have been early days" instead of "that must / Yeah. / been early days".
- **Track start fixed.** A track's first clip now plays at 0 even when it starts partway into the
  recording (`remapToSequenceTime`). That is how the app places it. The synthetic fixtures that meant
  a co-timed track got a leading gap.
- **Lint.** `seq-stored-vs-rebuilt` re-derives with this merge, so an app-written sequence comes out
  exactly as stored (since rule 2, where its clips are on the 0.1 s grid; see "Energy"). A project whose spans were rebuilt by earlier comp-pushes with the old merge
  still differs from a pure app merge on those spans (15 / 11 words in the case measured).
- **Speed.** A full roll-up of a 22k-word sequence takes ~60 ms, against ~30 ms for the old merge.

## Still open

- **One clock.** The roll-up's word clock gives a blocked track clip no time and ignores speed, as
  the app's builder does. `resolveAll` (`remapToSequenceTime`, `trackWordsInSeqTime`, the lints, the
  partial rebuild's spans) gives a blocked clip its length and divides by speed. They disagree for
  a blocked track clip (a later word at 0.2 s against 4.2 s) and for speed ≠ 1 (4.2 s against
  2.2 s). Which clock the app plays such a clip on has not been observed. No fixture has either
  case. Pinned as skipped tests in `test/rollup-energy-layout.test.ts`.

- **A live check.** Edit a track on a throwaway clone in the app, back it up, and compare. The port
  should be exact. So far it has been verified on one app-written two-speaker state, plus three
  single-speaker projects.
- **Old projects.** Projects last rolled up by our old merge keep their stored
  choices until a full rebuild.
