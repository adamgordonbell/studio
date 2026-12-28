# The clean-up pass: `descript tidy`

After the cut is settled and before the listen-through: mute the ums, mute the likes and rights that do no work, and shorten
the pauses those mutes make too long. One read and one apply, in place of a filler at a time in the editor.

```bash
descript tidy <episode> --comp <name> --judge page.md        # 1. where it stands, and the page to judge
#   read page.md (the rubric is at its top); write the ids to mute to ids.json: ["1a2b3", …]
descript tidy <episode> --comp <name> --mute ids.json        # 2. all of it, dry
descript tidy <episode> --comp <name> --mute ids.json --apply
```

Without `--apply` nothing is saved. It needs current word labels: `descript label <project>` first (local, some minutes an
hour of tape, once).

| Step | What it does | Who decides |
|---|---|---|
| 1 | mutes um and uh | the sound: a trusted label, and quiet before the word |
| 2 | mutes like and right | the sound says which may be, whoever reads the page says which do no work |
| 3 | shortens to 1 s the pauses over 1.3 s that steps 1 and 2 made | the levels |
| after | lists Problems rows that are new or have come up to the fix tier, and slivers with what would be done to each | an ear |

- **Each step is its own save and its own run in History**, with its `descript revert` line printed. A step whose undo would not
  give everything back is not saved, and the pass stops there.
- **The judge is whoever runs it**: a person, or the agent session running the command. The command calls no model. The
  rubric is [filler-rubric.md](filler-rubric.md).
- **Only pauses that hold a word muted in this run are touched.** One that was there before, one put in on purpose, and one
  ignored in the editor all stay. So does one that would make a new Problems row if it were shortened.
- **Slivers are listed, not fixed.** `edit resolve-slivers` does them, and its undo is not proven exact.
- **It prints the episode's rate beside the speakers' usual**, before and after (`descript filler-baseline`, in
  [filler-removal.md](filler-removal.md#where-they-are-thickest)). A guide, not a target: an episode under its usual rate may need no step 2.
- **Sequence text from an older rule** has to be rebuilt first, or no mute could be undone. `--apply` refuses and names the command; a
  dry run goes on as if it had been done.
- It ends by bringing the transcript and drafts up to date (`--no-sync` leaves them).

What it leaves for an ear: the fillers it counts as not offered, the mutes it lists as joined to the word before, crosstalk,
and cut sounds. Exit codes: 0 done, 1 refused, 3 some ids were left out or a later step was refused.

| Piece | File |
|---|---|
| The command | `cli/tidy.ts` |
| Which mutes, which trims, the page | `lib/tidy.ts` |
| What may be muted | `lib/filler-quiet.ts`, `lib/filler-mutes.ts` |
