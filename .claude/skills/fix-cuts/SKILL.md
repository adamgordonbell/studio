---
name: fix-cuts
description: Work through a Descript composition's Problems rows (cut through a sound, seams, gaps, crosstalk) from the command line with the FST server running - mechanical fixes first, then each remaining row read, decided, edited by time, and rechecked. Use when asked to fix the cuts, clear the problems list, or clean up a composition's edits.
argument-hint: <composition> [--rule cut-sound]
---

# Fix cuts

Run from `descript/` (or `just descript …`). Every command talks to the running FST server
(`$FST_URL`, default port 8772) and acts on the project it has loaded. Every edit lands in History
and is undone there. Touch no row outside the composition.

Somebody at the editor's page can load another project at any time, so say which one you mean: run
`descript open` first, check it is the right project, and pass its id as `--project <p>` and the
composition as `--comp <c>` every time. An edit without them is refused, and so is any command that names
another project than the one loaded. Do not load a project over the owner's: ask.

## Loop

1. `descript problems fix --project <p> --comp <c> [--rule cut-sound] --list` shows what has a one-step mechanical
   fix (an edge move, a mute, a seam close, a spread). Run it without `--list` to apply them, one
   save each.
2. Work through each remaining row (`descript problems list --project <p> --comp <c> [--rule …]`):
   - `descript problems show <id> --project <p> --comp <c>`. Read the clips either side, the context (✂ marks the
     edge), the word tiles with their times (the tiler's, not Descript's), the levels and tiler rows,
     and the refused reasons.
   - Decide. Inaudible rows get `--ignore`: a word-final decay, or a breath under about -33 dB.
     Otherwise pick the option that leaves the composition reading sensibly and sounding clean.
     You may drop or keep a whole phrase: move the edge N words (`descript edge … --to-word`).
   - Apply the printed command exactly as `show` gives it.
   - Read the receipt it ends with; nothing needs reading again. `rows` says `<id> fixed`, or `not
     fixed: still there, as <new id>`, and lists each `NEW` row the edit made: show that row and handle
     it. `undo` is the command that takes this one edit back.
3. The receipts' `then` lines are what is owed to the episode's files (`descript sync`, `descript
   pull`). Run them once, after the last edit.
4. At the end, run `descript check <episode>`.

## The generic edits (any row kind, or none)

| Need | Command |
| --- | --- |
| move a clip edge | `descript edge --project <p> --comp <c> --clip <id> --edge start\|end --to <seq time\|+s\|-s>` |
| edge to a word boundary (drop or keep words) | `… --to-word "<words>" --before\|--after` (lands in the pause, else the quietest point within 120 ms; words said twice near the edge are refused and listed, `--word-at <seq time>` picks one) |
| close a seam (the removed sliver plays again) | `… --to seam` |
| silence one speaker | `descript mute --project <p> --comp <c> --at <seq time> --span <s> --speaker <name>` |
| remove composition time | `descript cut --project <p> --comp <c> --from <comp time> --to <comp time>` |
| part overlapping speakers | `descript spread --project <p> --comp <c> --at <seq time> --first <speaker> [--span 1]` |
| a row's own offer | `descript problems resolve <id> --move-edge\|--mute <s>\|--close-seam\|--spread <s>-first\|--ignore --project <p> --comp <c>` |
| where fillers are thickest | `descript problems list --rule filler --dense --comp <c>`: the worst stretches in context, with the ids to mute |
| fillers free to mute | `descript problems list --rule filler --mutes --comp <c>`: `auto`, the um / uh, as one command; `judge`, each like / right / hmm in its sentence, to choose by id; `unsafe`, with why. `--json` has more context for each |
| fillers | `descript problems resolve <id> [<id> …] --mute --project <p> --comp <c>`: silent on their speaker's track, the pause stays; then `--rule silence` rows with `--trim`. Several are one write, and the receipt gives each its row, to take one back alone. `--ids <file.json>` reads the ids from a file. `--cut` only where a mute will not do |
| a row's edge, anywhere | `descript problems resolve <id> --edge-to <…> \| --edge-to-word "<w>" --project <p> --comp <c>` |
| find a place, or read a stretch | `descript plays --project <p> --comp <c> --quote "<words>"` \| `--from <t> --to <t>` |
| check a mute, or see how loud a track is | `descript level --project <p> --comp <c> --from <seq t> --to <seq t> [--speaker <name>]`: each track as edited and as recorded |
| show the owner a place | `descript goto --project <p> --comp <c> --at <comp t>` \| `--seq <seq t>`: moves the editor window already open |
| put back words not next to any clip | edit the draft, then `descript apply --restore` |

Composition times are what `list` shows. Sequence times are what `show`'s timeline and word tiles show.
`--to <time>` gives full control when no word boundary fits.

When nothing above fits, the escape hatch is `descript edit-comp <project> --comp <c> <edits.json>`
(each clip by its id, from `--list` or a receipt; dry run and save gate first, `--apply` to save). Never run ad-hoc
scripts against the document.
