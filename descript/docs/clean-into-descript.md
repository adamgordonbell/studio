# Clean into Descript

`descript replace-sequence-transcript` puts a corrected transcript back into the project:

```
dump --sequence ──▶ transcript.md ──(corrected outside)──▶ clean.md ──▶ replace-sequence-transcript
```

It corrects what the transcript says about the audio: spelling, capitals, punctuation, paragraphs, two words that are
one, one that is two, a few words that are a few others. It never adds or removes a word of audio. A cut belongs in a
composition (`descript apply`, or the editor).

## The model

- **The tracks hold the words.** Each speaker's recording has a list of timed words, and every sequence and composition
  over it reads that list ([the four layers](document-format.md)). It is what a correction changes.
- **The sequence is a choice of them.** The roll-up (`lib/text/app-rollup.ts`) goes through all the tracks and, where
  people talk at once, keeps one and leaves the other's words out: they are *hidden*. Which are hidden is not stored.
  Every rebuild, ours or the app's, decides it again from the words' spelling, spans and flags and from the energy.
- **Every sequence word has an origin.** `pickedWords(seq)` gives each as a `PickedWord`: the track word itself, with the
  track and index it has there. Nothing downstream works out a word's track from its time.
- **The lift** (`liftCleanToSTT`) says which words each word of the file is, by a text diff inside each speaker's words:
  equal, 1:1, merge (N:1), split (1:N), or N:M shared out in order. New words stay inside the time of the words they replace.
- **The gate** (`preflightGate`) refuses the file, before anything changes, if it has a word no audio says, leaves one out
  (each is named with its time), or shares too few words with the sequence to be a correction of it (`--min-anchor`).
- **The patch** (`patchTracks`) replaces the origin words of each edit in their recording's list. All others, hidden and
  silenced ones too, are the objects that were there.
- **The check** (`replaceTranscript`) rolls the patched tracks up and compares with what was asked. A merge or a split
  changes spans, and so can change which speaker the roll-up keeps. An edit that did not come back as asked is taken back,
  that one alone, and the command names it with its time and why. (`onMiss: "save-and-say"` keeps it and names it.) The
  file then still says what the project does not; `descript sync` brings it into line.

Both sides of the diff are the text the project holds, whoever rolled it up. If that text is not what our roll-up gives
today, the return gate says so before anything is written (`lib/episode/return-gate.ts`).

## The laws

`test/replace-transcript-laws.test.ts` holds them on stored episodes with random corrections, most of them beside hidden
words and at the tracks' cuts; more episodes and more corrections in the exact tier.

1. An untouched dump changes nothing: no edit, and the same project.
2. An edit changes the origin words of the words it names, and no other word's text, time or flags.
3. A hidden word is identical after any edit.
4. A word under a silence, or played by no clip for any other reason, is identical after any edit.
   (`test/clean-keeps-silenced-words.test.ts` has this for `repair-timings`, `insert-words` and `carry-transcript` too.)
5. A 1:1, capitals or punctuation fix always comes back, unless it makes a word a filler or stops it being one: the
   roll-up treats fillers differently.
6. What is saved reads back as the file asked, but for the edits named as taken back.

## Limits

- The words of a split share the time by their length on the page, not by the audio.
- Words merged over a cut in the track take the time of those before the cut: no clip plays both sides.
- A paragraph break at a change of speaker is the sequence's, not the track's. The roll-up writes it.
- A recording used by several sequences is corrected in all of them, and each is rolled up again.
