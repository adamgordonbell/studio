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
| ▲ Fix | crosstalk the spread left · suspect gap (missing word) · any `error` row |
| ● Check | continuer · filler (high, rescued) · no-breath seam · sliver to listen · wordless clip that is not a clean pause (any length; `lib/pause-piece.ts`) · a cut through a sound, even with its fix on it (an edge move, a spread, a mute of the other speaker: "bleed", a Close seam): listened to before the fix is taken · any rule not named here |
| ○ Info | cut between two words spoken with no gap · tight seam · silence · sequence (`seq-*`) warnings · piece of a pause (source in order, silence on every track bar an adjoining speaker's breath, no track word) · planned slivers (absorb, delete, keep) when there are no labels to judge by · contiguous split · trim candidate · alignment warnings |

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
  
## Later
- **Reviewed state.** Rows you pass while listening count as reviewed, so To do drops as you go.
  
- **Density strip.** Show where the open Fix rows cluster on the timeline.
  
- **CLI tiers.** `just descript lint` should print the tier too. The rule is in `lib/fst/tier.ts`, but some inputs (the sliver plan) are only computed in fst-serve today.
