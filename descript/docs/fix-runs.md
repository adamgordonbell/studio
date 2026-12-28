# Fix runs: automatic fixes that can be undone by type

`descript fix-run` applies cleanup fixes to an episode's project without a person choosing each change, checks the episode after each one, and takes a fix back at once if it made things worse. `descript revert --op <type>` takes every run of one fix type back later. This page covers what a run is, what the fix table says, how undo by type works, and what is **not** guaranteed.

## What a run is

A **run** is what one command did for one fix type: the action-log rows (`lib/fst/resolved.ts`) that share a run id (`runStamp` on the row). `descript edit`, `descript lint --fix` and `descript fix-run` all stamp their rows this way, one run per op. The first row of a run also carries a **fingerprint** of the document's text from before the run (`lib/fst/run-check.ts`): a hash and count of the track clips, of each sequence's stored text, and of each composition's text. Rows recorded before run ids existed are grouped the old way, as neighbouring rows of one op within 20 s.

```bash
just descript fix-run <project|episode> --ops remove-fillers,silence            # dry run
just descript fix-run <project|episode> --ops remove-fillers,silence --apply    # one commit per kept op
```

An op that works in one composition (`oneComposition` in `cli/edit-project.ts`: both of these, `merge-contiguous`, `redact-bleeds` and others) needs `--composition <name>` where the project has several. Without it `fix-run` and `edit` list them and exit 2.

For each op, in the table's order whatever order they are given in (`lib/fst/fix-run.ts`):

1. Apply it in memory and record its rows as one run.
2. Judge the result against the state before it. Two things are judged. The first is the episode chain check, when an episode's `data.toml` names the project: *sequence = transcript* and *composition = draft*, computed in memory (`lib/episode/chain-check.ts`). Each fix is judged against the files as `descript sync` / `descript pull` would leave them after it, so a fix is not blamed for words it was meant to remove. The second is the doc-only lint counts.
3. **Worse** means any of these:
   - A link that held now fails or can no longer be checked.
   - A link has more places that differ than it had.
   - Following the fix into the files would be **refused**. The simulation runs the same gates the real commands do: `sync` writes nothing when its patched transcript would still differ, or when a draft is not a clean cut before or after the patch (the episode-format legal check); `pull` writes nothing when the pulled draft is not a clean cut. A refusal means that link could not be brought back in step, and the table shows `follow REFUSED` with the reason.
   - Lint reports more error-severity findings.
   - More words are **left out of the text**: words the tracks have and the sequence text lacks, though nobody talks over them (`lib/left-out-words.ts`). Some always are, by how the merge works; more of them after a fix means the fix took words out. The count is a column of the table.
   - The **timing check** fails (below): a kept word plays other audio or at another time, or a word is gone that no row names.

   Other warnings are reported, not judged.
4. If the result is not worse, keep it. With `--apply` that means one commit `studio: <op>`, the run recorded, and the project reloaded for the next op.
5. If it is worse, undo the run with the revert engine (`lib/fst/undo-rows.ts`, the same code `descript revert` runs), run the self-check (below), report the result, and carry on from the document as it was before the op. Nothing of an undone op is saved.
6. A refused undo or a failed self-check **stops** the run.

The run never does a full rebuild. An op whose batch re-merges the sequence beyond its own spans is refused mid-run, and the table never lets one in.

**Before any op runs**, the ops that label the project first (`remove-fillers`, `resolve-slivers`: the `labels` field of their operation in `cli/edit-project.ts`) are checked against the labels' Python environment (`python/.venv`). When it is missing and a track's labeling is not current, so the op would have to run the tiler or the imprint pass, the op is refused with that reason and the rest of the run goes on (exit 3). Labeling that is already current needs no Python.

**Output.** A line as each op starts (`[2/3] remove-fillers: started 14:02:11 (95 s in)`), the op's own report, and at the end the table: one line per op with its verdict, row count, the chain before and after, whether following into the files would go through, the timing check (`ok` or how many words are off), lint errors, and each regression rule's count. Under it, the lint rules this check does not run (they read audio, labels or the episode's files). Verdicts: `applied` (kept), `undone` (made it worse, taken back), `nothing` (no change), `refused` (not run, or not kept for a reason other than worse; the reason is printed), `failed` (its undo did not give the document back; the run stopped). The store's "Text validation warning" lines are counted, not printed; `--verbose` prints them.

**Exit codes** (`FIX_RUN_EXIT`): `0` every op asked for was kept or had nothing to do; `3` some op was undone or refused; `2` the run stopped (an undo failed), crashed, or could not be read. A script can tell "all kept" from "something was taken back or left out" by 0 versus 3.

With `--apply`, each kept op's rows are recorded with the time they were saved, so `revert`'s list shows each run at its own time.

## The fix table

`lib/fst/fix-ops.ts` is the single source: one row per edit op and per lint rule with a fix. `test/fix-ops.test.ts` fails if an op or a fixable rule has no row, so a new op has to be classified before it can be added.

| Column | Meaning |
|---|---|
| `writes` | Which layers the fix changes: track clips, track text, sequence, composition. |
| `rebuild` | How the sequence text is re-derived. `none`. `partial`: only spans around changed words, the default. `spans`: known spans re-merged where no word changed. `full`: the whole sequence. `spans` and `full` rewrite stored text where no row records it. |
| `history` | What the action log keeps. `rows`: lanes located by recording time. `inverse`: a stored inverse that names clip ids, a composition, or words by recording time. `partial`: clip changes only. `none`: nothing to undo. |
| `undoExact` | `proven`: a named test applies the fix to the fixture, undoes it the way `revert` does, and gets the clips (to the bit), the stored sequence text and every composition's text back. `unproven`: nobody has shown that. `none`: there is no undo. |
| `auto` | May run without `--allow-unproven`. Only `proven` rows may be `auto`. |
| `shiftsTime` | Inserts time on the tracks, declared on its rows (the spreads). Every other fix must leave every kept track word at the same sequence time. |

### Which ops are automatic, and why the others are not

**Automatic: `remove-fillers` and `silence`** (the composition silence trim). Both are composition cuts. A cut row records the clip it split (its span to the bit and every field but its text). The undo puts the cut material back and joins the pieces into that clip again (`lib/fst/rejoin.ts`, `rejoinCompEdits`): same id, same duration to the bit, the same text, gain, effects and mute flag, with markers re-anchored onto it. `test/undo-comp-cut-exact.test.ts` proves `remove-fillers` through its own builder, and `test/undo-comp-silence-exact.test.ts` proves `silence` through its own planner, on the fixture and on a fabricated one whose clip texts end in a line break where the sequence runs on with a space, with a breath in each clip's closing pause so the trim leaves pieces with no words (the shape of Descript's own clips). `test/undo-comp-cut-overlap.test.ts` covers a composition that plays the same audio twice: each row is judged against its own clip's pieces, so undoing one clip's cut does not make the other's look restored. These tests cover the command line's undo and the editor's. `silence` is proven for the trim only: its `--speed` variant is a different edit, and `fix-run` never passes it.

**Not automatic, with the reason:**

| Op | Why not |
|---|---|
| `remove-continuers`, `redact-bleeds` (the track silences) | Exact undo is tested: the clips to the bit, the stored sequence text and every composition's text byte for byte, also when the silence takes a word whose track text ends in a paragraph break the stored text lacks. The row records what the stored text had after the words it removes and the word before them, and the undo puts that back (`test/undo-continuers-exact.test.ts`, with redo and undo, redo, undo). A row without that record (`storedTrailing`) gains the break on undo, and the self-check reports it. They stay unproven until the live runs show what they do while applied. |
| `apply-strikes` | Proven (`test/undo-strikes-exact.test.ts`), and it needs a struck file. |
| `resolve-slivers` | No apply-then-undo test: it needs a labeling and trim-residue slivers that the fixture does not have. |
| `merge-contiguous`, `spread-crosstalk`, `spread-tight-seam` | Their rows name clip ids (a merge's stored inverse, a spread's spacers), and no exactness test exists. |
| `reset-sequence-words`, `reset-sequence-breaks` | Proven: each row holds its own inverse, and both undo exactly, alone or run together (`test/reset-sequence-words.test.ts`, `test/reset-sequence-breaks.test.ts`). They are not cleanup fixes, though. Run them by name, words first, after the app re-rolled the stored text (lint `seq-breaks-not-ours`). Each refuses, naming the words, if the stored text changed since. |
| `create-composition`, `apply-effects`, `clear-effects` | Not cleanup fixes (one adds a composition, one is legacy, one takes the effects of an older episode off its tracks). Each is undone by a stored inverse, which no test proves exact. |
| Every lint fix | `fix-run` never runs lint fixes (`descript lint --fix` does). Those that rewrite stored sequence text are barriers for every earlier undo. |
| `lint:track-speaker-change-break` | Proven, and still not automatic: its fix is opt-in (`lint --fix --rule track-speaker-change-break`). `lint --fix` records it as its own run (op `lint:track-speaker-change-break`), separate from the other rules' `lint-fix` run. Each row stores its inverse: per track, every word it changed, by recording time and bare word, with the trailing it had. `revert --op lint:track-speaker-change-break` puts those trailings back and changes nothing else. It refuses a whole track, naming each word, if any word has gone (a later silence took it) or no longer has the trailing the fix left. `test/track-breaks-cases.ts` (run per fixture by `test/track-breaks-{ui-edit,120,116}.test.ts`) covers apply then undo byte for byte on three fixtures (tracks, each recording's own transcript, stored sequence text, compositions), the self-check, redo, a silence applied after and undone first, and that refusal. The same cases show nothing afterwards puts a break back. |

Any `unproven` op can still be run by name with `fix-run --allow-unproven <op>`, and the output marks it "undo NOT guaranteed". The table in `lib/fst/fix-ops.ts` has a note on every row.

## The timing check

The chain check and lint read text. The timing check reads time (`lib/fst/timing-check.ts`, `checkTiming`): after a fix, every track word it kept still plays the same stretch of the same recording at the same sequence time, on every track. A word is one of the recording's own alignment words, placed through each track clip that plays it by its middle, and identified by recording, source start and end, and which time it plays on the track. Sequence times must agree within 1 µs.

- **Removed words** are exempt, and must be exactly the ones the rows name: a track `silence`, `cut` or `mute` band holding the word's middle. A word gone that no row names fails, and so does a word a row names that still plays. A word that starts playing must lie in a `restore` band.
- **Inserted time** is allowed only for a fix whose row in the table has `shiftsTime` (the spreads), and only as its rows declare it (`declaredShifts`: each spread row's `d`). The same amount must go in on every track, each at its own point (a spread puts each track's insert in that track's own silence), and every kept word moves by exactly the time inserted at or before it on its track. A track with no insert falls out of step and fails.

It catches what text checks cannot: a clip whose offset into the recording moved with its text left alone (the right words over the wrong audio), a silence that shortened its track instead of holding the time, a spread that put more time on one track than the other. A fix run that fails it is taken back like a worse one, and the step names the first few words off: `timing: 12 word(s) off: host "yeah" at 2:12.99: plays 0.214 s earlier than it should; …`. The function is pure, so the editor can hold its own edits to it.

It says nothing about audio inside a word: a silence that clips the edge of a kept word leaves that word where it was. And it is not part of `descript check`, which sees one state of the project, not a before and after.

## Undo by type

```bash
just descript revert <project|episode> --op redact-bleeds            # dry run: what would be undone, what blocks it
just descript revert <project|episode> --op redact-bleeds --apply
```

This takes every run of that op that still has rows in effect, newest first, labelled with the run id the list prints, through the same engine and refusals as `--run <id>`:

- a composition rebuilt since;
- a composition built on top since (allowed with `--built-on-ok`);
- anything, when the project's commit log is incomplete or cannot be replayed, since it cannot say that nothing was built or rewritten since (allowed with `--past-rebuild`, plus `--built-on-ok` for a fix on the sequence or a track);
- whatever `computeRevert` refuses;
- a **sequence-text rewrite since the run**, read from the project's commit log (below).

Then it runs the self-check on each run it touched (below). One commit is saved for the lot.

**The self-check.** When a run has been wholly undone, the text is fingerprinted again and compared with the fingerprint on the run's first row. A difference is printed layer by layer (for example: `sequence "…" text: differs from before the run (N words before, N now: same count, different words, breaks or punctuation)`) and the undo is **not saved** unless you pass `--force-inexact`. The editor's ⌘Z runs the same check when an undo completes a CLI run, and logs `[self-check-failed]` on a mismatch.

A run left **partly** undone (some of its rows refused) is not passed over. The line says so (`partial: the run is not wholly undone (1 of 202 row(s) still applied, on "main")…`), and the layers the undo did give back wholly are compared, under the same rule as a full check: when every row still applied is on compositions, the tracks, the sequence text and each composition none of those rows is on. A row still applied on a track or the sequence leaves nothing comparable, and the check says it was not run.

The comparison is only fair when nothing done after the run is still in effect. A later run that has itself been wholly undone is not in effect (its rows and their undo cancel), so it does not stop the check. When later work does stop it, the line says which: `a later run (redact-bleeds, 5 rows) is still applied, on the tracks or the sequence`. If later work on a composition is still in effect, the tracks, the sequence and the other compositions are still compared. If later work on a track or the sequence is still in effect, the check is skipped and says why. That includes undoing an *earlier* run of the type after a later run of another type, because the fingerprint was taken with the earlier run applied.

**Exit codes** of `revert`:

| code | when | saved? |
|---|---|---|
| `0` | every chosen row was undone; or a dry run in which at least one could be (it lists the refused ones); or `--force-inexact` saved past a failed self-check | yes, with `--apply` |
| `3` | some rows were undone, some refused | yes: the rows that could be undone are saved (only with `--apply`) |
| `1` | every row was refused | no |
| `1` | the self-check failed, without `--force-inexact` | no |
| `1` | the save gate failed | no |
| `2` | usage, or the command crashed | no |
| `4` | the return gate stopped it | no |

A refusal is not all or nothing: with `--apply`, the rows that could be undone are saved and recorded, the refused ones stay applied, and the command exits 3. Listing the runs (`descript revert <project>`) shows what is still applied.

**The rewrite barrier.** An undo re-merges only the spans around the words it restores. Words that a later full rebuild or span repair re-merged elsewhere stay as that rewrite left them, so the stored text cannot come back exactly. `revert` therefore refuses a run if a later commit's note is one of the `SEQUENCE_REWRITE_NOTES` (`lib/fst/fix-ops.ts`, the list): the repair commands that rewrite the sequence text, `seq-rewrite` (which `lint --fix` adds to its note when a fixed rule rewrites stored text, `seq-stored-vs-rebuilt`), and `adopt-rollup`'s `rollup-<version>`.

`--past-rebuild` undoes the run anyway. The audio comes back to the bit, the text is merged the way the roll-up writes it now, and the self-check is skipped. Refusing by default matches how `revert` already treats builds on top (`--built-on-ok`): the undo would change the project in a way the command cannot promise, so you have to ask for it by name. The commit log is used rather than a marker in the local action log because it travels with the project and also records commits made on another machine.

## Coming back from Descript: the return gate

Work in the Descript app and work with these tools can be mixed, but some app edits rewrite text the tools rely on. The stored sequence text must be our roll-up of the tracks (`docs/document-format.md`, "Paragraph breaks").

**Safe in Descript:** edits to a composition, such as cuts, reorders, a script edit, or ignoring a word in the composition. These leave the tracks and the sequence text alone.

**Re-rolls the sequence text by the app's rule:** any change to a track clip of the sequence (a cut, an ignore or a moved clip), adding, removing or reordering a track, re-transcribing a recording, and deleting or merging a speaker. The app's text then differs from ours in word picks and separators.

The return gate (`lib/episode/return-gate.ts`) runs before anything applies changes. It compares the stored text (words, then separators) with our roll-up and reads the commit log for an app or server commit that touched the tracks or the sequence since our last commit (`lib/episode/rollup-version.ts`, `returnLogState`):

| stored text vs ours | the log | what happens |
|---|---|---|
| equal | anything | goes on, silently |
| differs | an app or server commit touched the tracks or sequence since our last commit | reset to ours automatically, words then breaks, one History row each (exact undo), one line saying so, then goes on |
| differs | none, and the text is under an older roll-up rule | a notice naming `descript edit adopt-rollup --apply`; not done automatically, because it is an undo barrier |
| differs | none since ours, but one before it since the text was last ours | stops: the app's text may have been carried along by our later commits, or a tool changed it; check, then `descript edit reset-sequence-words,reset-sequence-breaks` |
| differs | none at all | ALARM: a regression or bug in our tools; stops and lists the first few places that differ |
| differs | unreadable, partial, or a commit with no author on the tracks | stops; it does not guess |

When nothing but our own commits touched the tracks or sequence since our last commit and the text is under the current rule, the gate does not compare at all. `--full` makes it compare anyway. The gate's own reset is noted `return-gate` in the commit (`fst:return-gate` from the editor), and the reader treats the text as ours again from there.

Where it runs:

- **Commands that apply changes:** `edit`, `fix-run --apply`, `revert --apply`, `lint --fix`, `build`, `swap`, `beds`, `patch-word`, `edit-comp`, `markers`, `comp-push`, `apply`, `add-narration`, `copy-composition`, `delete-composition`, `set-video` and `replace-media`, before they load the project (`cli/return-gate.ts`). A reset is saved as its own commit with its History rows. The episode's chain check is then printed, because composition text may have followed the sequence's. A stop or alarm exits 4 with nothing written. A run that writes nothing (a preview, `--dry-run`) gets the same report and goes on. `--no-return-gate` skips the gate, for emergencies. `edit` with only the remedies (`reset-sequence-words`, `reset-sequence-breaks`, `adopt-rollup`) is not gated, so the fix the gate names can run. The repair tools that rewrite the sequence text themselves (`restore-alignment`, `repair-timings`, `carry-transcript`, `replace-sequence-transcript`) and project creation are not gated.
- **The editor (`fst-serve`):** on boot, `/load` and `/reload`. The reset goes through the same apply, persist and History path as any edit, and the banner says what was reset and why. A stop or alarm blocks the page behind a notice listing where the text differs, and the server refuses every write until a reload finds the text explained. The "changed in Descript" notice says whether the foreign commits touched the tracks or sequence (expect a reset on reload) or compositions only. Offline there is no log, so the gate does not run.
- **`descript check`** reports the gate's verdict as its first row, without writing anything.

Not verified yet: that a real app track edit shows in the commit log as touching the track or sequence sections (`sequenceScenes`, `transcripts`, `mediaLibrary`). The fixture tests use a fabricated log.

## What is not guaranteed

- **Exactness for any op not marked `proven`.** That covers the track silences, merges, spreads, slivers and every lint fix but `track-speaker-change-break`.
- **A composition cut row recorded before 2026-12-19.** It has no record of the clip it split, so its undo leaves the clip in flush pieces (it plays the same).
- **Undoing the track-break strip under a silence that took one of its words.** The track's row is refused, not partly applied. Undo the silence first.
- **A run undone out of order with other work still in effect.** The undo itself works, because rows locate their material by recording time. The exception is rows that name clip ids (a merge's inverse, a spread's spacers): those pieces stay split. The self-check is skipped in these cases, so exactness is not verified.
- **Edits the log does not hold.** Edits in the Descript app and commits from another machine are not seen until the self-check compares text. App edits are not treated as rewrite barriers.
- **The fix run's chain check is a simulation.** It leaves out the two file-only links (the draft is a legal cut and is in place). It follows the files the way `sync` and `pull` would, including their refusals, but does not write them. A refusal it cannot see (pull's "draft edits would be undone", which reads the project's commit log) is not modelled. After `--apply`, the real `descript sync` / `pull` run once at the end, and `descript check` on the episode is the authority.
- **The fingerprint is a 53-bit hash of each layer.** It notices a change; it does not show the old text. To see the words, `descript dump --sequence` before and after.
