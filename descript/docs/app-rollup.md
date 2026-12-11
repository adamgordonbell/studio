# The app's roll-up (tracks → combined transcript)

**Status:** the default for every sequence roll-up since 2026-10-25. To roll back to our old merge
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
- **Energy drift.** Each clip's energy is truncated to whole 0.1 s samples, so a track's energy array
  drifts against its words across many clips.
  Re-read in the app's source on 2026-12-05 (web build `6f9cdca6`, chunk 6877,
  `getSequenceTrackAlignmentAndEnergies`): lengths are `Math.trunc(rawDuration * hz)` per clip and
  the write position advances by that, while word times advance by the full duration. So it is the
  app's behaviour, not a porting slip. It is harmless on a one-clip track and large after a spread:
  on one rebuilt episode, ~310 clips a track, energy 15.7 s / 14.8 s ahead of the words by the end, and
  solo words dropped from the sequence text went 69 → 198 (79 with the energy aligned). Not yet
  confirmed against text the app itself wrote for a many-clip track.
- **Blocked clips.** A blocked clip takes no time on the timeline.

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
  exactly as stored. A project whose spans were rebuilt by earlier comp-pushes with the old merge
  still differs from a pure app merge on those spans (15 / 11 words in the case measured).
- **Speed.** A full roll-up of a 22k-word sequence takes ~60 ms, against ~30 ms for the old merge.

## Still open

- **A live check.** Edit a track on a throwaway clone in the app, back it up, and compare. The port
  should be exact. So far it has been verified on one app-written two-speaker state, plus three
  single-speaker projects.
- **Old projects.** Projects last rolled up by our old merge keep their stored
  choices until a full rebuild.
