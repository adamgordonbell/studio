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
| may it be saved | `saveGate` | reads the document, not the edits |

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

Some row of a write takes back all of it. A write has a row for each finding it cleared, with the stretches
near that finding. The check after a write also clears findings far from the edit, and their rows hold nothing
to undo: what no finding's row holds goes in one more row, with no finding (`rowsForWrite`). A clip's edge moved
by less than a stretch is long (0.02 s) has no lanes, and is kept as the parts of the document it changed.

The stored shape is `LOG_VERSION` 1. New fields are optional and say from which date they are recorded; a
row without them undoes as it did when it was written.

Undo is a new write: `computeRevert` finds the recorded stretches in the document as it is now, and
refuses when they are not as the row left them. Then the pieces are joined into the recorded clips
(`lib/fst/rejoin.ts`). Redo is the undo of the undo's row.

## Whose edit ⌘Z takes back

⌘Z and ⌘⇧Z take the editor's edits and pass over a command's, wherever it lies in the log: the person at the
keys did not make it. History (↩) takes back any row.

A row says who made it (`maker`, since 2026-12-28): `editor`, or the command by its name. Every write to the
server carries it (`EditCommon.maker`), and a command that saves by itself puts it on its rows (`byCommand`,
`cli/live-edit.ts`). It is the page that says `editor`, whichever tab, so an edit from another tab, or from
before a reload or a restart, is still the editor's. A write that does not say is nobody's.

**Rows from before then are nobody's too.** A command that went through the server (`edge`, `mute`, `cut`,
`spread`, `problems resolve`) left the same row as a button, so nothing in an old row tells the two apart.

The editor's edit may have a command's on top of it. Its undo is worked out on the document as it is, as any
undo is, and is right or refused with the reason; the command's edit holds either way
(`test/undo-beside-command-exact.test.ts`). With nothing of the editor's left, the key does nothing: it never
goes back to "the document before", which may be the one before a command.

↩ on a command's row, pressed in the editor, is an edit of the editor's: ⌘Z after it puts the command's back.

## What History shows

Every edit has a row, made by the editor or by a command, and so has a dismissal (ignore). The exceptions
are the ones `lib/fst/fix-ops.ts` marks `history: none`: `adopt-rollup` and most lint repairs
([lints.md](lints.md)). The log is
append-only and has no length limit: a later write reads it, and an old row can still be undone. A write
whose save failed has no row. What cannot be undone from the log is still in Descript's own commit history.

- **What one command did is one line** (`lib/fst/history-runs.ts`, `history-lines.ts`): the command, how many edits, and from where to
  where they play. It opens to its rows, each with its own ↩. The line's ↩ takes back all of the run that is still
  in effect, as one write, by the engine of `descript revert --run` (`undoRows`); it is refused when the text would not be
  back as it was before the run, and says which rows it could not take. That undo is a line too, with its own ↩,
  and ⌘Z takes back the whole of it, or nothing (`test/undo-run-exact.test.ts`). A run is known by its rows' run id,
  and as a command's by `maker`, or in an older log by the text it keeps from before the run (`runStamp.pre`); a run
  of one edit is a plain row with the command's name on it.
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
| which audio it was, after a spread before it or across its edge | the audio just before and after each end, on every track (`ends`, `lib/fst/track-ends.ts`) |
| which clip, where several play the same | the clip it was given back to (`to`) |
| a composition clip's text | the recorded text (`said`), if no other word of it was changed since |
| a silenced track clip's text | the recorded words (`text`), and those the silence cut through that no piece holds (`split`) |
| the silences on a track: which, how many side by side, how long; the ids, lengths and closing breaks of the clips beside them | the recorded run (`silences`), where it lies between the same two places of the recording again and is as long |
| the space between a silence and the word before it, where the undo of audio given back made a break of it | the recorded space (`parted`), while the break is still the one the undo left: one set since stays |
| breaks in the sequence's text that the tracks lack, or the reverse | `storedTrailing`, `storedAround` |
| what stands on a word (heading, card, layer), struck or not | the recorded place (`anchors`), if it has not been moved to another clip since, and its place among those at the same character (`tie`). Any batch keeps its place in its word |
| where a clip taken whole stood | `before`, and of the clips taken with it that stood between (`ahead`) the first that is back: a command undoes a range a clip at a time |
| all that stands on a composition's clips, when the last of them goes: cards, headings, layers with their scenes, their order and their cues | the recorded lists (`wentWith`), each member before the one it stood before |
| a silence beside a silence | one silence, where the two are as long as the recording under them: it grows, and the undo splits it again. Elsewhere it stays its own, or nothing would say where in it the clip was |

## A pause in a composition

`edit-comp`'s `pause` puts silence where two clips of a composition meet (`lib/comp-pause.ts`). It is an
`insertTaus` of one gap: a clip with a length and no recording (`lib/spacer.ts`). Everything after it plays
that much later. Markers and cards name clips, not times, so none of them is written, and the sequence and
its tracks are not touched.

There were two ways to do it:

| | A gap | A clip of quiet tape |
|---|---|---|
| The app | has it of its own ("Add gap clip"); cuts made in the app are full of them | plays it like any clip |
| Silence trim | leaves it: a clip with no recording is a pause somebody asked for | cannot tell it from a pause to shorten, and shortens it |
| Slivers | does not look at it | under half a second with no words is what the rule looks for, so it is reported |
| Undo | one clip out, by its id | a clip of a recording, which a row holds as spans of its source |
| Sound | digital silence | the room, if the recording has one |

Only the last row is for the tape, and it depends on the recording. Tracks that went through a noise gate
are near digital silence between words, so there is nothing to match, and the gap is the one no pass can
mistake for residue. Where the room can be heard, a silent gap is a hole in it, so `export-wav` puts a quiet
moment of the tape beside it under the gap (lib/audio/room-fill.ts), and the editor plays it so
(client/room-under.ts), as it does where every track is muted at once; the project keeps the gap. An export from the app still has it silent, and the dry run says
when it may sound like a hole. The editor has only the window it plays to look for quiet in (up to 60 s), so it can
use another moment than the export, or find none.

What a pause does not mend is a cut through sound. A clip that stops at speech level is masked by the next
one; beside silence it is bare. The dry run gives the level right at the cut on both sides and says so.

The passes that shorten silence measure the quiet on each side of a gap by itself (`outsidePauses`,
`lib/audio/render.ts`). Counted as one stretch, a pause of 0.35 s between two short quiet ends made a
silence over the limit, and the pass took from the ends what the pause had added.

A gap has no source, so no lane can hold one. Its row has the inverse stored: take out the clip of that id
(`invertGaps`, `lib/fst/action-log.ts`), and to do it again, put that clip back before the one that followed
it. Neither names a time.

A draft does not write pauses down. `check`, `pull` and `apply` neither see one nor move it, and a rebuild
drops it, so `build --replace` refuses, naming the `edit-comp`, as for any edit made by ear.

### From the editor: space at a cut, and a split

The editor makes the same gap, with two edits of its own (`lib/fst/space-edits.ts`), so they are on the page at
once and their hash is the server's:

- `space` puts one in at a join, changes its length, or takes it out at zero. It names the gap, or the clip
  after the join. The limits are `pause`'s. A longer gap made in the app may only get shorter.
- `split` makes two clips of one at an instant of its recording, with a gap between them if asked. The place is
  the nearest one between words (`splitSpot`), so not always where the pointer was.

A gap's resize is undone by the length it had. A split is undone by the parts it replaced, and refused in
History if that place has changed since.

A split with nothing between its clips changes nothing that is heard, and lint says so
(`tau-contiguous-split`, info). No save, reload or other edit joins the two again. These do:

| | |
|---|---|
| that row's Merge, and `lint --fix` | both clips into one |
| `edit merge-contiguous`, alone or as a step of the build | every such pair of the composition |
| undo of an earlier cut or trim beside it | the piece it puts back is joined to the clip it came from |

## Not given back

- What a row recorded before 2026-12-24 did not keep (`split`, `silences`, `ahead`, `tie`,
  `parted`, `wentWith`). It undoes as it did.
- The same for `ends` and `to`, kept since 2026-12-26: an older cut with a spread across its edge since can
  still come back short.

Refused, with the reason:

- a merge of clips (or its undo) where the clip was edited since: its row holds the clips whole, and would give
  back what was cut or silenced after it;
- a layer whose audio was moved or silenced since;
- a track silenced from end to end: a scene names its recording only by its clips, so with none left
  nothing in the document says which recording to give back to it;
- deleting a composition: its row does not hold the composition, since the log is written whole at every
  edit and would carry it each time;
- a cut that shortens a track, and a silence in a composition: no command makes either.

## Edits as commands, and their shadow

An edit as asked for names a clip or a time, which holds for one version of the document. A **command**
(`lib/fst/commands/`) names the recorded audio instead, so it can be made on a newer version. One is
saved by way of its command only when it was made with no connection and the project has changed since
([editor-sync.md](editor-sync.md)). `descript fst --shadow` tries them on real work: once an edit is made,
answered and recorded, a worker thread makes it again as a command on a copy and compares what is heard and
said (`cli/fst/shadow.ts`). Each edit leaves a line in `.fst-shadow/<project>.jsonl`:

| `is` | |
|---|---|
| `same` | the command came to the same |
| `different` | it was made, and something else is heard: `where` |
| `conflict` | the edit was made and its command would not have been: `why` |
| `no command` | an edit commands do not cover yet, such as a spread, or the undo of one |
| `failed`, `left out` | the shadow broke on it, or had too many waiting |
