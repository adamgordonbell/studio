# FST problems panel: View · Tier · Type
Status: built 2026-12-04. Rule: `lib/fst/tier.ts`. Panel: `client/widgets/problems.ts`.
## Why
On one long interview's working draft, after the batch steps, the panel held 326 open rows behind six controls with three click behaviours: cycling group chips, solo/⌘-toggle type chips, a cycling confidence chip, default-off ignored/resolved chips, a history toggle, and a sort chip that came and went. Nothing answered the first question: **what still needs me?**
## The three controls
1. **View: To do · Done · History.** To do is open rows. Done is resolved (✓, with ↩ revert) and ignored (✗, with un-ignore) together, and the sort toggle lives there. History is the action log.
  
2. **Tier: ▲ Fix · ● Check · ○ Info · All.** To do only. Opens on Fix. All is every open row in time order, for one pass through the episode.
  
3. **Type chips.** Only the types in the current view, with counts. Click = only this type; click again = all types.
  

Confidence is not its own control. A low-confidence label moves the row down one tier, and the row shows ⚠ low. Rescued (imprint-vouched) keeps its tier and shows ↺ resc.

Explanations are hover titles on each control and badge.
## What goes in each tier
**Fix = you will hear it.** Fillers are never Fix.

| Tier | Rules |
| --- | --- |
| ▲ Fix | crosstalk the spread left · suspect gap (missing word) · every cut through a sound (with or without its fix on the row: an edge move, a spread, a mute of the other speaker, a Close seam; also between two words spoken with no gap) · any `error` row. A cut that only grazes the word the clip keeps (on its boundary, or ≤ 50 ms inside its far edge) is no row at all, unless the other speaker sounds within 0.25 s of it: `GRAZE` in `lib/lint/rules/tau-cut-sound.ts`. The edge move a row carries may shave a word's tail or onset (under 80 ms and under a third of the word: `SHAVE_MAX`, the tiles overrun the audio) and, with nothing quiet near, may land in the trough between two sounds when it is 15 dB under the word (`DIP_DB`); a row with no such move gets the clean cut points a few words each way (a pause, or a clear dip, out to the sentence ends) from `descript problems show <id>`, each as a ready `descript edge … --to-word` command |
| ● Check | continuer · filler (high, rescued) · no-breath seam · sliver to listen · wordless clip that is not a clean pause (any length; `lib/pause-piece.ts`) · any rule not named here |
| ○ Info | tight seam · silence · sequence (`seq-*`) warnings · piece of a pause (source in order, silence or noise on every track, no track word) · planned slivers (absorb, delete, keep) when there are no labels to judge by · contiguous split · trim candidate · alignment warnings |

Low confidence moves Fix → Check and Check → Info. It never moves an `error`.

The server stamps the tier on each `/lint` row, so the rule lives in one place.
## Example counts (the same draft, 2026-12-04; "loud cut" was tau-energy-cut, since replaced by tau-cut-sound)
| Tier | Rows |
| --- | --- |
| ▲ Fix | 83: loud cut 46, crosstalk 15, suspect gap 13, bleed 9 |
| ● Check | 201: no-breath seam 70, filler 62, continuer 49, sliver 14, loud cut 6 |
| ○ Info | 42: low-confidence filler 24, tight seam 16, silence 1, sequence 1 |
## Batch buttons
- **Remove all fillers.** Solo a filler type. Check holds high + rescued. Low-confidence fillers sit in Info, so soloing a filler type there is the supervised low batch.
  
- **Resolve slivers.** Solo sliver in Info.
  
- **Remove all slivers.** Solo sliver in Check, which holds the listen rows.
  
- **Trim silences.** Solo silence in Info.
  
## Keys
The list is `KEYMAP` in `client/main.ts`, and which row a press fires is `client/keymap.ts`; the triage keys act on the armed finding, never on a stale cursor.

| Key | Does |
| --- | --- |
| `n` / `p`, F8 / ⇧F8 | next / previous finding, armed |
| Space | play or pause; with a finding armed, only its stretch |
| `x` or `i` | ignore the finding and go to the next; on an ignored row, bring it back |
| `f` | the row's first button, whatever it offers |
| `m` | silence a filler in place, length kept |
| `1`-`9` | answer the row's question; on a row without one, `1` / `2` play the stretch from one track alone |
| `l` | loop the armed stretch |
| ⌫ | delete or silence the selection, else remove the clicked clip |
| ⌘Z | undo |
| `g`, `r` | spectrogram on the next source lane; raw-edit layers |
| Esc | let go of one thing: the selection, the clip, the source lane, the armed stretch |

## From the command line
`descript problems` is the same panel for a person or an agent at a terminal (`cli/problems.ts`): `list`, `show <id>` (context with the edge marked, the tiler's word tiles with times, both tracks' levels, and every option as a ready command), `resolve`, and `fix` (every row whose own option is one mechanical step: an edge move, a mute, a seam close, a spread; `--list` first). The edits behind them are plain commands by time that any task can use: `descript edge` (one clip edge to a sequence time, a shift, the neighbour with `--to seam`, or a word boundary with `--to-word`), `descript mute`, `descript cut`, `descript spread` (`cli/fst-ops.ts`). All post to the panel's own routes, so they land in History. After a change, `show <id>` says whether the row is gone and lists the rows within 3 s, marking any the change made. The loop for an agent: `.claude/skills/fix-cuts/SKILL.md`.

## Later
- **Reviewed state.** Rows you pass while listening count as reviewed, so To do drops as you go.
  
- **Density strip.** Show where the open Fix rows cluster on the timeline.
  
- **CLI tiers.** `just descript lint` should print the tier too. The rule is in `lib/fst/tier.ts`, but some inputs (the sliver plan) are only computed in fst-serve today.
