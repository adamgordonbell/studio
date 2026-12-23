# Edits and undo

An **edit** is a value: one of the kinds in `Edit` (`lib/store/types.ts`), addressed to a clip, a
sequence or a composition. A write is a list of them. The list does nothing by itself; five functions
read it.

| what is asked | function | gives |
|---|---|---|
| do it | `applyEdits(p, edits)` (`lib/store/apply-edits.ts`; `HANDLERS` is the one list of kinds) | the document after |
| plan on it | `begin(p).run(edits).sketch` (`lib/store/txn.ts`) | the clips after, and nothing a batch does once |
| what did it do | `recordOfWrite(op, { pre, edits })` (`lib/fst/recorded-row.ts`) | what its row keeps |
| how is that undone | `reversalOf(row)`, then `computeRevert(p, row)` (`lib/fst/resolved.ts`, `revert.ts`) | edits, or a reason |
| may it be saved | `lintForSave` | reads the document, not the edits |

## A batch

Some work is done once for a batch, against the document it began from: keeping headings and cards on
their words, rebuilding a sequence's words after a track cut, finishing. So a batch planned in parts is
a `Txn`: `begin(p).run(a).run(b).commit()` is `applyEdits(p, [...a, ...b])` with one rebuild for each
sequence, at the end. A track cut whose batch asks for no rebuild does not commit. Laws:
`test/txn.test.ts`.

`applyEdits` has one option, `share`: the result shares with the input what the batch did not touch.

## A row

A row is reversed one way, and `Reversal` says which: by its **lanes** (which stretches of which
recording were cut, silenced, given back or muted), by **edits** kept with it (a merge, a text), by a
**spread**'s plan, or not at all, with the reason. Writers give a `Reversal` and readers get the same one
back. `AppliedLane` is a union by kind and by whose clip it was, so a field a kind does not have is a
type error, and `parse-action-log.ts` checks a stored row against the same table.

The stored shape is `LOG_VERSION` 1. New fields are optional and say from which date they are recorded; a
row without them undoes as it did when it was written.

Undo is a new write: `computeRevert` finds the recorded stretches in the document as it is now, and
refuses when they are not as the row left them. Then the pieces are joined into the recorded clips
(`lib/fst/rejoin.ts`). Redo is the undo of the undo's row.

## The law

For any write, undo gives back the bytes; redo gives the bytes of the write; so too for several writes
one on another. `test/undo-exact.test.ts` (small projects) and `test/undo-exact-episode.test.ts` hold every
kind of write in `WRITES` (`test/undo-harness.ts`) to it at random places, for the editor's rows and the
command line's. `test/undo-cases.test.ts` has the cases it found, by name.

**A new kind of write goes in `WRITES`.** It needs no undo test of its own unless it has its own builder.

What the bytes hold that the audio does not, and what gives it back:

| stored | rule |
|---|---|
| a clip's id | the joined or restored clip has the recorded one (`clip`) |
| a clip's length, to the last bit | the recorded number (`host`), never end − start |
| fades, effects, flags | the recorded clip's |
| a composition clip's text | the recorded text (`said`), if no other word of it was changed since |
| a silenced track clip's text | the recorded words (`text`) |
| breaks in the sequence's text that the tracks lack, or the reverse | `storedTrailing`, `storedAround` |
| what stands on a word (heading, card, layer) | the recorded place (`anchors`), if it has not been moved to another clip since |
| where a clip taken whole stood | `before` |
| a silence beside a silence | one silence, where the two are as long as the recording under them: it grows, and the undo splits it again. Elsewhere it stays its own, or nothing would say where in it the clip was |

## Not given back

- `validity.isAlignmentValid`: every edit clears it.
- The order of keys in a clip the app wrote.
- The last bit of a length, now and then, in a redo.
- A caret inside a word goes to the word's start with the first edit of any kind.
- After a silence was given back in part and that was undone: how many silences lie side by side, and
  which of two ids a clip beside them has once redone. The length is exact.
- The id of a clip whose start is silenced beside a silence that is not as long as the recording there (the
  app cuts time out as well): the new silence takes it. Undoing a silence puts the id back; undoing
  a silence *given back* does not.
- A word with a silence inside it that leaves less than half of it on either side: it comes back as the
  recording's alignment has it, without its capital or comma.
- After part of a silence was given back and *that* was undone: the break at the end of the clip beside it.
  The row of a silence given back holds the stretch and no text.
- A card or layer on a struck clip, when words under it are silenced and given back: it can stand some
  words off.
- `apply-strikes` drops slivers under a frame, which no row records: the clip comes back in pieces
  (`test/undo-strikes-exact.test.ts`).

Refused, with the reason:

- a track silenced from end to end: the project no longer lists it, since a scene names its recording
  only by its clips;
- deleting a composition (its row does not hold the composition);
- a cut that shortens a track, and a silence in a composition: no command makes either.
