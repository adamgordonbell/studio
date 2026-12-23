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

## What History shows

Every edit has a row, made by the editor or by a command, and so has a dismissal (ignore). The log is
append-only and has no length limit: a later write reads it, and an old row can still be undone. A write
whose save failed has no row. What cannot be undone from the log is still in Descript's own commit history.

- **A row shows under the composition it was made in.** What was done while working on another one is not
  this one's history.
- **A dismissal holds in every composition.** It is a judgement on the recording, so the same spot stays
  dismissed in the next draft that plays it ([places-and-addresses.md](places-and-addresses.md)).
- **An undo is worked out when it is asked for**, against the document as it is then, and never kept ahead of
  time: the document can have changed by a way the log does not see (the app, another command). A row is
  greyed with the reason the undo would refuse. The few inverses kept in a row name something with no place
  in time (an effects list, a word and its break).
- **Cuts side by side do not block each other.** A cut can be undone as long as its own span is still
  inside removed material, though the band there has grown.

## The law

For any write, undo gives back the same document; redo gives the document the write made; so too for
several writes one on another. **The same document** is `parting` in `test/undo-harness.ts`: the same bytes,
but for `validity.isAlignmentValid`, which every edit clears (the app pairs texts with the audio again when it
opens the project). `test/undo-exact.test.ts` (small projects) and `test/undo-exact-episode.test.ts` hold every
kind of write in `WRITES` (`test/undo-harness.ts`) to it at random places, for the editor's rows and the
command line's. `test/undo-cases.test.ts` has the cases it found, by name.

An undo can give back only what is still in the document, in the recordings, or in the row. **So a row keeps
what its write destroys**, and a write's opposite destroys as much as the write: silence given back to a
track takes a silence away, and is also the row a redo reads. Both keep the same (`AroundSilence`).

**A new kind of write goes in `WRITES`.** It needs no undo test of its own unless it has its own builder.

What the bytes hold that the audio does not, and what gives it back:

| stored | rule |
|---|---|
| a clip's id | the joined or restored clip has the recorded one (`clip`) |
| a clip's length, to the last bit | the recorded number (`host`), never end − start; a cut that has not moved is undone at its own numbers |
| fades, effects, flags | the recorded clip's |
| a composition clip's text | the recorded text (`said`), if no other word of it was changed since |
| a silenced track clip's text | the recorded words (`text`), and those the silence cut through that no piece holds (`split`) |
| the silences on a track: which, how many side by side, how long; the ids, lengths and closing breaks of the clips beside them | the recorded run (`silences`), where it lies between the same two places of the recording again and is as long |
| breaks in the sequence's text that the tracks lack, or the reverse | `storedTrailing`, `storedAround` |
| what stands on a word (heading, card, layer), struck or not | the recorded place (`anchors`), if it has not been moved to another clip since, and its place among those at the same character (`tie`). Any batch keeps its place in its word |
| where a clip taken whole stood | `before`, and of the clips taken with it that stood between (`ahead`) the first that is back: a command undoes a range a clip at a time |
| a silence beside a silence | one silence, where the two are as long as the recording under them: it grows, and the undo splits it again. Elsewhere it stays its own, or nothing would say where in it the clip was |

## Not given back

- A paragraph's end that giving part of a silence back had made a space. The undo makes it a break again;
  redone, it stays a break. The undo's row keeps the words it silences, not what stood between them and the
  word before. If every silence kept that, undoing one out of order would take back a break set there since.
- The cards, markers, layers and cues of a composition whose last clip is taken: nothing is left for them to
  stand on, so they go, and the undo gives back the clip alone. The row would have to hold them all.
- What a row recorded before 2026-12-24 did not keep (`split`, `silences`, `ahead`, `tie`). It undoes as it did.

Refused, with the reason:

- a track silenced from end to end: a scene names its recording only by its clips, so with none left
  nothing in the document says which recording to give back to it;
- deleting a composition: its row does not hold the composition, since the log is written whole at every
  edit and would carry it each time;
- a cut that shortens a track, and a silence in a composition: no command makes either.
