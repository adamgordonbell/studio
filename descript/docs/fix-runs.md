# Fix runs: automatic fixes that can be undone by type

`descript fix-run` applies cleanup fixes to an episode's project without a person choosing each change, checks the episode after each one, and takes a fix back at once if it made things worse. `descript revert --op <type>` takes every run of one fix type back later. This page covers what a run is, what the fix table says, how undo by type works, and what is **not** guaranteed.

## What a run is

A **run** is what one command did for one fix type: the action-log rows (`lib/fst/resolved.ts`) that share a run id (`runStamp` on the row). `descript edit`, `descript lint --fix` and `descript fix-run` all stamp their rows this way, one run per op. The first row of a run also carries a **fingerprint** of the document's text from before the run (`lib/fst/run-check.ts`): a hash and count of the track clips, of each sequence's stored text, and of each composition's text. Rows recorded before run ids existed are grouped the old way, as neighbouring rows of one op within 20 s.

```bash
just descript fix-run <project|episode> --ops remove-continuers,redact-bleeds            # dry run
just descript fix-run <project|episode> --ops remove-continuers,redact-bleeds --apply    # one commit per kept op
```

For each op, in the table's order whatever order they are given in (`lib/fst/fix-run.ts`):

1. Apply it in memory and record its rows as one run.
2. Judge the result against the state before it. Two things are judged. The first is the episode chain check, when an episode's `data.toml` names the project: *sequence = transcript* and *composition = draft*, computed in memory (`lib/episode/chain-check.ts`). Each fix is judged against the files as `descript sync` / `descript pull` would leave them after it, so a fix is not blamed for words it was meant to remove. The second is the doc-only lint counts.
3. **Worse** means one of three things. A link that held now fails or can no longer be checked. A link has more places that differ than it had. Or lint reports more error-severity findings. Warnings are reported, not judged.
4. If the result is not worse, keep it. With `--apply` that means one commit `studio: <op>`, the run recorded, and the project reloaded for the next op.
5. If it is worse, undo the run with the revert engine (`lib/fst/undo-rows.ts`, the same code `descript revert` runs), run the self-check (below), report the result, and carry on from the document as it was before the op. Nothing of an undone op is saved.
6. A refused undo or a failed self-check **stops** the run.

The run never does a full rebuild. An op whose batch re-merges the sequence beyond its own spans is refused mid-run, and the table never lets one in. The output is one line per op: applied / undone / nothing / skipped / failed, the row count, the chain before and after, and lint errors before and after.

## The fix table

`lib/fst/fix-ops.ts` is the single source: one row per edit op and per lint rule with a fix. `test/fix-ops.test.ts` fails if an op or a fixable rule has no row, so a new op has to be classified before it can be added.

| Column | Meaning |
|---|---|
| `writes` | Which layers the fix changes: track clips, track text, sequence, composition. |
| `rebuild` | How the sequence text is re-derived. `none`. `partial`: only spans around changed words, the default. `spans`: known spans re-merged where no word changed. `full`: the whole sequence. `spans` and `full` rewrite stored text where no row records it. |
| `history` | What the action log keeps. `rows`: lanes located by recording time. `inverse`: a stored inverse that names clip ids or a composition. `partial`: clip changes only. `none`: nothing to undo. |
| `undoExact` | `proven`: a named test applies the fix to the fixture, undoes it the way `revert` does, and gets the clips (to the bit), the stored sequence text and every composition's text back. `unproven`: nobody has shown that. `none`: there is no undo. |
| `auto` | May run without `--allow-unproven`. Only `proven` rows may be `auto`. |

No track silence is automatic. `remove-continuers`, `silence-fillers` and `redact-bleeds` come back exact in the cases `test/revert-exact.test.ts`, `test/undo-keeps-stored-breaks.test.ts` and `test/editor-undo-exact.test.ts` drive, but `test/undo-continuers-exact.test.ts` finds a case they do not: when the silence takes a word whose track text ends in a paragraph break that the stored sequence text lacks, the undo writes that break into the stored text. The self-check catches it.

`remove-fillers` (composition cuts) is measured but not proven. `test/undo-comp-cut-exact.test.ts` shows its undo brings back every word and text layer but leaves each cut clip in flush pieces (an `it.fails` case). Every other op is `unproven` or `none`. Any `unproven` op can still be run by name with `fix-run --allow-unproven <op>`, and the output marks it "undo NOT guaranteed".

## Undo by type

```bash
just descript revert <project|episode> --op redact-bleeds            # dry run: what would be undone, what blocks it
just descript revert <project|episode> --op redact-bleeds --apply
```

This takes every run of that op that still has rows in effect, newest first, through the same engine and refusals as `--run N`:

- a composition rebuilt since;
- a composition built on top since (allowed with `--built-on-ok`);
- whatever `computeRevert` refuses;
- a **sequence-text rewrite since the run**, read from the project's commit log (below).

Then it runs the self-check on each run it leaves wholly undone. One commit is saved for the lot.

**The self-check.** When a run has been wholly undone, the text is fingerprinted again and compared with the fingerprint on the run's first row. A difference is printed layer by layer (for example: `sequence "…" text: differs from before the run (N words before, N now: same count, different words, breaks or punctuation)`) and the undo is **not saved** unless you pass `--force-inexact`. The editor's ⌘Z runs the same check when an undo completes a CLI run, and logs `[self-check-failed]` on a mismatch.

The comparison is only fair when nothing done after the run is still in effect. If later work on a composition is still in effect, the tracks, the sequence and the other compositions are still compared. If later work on a track or the sequence is still in effect, the check is skipped and says why. That includes undoing an *earlier* run of the type after a later run of another type, because the fingerprint was taken with the earlier run applied.

**The rewrite barrier.** An undo re-merges only the spans around the words it restores. Words that a later full rebuild or span repair re-merged elsewhere stay as that rewrite left them, so the stored text cannot come back exactly. `revert` therefore refuses a run if a later commit's note is one of the `SEQUENCE_REWRITE_NOTES`: `restore-alignment`, `replace-sequence-transcript`, `carry-transcript`, `repair-timings`, or `seq-rewrite`. `lint --fix` adds `seq-rewrite` to its note when a fixed rule rewrites stored text (`seq-stored-vs-rebuilt`).

`--past-rebuild` undoes the run anyway. The audio comes back to the bit, the text is merged the way the roll-up writes it now, and the self-check is skipped. Refusing by default matches how `revert` already treats builds on top (`--built-on-ok`): the undo would change the project in a way the command cannot promise, so you have to ask for it by name. The commit log is used rather than a marker in the local action log because it travels with the project and also records commits made on another machine.

## What is not guaranteed

- **Exactness for any op not marked `proven`.** That covers composition cuts (`remove-fillers`, `silence`), merges, spreads, slivers, strikes and every lint fix.
- **`lint:track-speaker-change-break`** (`setTrackWords`) records no row at all, so revert cannot undo it.
- **A run undone out of order with other work still in effect.** The undo itself works, because rows locate their material by recording time. The exception is rows that name clip ids (a merge's inverse, a spread's spacers): those pieces stay split. The self-check is skipped in these cases, so exactness is not verified.
- **Edits the log does not hold.** Edits in the Descript app and commits from another machine are not seen until the self-check compares text. App edits are not treated as rewrite barriers.
- **The fix run's chain check is a simulation.** It leaves out the two file-only links (the draft is a legal cut and is in place). It follows the files the way `sync` and `pull` would, but does not run them. After `--apply`, the real `descript sync` / `pull` run once at the end, and `descript check` on the episode is the authority.
- **The fingerprint is a 53-bit hash of each layer.** It notices a change; it does not show the old text. To see the words, `descript dump --sequence` before and after.
