/**
 * fst/fix-ops.ts — every fix that could run without a person choosing each change, and what is
 * known about undoing it. The one table: `descript fix-run` reads it to decide what it may run
 * and in what order, `descript revert --op` and the self-check (run-check.ts) read it for what
 * a later command did to the sequence text. docs/fix-runs.md explains the columns.
 *
 * A row is a FIX TYPE: an `edit` op (cli/edit-project.ts) or a lint rule's fix (`lint:<rule>`,
 * what `lint --fix` would do for that rule). test/fix-ops.test.ts holds the table to the
 * code: every edit op and every rule with a fix has a row, so a new one cannot be added
 * without saying what is known about undoing it.
 *
 * `auto` (may run in an automatic run) needs `undoExact: "proven"`: a test that applies the
 * fix to the fixture project, undoes it the way `descript revert` does, and gets the document
 * back exactly (clips to the bit, the stored sequence text, every composition's text). An op
 * whose undo nobody has proven may still be run by name (`fix-run --allow-unproven <op>`), and
 * the run says the undo is not guaranteed.
 */

import type { RuleName } from "../lint/rule-names.js";

/** The parts of a project a fix writes (docs/document-format.md, "The four layers"). */
export type Layer = "track-clips" | "track-text" | "sequence" | "composition";

/**
 * How the sequence's combined text is re-derived after the fix:
 *   none     the fix does not touch the sequence text
 *   partial  only the spans around words the fix changed are re-merged (the default rebuild)
 *   spans    known spans are re-merged although no word there changed: stored words are
 *            replaced by what a merge writes, at places no row records
 *   full     the whole sequence is re-derived
 * `spans` and `full` rewrite stored text outside anything the action log can undo: after one,
 * an earlier fix's undo is no longer exact (`rewritesStoredText`).
 */
export type Rebuild = "none" | "partial" | "spans" | "full";

/**
 * What the action log keeps of the fix, for `descript revert` and the editor's History:
 *   rows     one row per change, located by recording time (lanes), recomputed on undo
 *   inverse  rows carrying a stored inverse (a merge's re-split, a composition's delete, the
 *            old trailing of track words named by recording time)
 *   partial  rows for the clip changes only; the rest of the batch (text, words) is not kept
 *   none     nothing that can be undone
 */
export type History = "rows" | "inverse" | "partial" | "none";

export type UndoExact = "proven" | "unproven" | "none";

export interface FixOp {
  /** an edit op name, or `lint:<rule>` */
  name: string;
  source: "edit" | "lint";
  writes: Layer[];
  rebuild: Rebuild;
  history: History;
  /** proven: a test shows apply-then-undo gives the document back exactly. none: there is no
   *  undo at all (history none, or a declared hole). */
  undoExact: UndoExact;
  /** the test file(s) that measure the undo, relative to the package root (descript/): for a
   *  proven op, the proof; for an unproven one, the test that shows what still differs */
  proof?: string[];
  /** may run in an automatic run (`fix-run` without --allow-unproven) */
  auto: boolean;
  /** Inserts (or takes out) time on the tracks, declared on its rows (a spread's `d`). Every
   *  other fix keeps every kept track word at the same sequence time: the timing check
   *  (lib/fst/timing-check.ts) holds it to that. */
  shiftsTime: boolean;
  /** what the row rests on, or why it is not auto */
  note: string;
}

// undo-silence-collateral: one track silence on app-written fixtures (no full rebuild first), undone to the byte
const EXACT_TESTS = ["test/revert-exact.test.ts", "test/undo-keeps-stored-breaks.test.ts", "test/editor-undo-exact.test.ts", "test/undo-silence-collateral.test.ts"];

/**
 * The table, in the order an automatic run applies its ops (the edit pipeline's order,
 * cli/edit-project.ts PIPELINE_ORDER, then the lint fixes).
 */
export const FIX_OPS: readonly FixOp[] = [
  {
    name: "create-composition",
    source: "edit",
    writes: ["composition"],
    rebuild: "none",
    history: "inverse",
    undoExact: "unproven",
    auto: false,
    shiftsTime: false,
    note: "adds a whole composition; its row's inverse deletes it by name. Not a cleanup fix.",
  },
  {
    name: "apply-strikes",
    source: "edit",
    writes: ["composition"],
    rebuild: "none",
    history: "rows",
    undoExact: "unproven",
    proof: ["test/undo-strikes-exact.test.ts"],
    auto: false,
    shiftsTime: false,
    note: "mute + cut lanes. The undo gives back the tracks and the sequence text, and joins the clips back, except where the strike's re-split dropped a sliver thinner than a frame: the row does not record it (action-log.ts `significant`), so that clip comes back in pieces a sliver short and the composition text loses breaks (test/undo-strikes-exact.test.ts, it.fails). Needs a struck markdown file anyway",
  },
  {
    name: "resolve-slivers",
    source: "edit",
    writes: ["composition"],
    rebuild: "none",
    history: "rows",
    undoExact: "unproven",
    auto: false,
    shiftsTime: false,
    note: "absorbs move clip edges, deletes drop stubs; no apply-then-undo test (it needs a labeling and trim-residue slivers the fixture does not have)",
  },
  {
    name: "merge-contiguous",
    source: "edit",
    writes: ["composition"],
    rebuild: "none",
    history: "inverse",
    undoExact: "unproven",
    auto: false,
    shiftsTime: false,
    note: "the stored inverse names clip ids: an earlier row undone under it keeps its run split",
  },
  {
    name: "spread-crosstalk",
    source: "edit",
    writes: ["track-clips", "sequence", "composition"],
    rebuild: "partial",
    history: "rows",
    undoExact: "unproven",
    auto: false,
    shiftsTime: true,
    note: "length-changing (inserts silence); its rows name spacer clip ids; no exactness test",
  },
  {
    name: "spread-tight-seam",
    source: "edit",
    writes: ["track-clips", "sequence", "composition"],
    rebuild: "partial",
    history: "rows",
    undoExact: "unproven",
    auto: false,
    shiftsTime: true,
    note: "the spread mechanism on grazes; same as spread-crosstalk",
  },
  {
    name: "remove-continuers",
    source: "edit",
    writes: ["track-clips", "track-text", "sequence"],
    rebuild: "partial",
    history: "rows",
    undoExact: "unproven",
    proof: ["test/undo-continuers-exact.test.ts"],
    auto: false,
    shiftsTime: false,
    note: "a track silence through its own builder (lib/remove-continuers-edits.ts). Exact undo is now tested: clips to the bit, stored sequence text and every composition's text byte for byte, also where a removed word's track text ends in a paragraph break the stored text lacks (the row records the stored trailing; test/undo-continuers-exact.test.ts). Left unproven, not auto, pending the live findings on what it does while applied",
  },
  {
    name: "remove-fillers",
    source: "edit",
    writes: ["composition"],
    rebuild: "none",
    history: "rows",
    undoExact: "proven",
    auto: true,
    shiftsTime: false,
    proof: ["test/undo-comp-cut-exact.test.ts"],
    note: "cuts composition clips; the undo restores each span and joins the pieces into the clip its row recorded (lib/fst/rejoin.ts, rejoinCompEdits): ids, spans, durations to the bit, text, gain, effects, markers. Driven through its own builder (computeRemoveFillerEdits) and the batch cut builder",
  },
  {
    name: "silence-fillers",
    source: "edit",
    writes: ["track-clips", "track-text", "sequence"],
    rebuild: "partial",
    history: "rows",
    undoExact: "unproven",
    proof: [...EXACT_TESTS, "test/undo-continuers-exact.test.ts"],
    auto: false,
    shiftsTime: false,
    note: "a track silence through buildTrackRedactBatchEdits. Exact undo is now tested (EXACT_TESTS, and test/undo-continuers-exact.test.ts: a silenced word whose track text ends in a break the stored text lacks; redo; undo, redo, undo; the editor's undo). Left unproven, not auto, pending the live findings on what it does while applied",
  },
  {
    name: "redact-bleeds",
    source: "edit",
    writes: ["track-clips", "track-text", "sequence"],
    rebuild: "partial",
    history: "rows",
    undoExact: "unproven",
    proof: [...EXACT_TESTS, "test/undo-continuers-exact.test.ts"],
    auto: false,
    shiftsTime: false,
    note: "the same track silence as silence-fillers: exact undo now tested, left unproven, not auto, pending the live findings on what it does while applied",
  },
  {
    name: "apply-effects",
    source: "edit",
    writes: ["sequence"],
    rebuild: "none",
    history: "inverse",
    undoExact: "unproven",
    auto: false,
    shiftsTime: false,
    note: "legacy; the inverse restores each scene's effects list by scene id",
  },
  {
    name: "silence",
    source: "edit",
    writes: ["composition"],
    rebuild: "none",
    history: "rows",
    undoExact: "proven",
    proof: ["test/undo-comp-silence-exact.test.ts", "test/undo-comp-cut-overlap.test.ts"],
    auto: true,
    shiftsTime: false,
    note: "trims composition clips to a fixpoint: composition cuts, joined back on undo like remove-fillers (proven through computeTrimSilenceEdits + trimSilenceToFixpoint, also on clips whose text ends unlike the sequence's separators and trims that leave a piece with no words; and on a composition that plays the same audio twice). Proven for the trim only: `--speed` (speed up silent parts) is a different edit shape with no exactness test, and fix-run never passes it",
  },

  {
    name: "reset-sequence-words",
    source: "edit",
    writes: ["sequence", "composition"],
    rebuild: "none",
    history: "inverse",
    undoExact: "proven",
    proof: ["test/reset-sequence-words.test.ts"],
    auto: false,
    shiftsTime: false,
    note: "word picks of the stored sequence text set to our roll-up's where they differ, stretch by stretch (alignment entries with their flags, the alignmentSource runs around them, the composition clips over them); every change held from → to, so the row's inverse is the edit swapped and revert gives the document back exactly (test/reset-sequence-words.test.ts, app-written fixtures, no rebuild first). A stretch changed since is refused, named. Not auto: run by name, before reset-sequence-breaks (lint seq-breaks-not-ours, seq-stored-vs-rebuilt)",
  },
  {
    name: "reset-sequence-breaks",
    source: "edit",
    writes: ["sequence", "composition"],
    rebuild: "none",
    history: "inverse",
    undoExact: "proven",
    proof: ["test/reset-sequence-breaks.test.ts"],
    auto: false,
    shiftsTime: false,
    note: "separators of the stored sequence text (and the composition text citing them) set to our roll-up's, words untouched; the row's inverse holds the old separators by word, so revert puts them back exactly (test/reset-sequence-breaks.test.ts). Not auto: run by name, after the app re-rolled the text (lint seq-breaks-not-ours)",
  },
  {
    name: "adopt-rollup",
    source: "edit",
    writes: ["sequence", "composition"],
    rebuild: "full",
    history: "none",
    undoExact: "none",
    auto: false,
    shiftsTime: false,
    note: "a full rebuild of one sequence's text under our current roll-up rule (lib/resolve-formatted-words.ts ROLLUP_VERSION), words and all; the composition text citing it follows. Its commit note carries `rollup-<version>` (lib/episode/rollup-version.ts reads it), and that note is an undo barrier: no row records the words it re-picked. Not auto: run by name, deliberately, once per rule change",
  },

  // ── lint fixes (`lint --fix`; rows are recorded under op "lint-fix", one batch for every rule,
  //    except an opt-in rule's, which is its own run under `lint:<rule>`: lint/index.ts planFixRuns) ──
  {
    name: "lint:alignment-word-overlong",
    source: "lint",
    writes: ["sequence"],
    rebuild: "none",
    history: "none",
    undoExact: "none",
    auto: false,
    shiftsTime: false,
    note: "fixed by the load+save clamp (fixViaSave); nothing recorded",
  },
  {
    name: "lint:anchor-location-fractional",
    source: "lint",
    writes: ["composition"],
    rebuild: "none",
    history: "none",
    undoExact: "none",
    auto: false,
    shiftsTime: false,
    note: "fixed by the load+save cycle (fixViaSave); nothing recorded",
  },
  {
    name: "lint:tau-overhang",
    source: "lint",
    writes: ["composition"],
    rebuild: "none",
    history: "rows",
    undoExact: "unproven",
    auto: false,
    shiftsTime: false,
    note: "autoFix off: the shrink drops recorded audio, the real fix is upstream",
  },
  {
    name: "lint:alignment-suspect-gap",
    source: "lint",
    writes: ["sequence"],
    rebuild: "partial",
    history: "none",
    undoExact: "none",
    auto: false,
    shiftsTime: false,
    note: "a suspicion: never run by --fix. A rebuild-only batch records no row",
  },
  {
    name: "lint:seq-stored-vs-rebuilt",
    source: "lint",
    writes: ["sequence"],
    rebuild: "spans",
    history: "none",
    undoExact: "none",
    auto: false,
    shiftsTime: false,
    note: "re-merges known spans: replaces stored words with the merge's. No row; an earlier fix's undo is not exact after it",
  },
  {
    name: "lint:seq-alignment-source-schema",
    source: "lint",
    writes: ["sequence"],
    rebuild: "partial",
    history: "none",
    undoExact: "none",
    auto: false,
    shiftsTime: false,
    note: "rewrites the alignment source metadata (comp text kept); no row",
  },
  {
    name: "lint:tau-text-drift",
    source: "lint",
    writes: ["composition", "track-clips", "sequence"],
    rebuild: "partial",
    history: "partial",
    undoExact: "none",
    auto: false,
    shiftsTime: false,
    note: "the text half (setTranscriptTauText) is not recorded, so its undo cannot be whole",
  },
  {
    name: "lint:tau-contiguous-split",
    source: "lint",
    writes: ["composition", "track-clips"],
    rebuild: "none",
    history: "inverse",
    undoExact: "unproven",
    auto: false,
    shiftsTime: false,
    note: "the same merge as merge-contiguous",
  },
  {
    name: "lint:track-speaker-change-break",
    source: "lint",
    writes: ["track-text"],
    rebuild: "none",
    history: "inverse",
    undoExact: "proven",
    proof: ["test/track-breaks-ui-edit.test.ts", "test/track-breaks-120.test.ts", "test/track-breaks-116.test.ts"],
    auto: false,
    shiftsTime: false,
    note: "setTrackTrailings per track scene, recorded as its own run (op lint:track-speaker-change-break) with the inverse stored: each word by recording time + bare word and its old trailing; the undo refuses a word that has gone or changed. Opt-in (fixOptIn), and lint fixes never run in fix-run",
  },
  {
    name: "lint:comp-shorten-gaps-flag",
    source: "lint",
    writes: ["composition"],
    rebuild: "none",
    history: "none",
    undoExact: "none",
    auto: false,
    shiftsTime: false,
    note: "removes a feature flag that crashes the editor; nothing recorded (and nothing to want back)",
  },
  {
    name: "lint:comp-components-unordered",
    source: "lint",
    writes: ["composition"],
    rebuild: "none",
    history: "none",
    undoExact: "none",
    auto: false,
    shiftsTime: false,
    note: "sorts components Descript refuses unsorted; nothing recorded",
  },
  {
    name: "lint:comp-video-card-no-source",
    source: "lint",
    writes: ["composition"],
    rebuild: "none",
    history: "none",
    undoExact: "none",
    auto: false,
    shiftsTime: false,
    note: "points a card at a picture source; nothing recorded",
  },
  {
    name: "lint:doc-duplicate-effect-id",
    source: "lint",
    writes: ["sequence"],
    rebuild: "none",
    history: "none",
    undoExact: "none",
    auto: false,
    shiftsTime: false,
    note: "re-mints duplicate effect ids; nothing recorded",
  },
  {
    name: "lint:doc-duplicate-card-layer-id",
    source: "lint",
    writes: ["composition"],
    rebuild: "none",
    history: "none",
    undoExact: "none",
    auto: false,
    shiftsTime: false,
    note: "re-mints duplicate card layer ids; nothing recorded",
  },
];

export function fixOp(name: string): FixOp | undefined {
  return FIX_OPS.find((o) => o.name === name);
}

/** Does this fix rewrite stored sequence text outside what the action log can undo? */
export const rewritesStoredText = (op: FixOp): boolean => op.rebuild === "full" || op.rebuild === "spans";

/**
 * Commit-note ops (lib/commit-note.ts) after which an earlier fix's undo is not exact: each
 * re-derives or replaces stored sequence text at places no action-log row records. The words
 * such a commit flipped stay flipped when the earlier fix is undone, because an undo re-merges
 * only its own spans. `seq-rewrite` is what `lint --fix` adds to its note when a fixed rule
 * is one of the table's `rewritesStoredText` rows; `rollup-2` and `rollup-3` are what `adopt-rollup` writes
 * (`rollup-<ROLLUP_VERSION>`: a later rule adds its own word here).
 */
export const SEQUENCE_REWRITE_NOTES: readonly string[] = ["restore-alignment", "replace-sequence-transcript", "carry-transcript", "repair-timings", "seq-rewrite", "rollup-2", "rollup-3"];

/**
 * Lint rules whose count must not rise in a fix run, whatever their severity: a rise means the
 * fix broke something, not that it moved findings around. `descript fix-run` judges an op worse
 * when any of these counts goes up, and shows them in its table.
 *
 *   seq-solo-word-dropped   a word on a track the merge leaves out of the text though nobody
 *                           talks over it (expected, docs/app-rollup.md); a rising count means
 *                           an edit took words out of the text that were in it
 */
export const REGRESSION_RULES: readonly RuleName[] = ["seq-solo-word-dropped"];
