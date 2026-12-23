# What a clip's text is, and what a roll-up is

Two ideas most edits rest on, as rules that hold for every document. Each names the test that holds
it. Where the app's own documents break a rule, that is said too.

## A clip's text

The document stores one string per clip. It means: **words, each with the separator after it**, and
whatever stands before the first word (`ClipText`, `lib/text-of-clip.ts`).

- **A separator is a fact about two words side by side.** Cut between them and it stays with the first.
  So the last separator of a clip is what follows the clip: its *ending* (a space, a paragraph's end).
- **The front** is nearly always empty. A clip the app has cut can start with the separator of a word
  it no longer has (`"\nThe reality"`), or its comma (`", not very"`).
- **A clip with no words holds a blank**, `" "`. The app writes that one (`tq`, `80399.js`: a text that
  comes out empty becomes a space). We wrote `"\n"` until 2026-12-22, a paragraph's end where nobody
  ended one.

| Rule | Test |
|---|---|
| Taken apart and written out again, a text is the same, for every clip of every backup in `test/fixtures` whose text pairs with its words | `clip-text-laws` |
| Cut anywhere and joined (`carveText`, `joinTexts`), a clip has the text and highlights it had | `clip-text-laws` |
| A piece cut again is the piece cut at once | `clip-text-laws` |
| Joining does not depend on the order; a blank adds nothing | `clip-text-laws` |
| Losing its words and getting them back (`reword`), a clip keeps its ending | `clip-text-laws` |
| Any piece, inside the clip or past its ends, says the words the app finds in its span | `clip-text` |

Where they stop:

- **A text with no ending.** The app leaves some (139 composition clips of episode 112), and can put the
  paragraph's end in the wordless clip after it (`"so."`, then `"\n"`; eleven places). Joining keeps
  that break only when the two are joined first. A format fact.
- **One word cut in its exact middle** is in both pieces: the app's rule for a span that meets a single
  word (`lib/word-slice.ts`). A format fact.
- **A clip shortened at its end loses its ending**, and growing it back does not know it. The words
  that come back have the sequence's separators. An undo does know: the History row records the clip.
- **A clip grown past its last word** has that word in the middle now. Its paragraph's end stays only
  if the sequence breaks there too. The app keeps it always. Ours is a choice.
- **A clip whose words all went** forgets what stood before the first. A choice.

## Re-timing

Every clip plays a stretch of its recording at one speed, so moving a time or a word between the
recording and the timeline (`toSource`, `toOutput`, `remapToSequenceTime`) keeps the number of words
and their order, and going there and back changes nothing. `coordinate-clock` holds this over
made-up timelines with sped clips, struck clips and silences.

Not covered: a **track** that plays one stretch of its recording twice. `remapToSequenceTime` puts both
copies of a word where the first clip plays it, and the merge puts each at its own place. No fixture
has such a track. Struck and sped track clips are the open question "One clock" in
[app-rollup.md](app-rollup.md).

## The roll-up

The sequence's text is a merge of its tracks. The merge **walks** along them, choosing who has the
floor, and remembers who had it last. Three things follow.

**It is not pieces put together.** The merge of two halves is not the two merges end to end.

**An edit reaches past itself.** Take a word away and the other speaker can get the floor; their word
then covers the next one, and so on. The smallest case (`rollup-laws`):

```
A:  "a0" 2.8–3.2                "a1" 4.1–4.5      (louder)
B:                 "b0" 3.7–3.9
```

A pauses for under a second and goes on, so the pause is A's, and the text is `a0 a1`. Silence `a0`, and
nobody has the floor when B speaks: the text is `b0 / a1`. The change starts half a second after the
silence ends.

- *Before the edit* the reach is bounded: the merge looks 1 s ahead, and 0.5 s past the start of the
  word it finds there. No change was seen more than 1.6 s back.
- *After the edit* there is no bound. Up to 1.3 s in 1,600 silences on the fixtures, 5.3 s in made-up
  crosstalk. A pause does not stop it either. Of made-up edits before a pause of 3 s or more, 78 of
  12,299 changed a word after it where one track's clip plays through the pause, and 79 of 2,296 where
  no clip does.
- *Why a pause does not.* The merge keeps the place of each track's next word (`nextMatching`,
  `lib/text/app-rollup.ts`) and looks again only once it is past it. Standing on that word, it takes it
  for the next one still. Whether it stands on it or jumped over it depends on what was skipped before,
  and that carries over a pause. With the place looked up afresh the 78 became 0 and the 79 became 25;
  what is behind the 25 is not traced. But the merge then matches the app's own texts (112, 116) less
  well. So this is the app's merge, and it stays.

**A stored text is right when it is *a* merge of the tracks, not when it is ours.** The app and older
rules of ours choose differently in crosstalk. So a stored text is judged by `mergeFaults`
(`seq-stored-vs-rebuilt`): every word is on a track, and none is missing without a reason. A rebuild
after an edit (`spliceRebuild`, `lib/store/partial-rebuild.ts`) must leave another rule's choices alone.

| Rule | Test |
|---|---|
| A text that is our merge is our merge again after any track edit, and after its undo | `rollup-laws` |
| A text by another rule keeps its own separators wherever its words stay side by side | `rollup-laws` |
| The result is a valid merge, by the check the stored one is judged by | `rollup-laws` |
| Nothing changes further back than the merge looks ahead | `rollup-laws` |

The rebuild gets the first by comparing our merge before the edit with our merge after it. Until
2026-12-22 it merged again only within 0.5 s of the edit. That left a wrong word in the text in 5 of
1,600 silences of overlapped words on the fixtures (112 at 4150.71 and 6420.91, 120 at 1091.01 among
them), which the return check then reported as a fault of our tools.
