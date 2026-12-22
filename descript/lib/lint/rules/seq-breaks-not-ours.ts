/**
 * Rule: seq-breaks-not-ours (assertion; report only)
 *
 * The stored sequence text has separators our roll-up would not write. seq-stored-vs-rebuilt
 * compares the WORDS only; this compares the separators between them, on the words both texts
 * have side by side (where the merges picked different words the gap is not a separator
 * question and is skipped).
 *
 * The usual cause: the Descript app re-rolled the sequence text after a track edit made in the
 * app (a cut, an ignore, a moved clip). Its join rule differs from ours on purpose in two cases
 * (docs/document-format.md "Paragraph breaks"): it breaks the paragraph at a clip change on one
 * track, and drops the track's own break where another track's silent placeholder interrupts
 * a run. Either shows here, as does anything else that wrote the text by another rule.
 *
 * The message names the app's signature when it is there: differences that are exactly the app's
 * two deliberate departures from our rule, counted apart from other separator differences, and
 * the word picks that differ from our roll-up's (which the reset does not touch; a full rebuild
 * re-picks words). Observed 2026-12-19: one word deleted on one track in the app's sequence view
 * re-rolled the whole sequence text (breaks at the cut, ~30 word picks changed across the
 * episode).
 *
 * "Ours" is ROLLUP_VERSION 3 (docs/app-rollup.md "Energy"). Its separators are the old rule's;
 * its word picks differ from the app's where track clips are off the 0.1 s grid, so on an
 * app-written text with many such clips the word-pick count is larger than the separators
 * alone would suggest. The signature is still read from the separators, which the energy rule
 * does not change.
 *
 * Not fixed by lint: `descript edit reset-sequence-breaks` puts our separators back (words
 * untouched, with a History row), whole sequence or a time range; `descript edit adopt-rollup`
 * rebuilds the whole text under our rule, words and all (an undo barrier). `reset-sequence-words`, run before the
 * breaks reset, sets the word picks stretch by stretch with exact undo (lib/sequence-words.ts).
 *
 * A full roll-up per sequence (~0.5 s on an episode): CLI only, as track-speaker-change-break.
 */
import { defineRule, type Issue } from "../types.js";
import { sequenceBreakChanges, describeBreakCauses, describeWordPicks, type BreakKind, type WordPickDiff } from "../../sequence-breaks.js";
import { sequenceLabel } from "../../doc-helpers.js";
import { formatTimeTenths } from "../../utils.js";
import type { SeqRefId } from "../../id-types.js";

export interface SeqBreaksNotOursPayload {
  sequenceMediaRefId: SeqRefId;
  /** Separators that differ, by kind (from stored to ours). */
  byKind: Partial<Record<BreakKind, number>>;
  /** Sequence times of the first few. */
  at: number[];
  /** Differences that are the app's join rule (clip change on one track, interrupted run). */
  appSigned: number;
  /** Word picks that differ from our roll-up's (the reset does not touch these). */
  words: WordPickDiff;
}

const SHOW = 5;

export const seqBreaksNotOursRule = defineRule({
  name: "seq-breaks-not-ours",
  description:
    "The stored sequence text has paragraph breaks or spacing our roll-up would not write (usually the Descript app re-rolled it after a track edit made there). Reset with `descript edit reset-sequence-words,reset-sequence-breaks` (word picks, then separators).",
  class: "assertion",
  cliOnly: true,
  needs: ["project"],

  check({ project }) {
    const issues: Issue<"seq-breaks-not-ours">[] = [];
    for (const seq of project.sequences) {
      if (seq.tracks.length === 0) continue;
      const { changes, compared, words } = sequenceBreakChanges(seq);
      if (changes.length === 0) continue;
      const byKind: Partial<Record<BreakKind, number>> = {};
      for (const c of changes) byKind[c.kind] = (byKind[c.kind] ?? 0) + 1;
      const word = (k: string) => k.split("|")[0];
      const eg = changes.slice(0, SHOW).map((c) => `"${word(c.at)}${JSON.stringify(c.from).slice(1, -1)}${word(c.next)}" @seq ${formatTimeTenths(c.seqStart)}`).join(", ");
      const kinds = Object.entries(byKind).map(([k, n]) => `${n} ${k}`).join(", ");
      const causes = describeBreakCauses(changes);
      const head = causes.appSigned > 0
        ? `stored sequence text looks re-rolled by the Descript app: ${causes.text}; ${describeWordPicks(words)}`
        : `${changes.length} separators in the stored sequence text are not what our roll-up writes (${causes.text}); ${describeWordPicks(words)}`;
      issues.push({
        rule: "seq-breaks-not-ours",
        severity: "warn",
        message: `${head}. Of ${compared} separators compared, a reset would make ${kinds}; word picks it leaves alone. First: ${eg}${changes.length > SHOW ? ", …" : ""}`,
        location: `sequence "${sequenceLabel(seq)}"`,
        fixable: false,
        data: { sequenceMediaRefId: seq.mediaRef.id as SeqRefId, byKind, at: changes.slice(0, SHOW).map((c) => c.seqStart), appSigned: causes.appSigned, words },
      });
    }
    return issues;
  },
});
