/**
 * Rule: tau-silence (needs audio)
 *
 * The silence trim, shown BEFORE it runs. One row per silent region the `silence` op
 * would cut, with what it does (shrink the clip edge, split the clip, drop it) and what
 * it saves. The op itself never showed its plan anywhere but the CLI log, so a deliberate
 * beat — the 4.5 s pause after a punchline — was only ever caught by ear after the batch.
 * Now it is a row: audition the gap in context, Ignore it, and both the panel's "Trim
 * silences" batch and the CLI op leave it alone (they read the same ignore store).
 *
 * Detection is the op's own planner (lib/audio/silence-plan.ts), so a row IS a cut the
 * batch would make — not an approximation of one. Never auto-fixed: the apply paths are
 * FST's /edit/trim-silence and `descript edit silence`.
 *
 * Identity: `run` = the aligned word gap the cut sits in (ref clock), which does not move
 * when the local energy threshold re-settles after a neighbouring edit; s0/s1 = the removed
 * span. See silence-plan.ts.
 *
 * Where the pause is what a long stretch without words comes to, the row says so (lint/pauses.ts), and that
 * stretch has no `tau-suspect-gap` row.
 *
 * Cost: a render + windowed threshold per comp (~0.2 s for a two-hour draft). It works one
 * composition at a time (`docReads`), so the editor's relint re-plans only the compositions an
 * edit changed (lint/reuse.ts). It used to memoise on the composition object, which missed a
 * change to the words it reads (the sequence's) under an unchanged composition.
 */
import { asComp, asSeq, type PlayDur } from "../../clock-types.js";
import { seqSpan, type SeqSpan } from "../finding-span.js";
import { atComp } from "../finding-time.js";
import { defineRule, type Issue } from "../types.js";
import { compClip } from "../subject.js";
import type { LintInputs } from "../inputs.js";
import { pausesOf } from "../pauses.js";
import type { SilenceItem, SilenceKind } from "../../audio/silence-plan.js";

const KIND_WORD: Record<SilenceItem["kind"], string> = {
  shrink: "trim the clip edge",
  split: "split the clip",
  remove: "drop the clip",
};

export type TauSilencePayload = {
  compTime: number;
  compTimeEnd: number;
  runStart: number | undefined;
  runEnd: number | undefined;
  tauId: string;
  durationS: PlayDur;
  savedS: PlayDur;
  silenceKind: SilenceKind;
} & SeqSpan;

export function computeSilenceRows(inp: LintInputs<"mix" | "project">): Issue<"tau-silence">[] {
  return inp.comps.flatMap((view) => {
    // silences in a seed/import comp are the tape, not an edit's residue
    if (view.name === "raw" || !view.isCut) return [];
    return (pausesOf(inp, view)?.silences ?? []).map(({ item: it, wordless }): Issue<"tau-silence"> => ({
      rule: "tau-silence",
      severity: "warn",
      at: atComp(asComp(it.region.start)),
      message: `${it.region.duration.toFixed(2)}s silence — ${KIND_WORD[it.kind]}, −${it.saved.toFixed(2)}s (${it.keep.toFixed(2)}s stays)${wordless === undefined ? "" : `; no words for ${wordless.toFixed(2)}s here`}`,
      subject: compClip(it.tauId, view.id),
      fixable: false,
      data: {
        compTime: it.region.start,
        compTimeEnd: it.region.end,
        ...seqSpan(asSeq(it.srcStart), asSeq(it.srcEnd)), // the clip's ref clock (silence-plan)
        runStart: it.run?.[0],
        runEnd: it.run?.[1],
        tauId: it.tauId,
        durationS: it.region.duration,
        savedS: it.saved,
        silenceKind: it.kind,
      },
    }));
  });
}

export const tauSilenceRule = defineRule({
  name: "tau-silence",
  description:
    "A silent gap the silence trim would shorten — the op's own plan, one row per gap, so a deliberate beat can be auditioned and dismissed before the batch runs. Suspicion, never auto-fixed: apply from FST (Trim, or Trim silences) or `descript edit silence`; an Ignore here is honoured by both.",
  docReads: "per-composition", // each composition on its own (lint/reuse.ts)
  needs: ["mix", "project"],
  check: (inp) => computeSilenceRows(inp),
});
