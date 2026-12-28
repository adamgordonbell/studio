# The clean-up pass: `descript tidy`

After the cut is settled: mute the ums, mute the likes and rights that do no work, shorten the long pauses that do nothing, and
give room to the thoughts a cut pushed together. One page to judge, one edit, one undo.

```bash
descript tidy <episode> --comp <name> --judge page.md            # 1. where it stands, and the page to judge
#   read page.cut.md (the whole cut), then page.md; write marks.json
descript tidy <episode> --comp <name> --marks marks.json         # 2. what it comes to, dry
descript tidy <episode> --comp <name> --marks marks.json --apply # 3. made, with the close calls listed
```

Without `--apply` nothing is saved. It needs current word labels: `descript label <project>` first (local, some minutes an
hour of tape, once).

**The judge is a model that has read the whole cut**, or a person. What a pause or a "like" does depends on what the passage
means, so the page has the words to find each place by, and `page.cut.md` beside it has the cut to judge it from. The command
calls no model. The rubrics are printed on the page: [filler-rubric.md](filler-rubric.md), [pause-rubric.md](pause-rubric.md).
The decisions are made as they stand; the result is listened to once, whole.

## The marks

```json
{ "page": "page.md",
  "mute":  ["3e57a"],
  "keep":  ["9f6fa", "1d367"],
  "space": ["47dda"],
  "close": [{ "id": "9f6fa", "why": "could be a turn" }] }
```

| Part | Means | The rest of the page's |
|---|---|---|
| `mute` | likes and rights to silence | stay, and are not asked again |
| `keep` | long pauses to leave | **are shortened**, to about 0.5 s, as the editor's Trim does it |
| `space` | cuts where two thoughts run together that need room | stay, and are not asked again |
| `close` | decisions that could have gone the other way | |

- **A part that is left out was not judged**, and nothing is done about it. `[]` is an answer: none of them.
- `page` says which page was judged. A pause that has come since was not read, and is left. A `keep` id that is not found stops
  the pass, since that pause would be shortened: write the page again.
- `--mute <ids.json>` takes the likes and rights alone, as a list.

## What it does

| Step | What | Who decides |
|---|---|---|
| 1 | mutes um and uh | the sound: a trusted label, and quiet before the word |
| 2 | mutes like and right | the sound says which may be, the judge which do no work |
| 3 | gives a run-together cut room: over the quiet tape beside it where its row offers enough, else 0.35 s of silence. The report says where the room is loud enough for that to sound like a hole | the judge |
| 4 | shortens pauses of 0.8 s and more | the judge; one these mutes left that was not on the page, over 1.3 s |

- **It is one edit**: one line in History, one undo. It is planned whole, linted and undone in memory first; one that would not be
  given back whole is not made. In the row it leaves, each mute has a row of its own and the pauses have one together.
- **Through the editor when that has the project open** (`edit-comp`'s way, [editor-sync.md](editor-sync.md)), unsaved edits and all.
  A write by somebody else in between refuses it.
- **A trim that would make a new Problems row is left out**, and counted.
- **What was judged and left alone is saved as an Ignore** with `--apply`: the kept pauses, the likes, the cuts. The next page
  does not ask again, and the editor's own trims leave those pauses alone.
- **`--apply` ends with the close calls**: those named in `close`, and those that went against what the page said of them (a mute of
  a word somebody answers, a pause kept in the middle of a thought). Each has its time now, its words and what was done.
- **A trim cuts the middle of a pause**, with any breath in it. `descript edit silence --keep-breaths` goes round a quiet breath, and
  takes a louder one for a sound that ends the pause. It is not the usual way: it changes up to a third of the trims of a whole recording.
- **Slivers are not on the page**: they cannot be judged from words. They are listed with what `edit resolve-slivers` would do.
- **Sequence text from an older rule** has to be rebuilt first, or no mute could be undone. `--apply` refuses and names the command.
- It ends by bringing the transcript and drafts up to date (`--no-sync` leaves them).

## The numbers beside it

It prints, before and after, each speaker's filler rate beside their usual (`descript filler-baseline`,
[filler-removal.md](filler-removal.md#where-they-are-thickest)), and two rates of pauses beside the range of three of our
own published two-host episodes (`lib/pace.ts`; other shows are elsewhere):

| | Usual, a minute |
|---|---|
| pauses of 0.7 s and more inside one speaker's turn | 0.6–0.9 |
| pauses of 1 s and more anywhere | up to 0.23 |

They are counted from the level, 30 dB under the local voice, and set to agree with the speech detector the ranges came from.
`descript lint <project> --composition <name>` prints the same two beside other shows, with the holes and noise in the room. Many pauses are within a few
hundredths of a second of 0.7 s, so a rate that such a small difference would move across the edge is called too near to call.

They say when to stop, not which pause goes. A result under the range has lost pauses the talk needs.

Exit codes: 0 done, 1 refused, 3 some ids were left out.

| Piece | File |
|---|---|
| The command | `cli/tidy.ts` |
| What is muted, given room and shortened | `lib/tidy.ts` |
| The page, the marks, the close calls | `lib/tidy-page.ts` |
| Its two edits, `mute` and `shorten` | `lib/comp-edits.ts` |
| What may be muted | `lib/filler-quiet.ts`, `lib/filler-mutes.ts` |
