# The app's roll-up (tracks → combined transcript)

Every roll-up of a sequence runs a port of the app's merge on our own inputs, with one change to the
merge ("Energy" and "Words the merge leaves out" below): `sequenceRollup` in
`lib/resolve-formatted-words.ts`. There is no switch, so the text every check compares against does
not depend on the environment. A track without word timings is an error.

## What it is

A multitrack sequence has one transcript per track and a combined transcript. Descript rebuilds the
combined one from the tracks after any track edit made in the app.

The port is `lib/text/app-rollup.ts`, the merge. Its input builder is `rollupInputs` in
`lib/resolve-formatted-words.ts`. How the merge works, in the builds that wrote our fixtures:

- **Gap fill:** each track's words get 0.25 s placeholder words in the gaps inside each clip.
- **Positions:** words are placed by position along the track's timeline.
- **One step:** take the earliest pending word plus every word overlapping it, then pick one:
  - a real word beats a placeholder;
  - a non-filler beats a filler ("um", "uh");
  - otherwise the louder one wins, by mean energy over the word at 10 Hz.
- **Holding the floor:** the previous speaker keeps it if their next 0.5 s is louder and their next
  word starts within 1 s.
- **Skipping:** every pending word that starts before the pick ends is skipped, on every track.

**Checked against the app.** With the app's own energy layout, the port gives back the text the app
wrote: exactly on a two-speaker episode of 22,329 words and on three single-speaker projects, and but
for a handful of words on fixtures `112` and `116` (`test/app-breaks.test.ts`).

## Words the merge leaves out though nobody talked over them

Read this before chasing a `seq-solo-word-dropped` row. The app's merge leaves some words out of the
combined text even when no other speaker says anything over them. It does it two ways. We keep one of
them on purpose and fixed the other (rule 3):

- **Holding the floor (kept).** The previous speaker pauses, then talks again within 1 s and is louder
  over the next 0.5 s. The pause stays theirs: their silent placeholder wins the step, and a short word
  the other speaker says inside it is skipped. Example (ep 122, 57:01 in the recording):

  ```
  A:  … did you win or lose  [0.7 s pause]  So it has …
  B:                           Okay
  ```

  B's "Okay" is on B's track but not in the text. Nearly all of these are backchannels ("yeah",
  "okay", "right") in the other person's pause. Leaving them out keeps the text in turns, instead of
  splitting A's paragraph at every "yeah", in the transcript and in every draft.
- **Swallowed by silence (fixed in rule 3).** In the app up to its build of 18 December 2026 (next
  section), a silent 0.25 s placeholder that wins a step
  skips every word that starts before it ends, real words included. So silence beat speech. In one
  case the app dropped "You" in "Yeah, that's true. You have not been": it was in the pause after
  "true". On a fixture with no stored energy it dropped 99 words mid-sentence ("really upset cause he
  thought he ruined it" lost "cause he"). Our merge never lets a placeholder skip a real word
  (`appRollup` `silenceSwallows`, false for us; only tests that replay app-written text pass true).
  On ep 122 that brought back 9 words, among them "but" in "backgammon, but like", and changed which
  of two overlapping backchannels is kept at 2 places.

**What it means downstream:**

- The word is in no text layer: not the sequence text, not `transcript.md`, not a draft, not the
  composition's text. So `descript check` passes. Its links compare text with text, and the layers agree.
- A composition clip plays everything in its span. If a clip covers the word, the word **plays** though
  no text shows it. Usually that is a backchannel in a pause and sounds natural. Sometimes it is a real
  word ("backgammon, but like") or a repeat ("Okay. So, okay, here's"), worth a listen.
- `build` matches a draft against the combined text, so it cannot place such a word on purpose.
- `seq-solo-word-dropped` lists these words (info tier); under rule 3 they are the floor-holding ones. A fix run also watches its count
  (`REGRESSION_RULES`): an edit that adds track clips, a spread above all, gives the merge more
  placeholders. A rising count means an edit took words out of the text that were in it before.

## What the app's build of 18 December 2026 changed

Read from its code (build 157.0.13, `Ue` and `Ge` in chunk 5235), not yet seen in a text: we hold none
written by that build. Until we do, take this section as a reading, not as a fact about documents.

- **Silence no longer swallows a word.** A placeholder that wins a step is cut short at the next real
  word on any track, so that word stays pending and gets its own step. That is what our rule 3 set out to
  do, by another way: ours leaves the placeholder its length and does not let it cover a real word. The
  two are nearly the same rule.
- **A track's next word is looked up from the word it stands on**, not from the one after it. The old
  look-up is why an edit can change a pick after a long pause
  ([text-and-rollup-laws.md](text-and-rollup-laws.md)).
- The rest is as it was: the choice between words, the floor, the energy layout.

The port stays as it is. The texts it is checked against were written by earlier builds, and match those
(`112`: 2 words in the text and 2 in the port, against 2 and 9 with the new steps; `124`: 0 and 0, against
0 and 48). Once a text by the new build is at hand, check it both ways, and then move rule 3 to the
app's own form.

## Mic bleed

The merge itself knows nothing of bleed: a word heard on the wrong mic is a word. The app deals with it
in a step of its own, "Detect mic bleed", before the merge. The step takes the affected words out of the
recording and writes one word over the stretch, spelt `<TAG>`, with
`tag: { category: "bleed", label: "Mic bleed" }` (`WordTag`, `lib/types.ts`). It keeps the words it took
in `audio.analyses.bleedV2`, for its undo. The merge then passes over every word with that tag once
something has been picked, and so does ours (`rollupInputs` hands the tag on). A tag of another kind
(`sound`, `silence`) is a word like any other.

This is read from the app's code (build of 2026-12-18, modules 90730 and 790919, and `Fe` in the merge).
No document we hold carries the tag: none of the fixtures, and none of about 370 backups looked at on
2026-12-23. So `test/bleed-tag.test.ts` runs on a constructed one. `seq-solo-word-dropped` lists a
tagged stretch that nobody talks over like any other word left out.

## Yeahs that give way

A quiet "Mm-hmm" that begins in a pause takes the step from the pause, and the merge then skips every word
it lies over, however loud. `appRollup` can be asked not to (`yeahsGiveWay`): a filler, or a word a
listener says (`CONTINUERS`), is left out when a louder word of another track that is neither lies over
it, and the step goes to what that track says there. It is **off**: no roll-up we write asks for it.

## Words that barely overlap

A word that wins a step makes the merge skip every word that starts before it ends, also one that starts in
its last hundredth of a second. `appRollup` can be asked to keep a word of another track that starts late in
the pick (`lateWords`): after the pick's loudest tenth of a second (`"peak"`), or after its first third
(`"third"`). Both words are then read, in order. A track without stored levels has no peak, so there
`"peak"` changes nothing. A yeah that gives way does so first. It is **off** too.

In the merged list the first word **ends where the second starts**. The track's own word keeps its end. So no
word of a sequence's text lies over the next, and reading a document, which cuts such ends
(`lib/load-heals.ts`), finds nothing to cut. What looks a sequence's word up on its track allows for the
shorter end (`sameOrCut`, `lib/store/stored-word.ts`).

A clip's edge between the two is at the second word's start. A draft that has the first word and not the
second is built with the end of the first word cut off; `descript pull` before the build puts the second word
into the draft wherever the composition plays it.

`test/rollup-options-laws.test.ts` holds, for each option and both together, that a text written with it reads
back as the same merge. Turning either on is a new `ROLLUP_VERSION`, and each project an `adopt-rollup`, a
`sync` and a `pull`.

## Other quirks the port keeps on purpose

- **Blocked clips.** A blocked clip takes no time on the roll-up's word clock (see "Still open").
- **Gain wraps.** The app scales a clip's energy by its gain in a `Uint16Array` (`l[t] *= e`), so a
  gain above 1 that takes a sample past 65535 wraps instead of clipping. The input builder does the
  same (a typed-array store). No fixture has a track clip with gain above 1.

## Energy: ours, not the app's (since rule version 2)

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

**What we do.** `rollupInputs` places each clip's energy at its true sequence time: 0.1 s slot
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

**Our cuts are off the grid.** Track silences and cuts are laid exactly where asked, not on a
0.1 s grid. Our roll-up does not care, but the app's does: when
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
fixture tests; the lint rule `app-energy-layout` keeps it out of `lib/`, `cli/` and `client/`.

## Versions

`ROLLUP_VERSION` (`lib/resolve-formatted-words.ts`) is 3. Rule 1 is the app's (truncated energy, no
Filler flag), which every earlier tool also wrote. Rule 2 laid the energy at its true time, rounded the
word clock to the microsecond and honoured the Filler flag ("Energy"). Rule 3 is rule 2 where silence
never swallows a word ("Words the merge leaves out"). A project's text moves to the current rule only
by a deliberate full rebuild:

    descript edit adopt-rollup [--sequence <name>]

Its commit note is `studio: rollup-<n>`, now `rollup-3` (`lib/commit-note.ts`). That note is an undo barrier
(`SEQUENCE_REWRITE_NOTES`): History rows from before it cannot be undone exactly. A partial rebuild
(any track edit of ours) re-merges its spans under the current rule whatever the project was adopted under, and every place
where the edit changed the merge's choice ([text-and-rollup-laws.md](text-and-rollup-laws.md)).
If the stored text already is what the current rule writes there is nothing to commit, so no note.

`rollupState` (`lib/episode/rollup-version.ts`) reads the log back:
`{ rollupVersion, appTouchedTracksOrSequenceSince: "yes" | "no" | "unknown" }`. The version is the
latest `rollup-<n>` note on main (none: 1). The second field says whether an app or server commit
changed the track scenes, transcripts or media library after it. Any such commit may have re-rolled
the whole text by the app's rule. "unknown" means the log could not be replayed, or a commit with no
source touched them. The return gate reads it through `returnLogState` (`docs/fix-runs.md`,
"Coming back from Descript").

## Still open

- **One clock.** The roll-up's word clock gives a blocked track clip no time and ignores speed, as
  the app's builder does. Our track clock (`trackSlots`, `trackTauStarts`, and what reads them:
  `remapToSequenceTime`, `trackWordsInSeqTime`, the lints, the partial rebuild's spans) gives a blocked
  clip its length and divides by speed. They disagree for a blocked track clip (a later word at 0.2 s
  against 4.2 s) and for speed ≠ 1 (4.2 s against 2.2 s). On a COMPOSITION a blocked clip takes no
  time, by observation (live test 2026-09-27, `lib/patch-word-edits.ts`) and by the app's own clip
  length (`rendered`, `lib/app-clips.ts`), and our composition clock says so. On a track nobody has
  looked: the choice is one constant (`STRUCK_ON`, `lib/coordinate-clock.ts`), and the lint
  `track-clip-unproven` reports a document that holds either case. For speed the app's parts disagree
  with each other: `rendered` divides by it, the roll-up's builder does not. Pinned as known
  failures in `test/rollup-energy-layout.test.ts`.

- **Old projects.** Projects last rolled up by our old merge keep their stored
  choices until a full rebuild.
