---
name: fix-cuts
description: Work through a Descript composition's Problems rows (cut through a sound, seams, gaps, crosstalk) from the command line with the FST server running - mechanical fixes first, then each remaining row read, decided, edited by time, and rechecked. Use when asked to fix the cuts, clear the problems list, or clean up a composition's edits.
argument-hint: <composition> [--rule cut-sound]
---

# Fix cuts

Run from `descript/` (or `just descript …`). Every command talks to the running FST server
(`$FST_URL`, default port 8772) and acts on the project it has loaded. Every edit lands in History
and is undone there. Pass `--comp <name>` every time. Touch no row outside that composition.

## Loop

1. `descript problems fix --comp <c> [--rule cut-sound] --list` shows what has a one-step mechanical
   fix (an edge move, a mute, a seam close, a spread). Run it without `--list` to apply them, one
   save each.
2. Work through each remaining row (`descript problems list --comp <c> [--rule …]`):
   - `descript problems show <id> --comp <c>`. Read the clips either side, the context (✂ marks the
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
| move a clip edge | `descript edge --comp <c> --clip <id> --edge start\|end --to <seq time\|+s\|-s>` |
| edge to a word boundary (drop or keep words) | `… --to-word "<words>" --before\|--after` (lands in the pause, else the quietest point within 120 ms; words said twice near the edge are refused and listed, `--word-at <seq time>` picks one) |
| close a seam (the removed sliver plays again) | `… --to seam` |
| silence one speaker | `descript mute --comp <c> --at <seq time> --span <s> --speaker <name>` |
| remove composition time | `descript cut --comp <c> --from <comp time> --to <comp time>` |
| part overlapping speakers | `descript spread --comp <c> --at <seq time> --first <speaker> [--span 1]` |
| a row's own offer | `descript problems resolve <id> --move-edge\|--mute <s>\|--close-seam\|--spread <s>-first\|--ignore --comp <c>` |
| a row's edge, anywhere | `descript problems resolve <id> --edge-to <…> \| --edge-to-word "<w>" --comp <c>` |
| find a place, or read a stretch | `descript plays --comp <c> --quote "<words>"` \| `--from <t> --to <t>` |
| check a mute, or see how loud a track is | `descript level --comp <c> --from <seq t> --to <seq t> [--speaker <name>]`: each track as edited and as recorded |
| show the owner a place | `descript goto --comp <c> --at <comp t>` \| `--seq <seq t>`: moves the editor window already open |
| put back words not next to any clip | edit the draft, then `descript apply --restore` |

Composition times are what `list` shows. Sequence times are what `show`'s timeline and word tiles show.
`--to <time>` gives full control when no word boundary fits.

When nothing above fits, the escape hatch is `descript edit-comp <project> --comp <c> <edits.json>`
(each clip by its id, from `--list` or a receipt; dry run and save gate first, `--apply` to save). Never run ad-hoc
scripts against the document.
