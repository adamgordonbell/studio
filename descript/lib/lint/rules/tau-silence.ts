/**
 * Rule: tau-silence (suspicion; needs audio)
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
 * Cost: a full-episode render + windowed threshold per comp, so unchanged comps are memoised
 * on the composition object — the store's structural sharing keeps an untouched comp's
 * identity across edits, so only the edited comp re-plans on a relint.
 */
import { asSeq } from "../../clock-types.js";
import { seqSpan, type SeqSpan } from "../finding-span.js";
import { defineRule, type Issue } from "../types.js";
import type { LintInputs } from "../inputs.js";
import type { Composition } from "../../types.js";
import type { EnergyMap } from "../../audio/audio-energy.js";
import { planSilence, buildWordTimingMap, type SilenceItem, type SilenceKind } from "../../audio/silence-plan.js";

/** A comp with fewer audio clips is a raw import / passthrough — silences there are the
 *  tape, not an edit's residue (the same guard tau-crosstalk uses). */
const MIN_AUDIO_TAUS = 4;

const memo = new WeakMap<Composition, { energy: EnergyMap; issues: Issue<"tau-silence">[] }>();

const mss = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;

const KIND_WORD: Record<SilenceItem["kind"], string> = {
  shrink: "trim the clip edge",
  split: "split the clip",
  remove: "drop the clip",
};

export type TauSilencePayload = {
  compName: string;
  compTime: number;
  compTimeEnd: number;
  runStart: number | undefined;
  runEnd: number | undefined;
  tauId: string;
  durationS: number;
  savedS: number;
  silenceKind: SilenceKind;
} & SeqSpan;

export function computeSilenceRows({ mix: audio, project }: LintInputs<"mix" | "project">): Issue<"tau-silence">[] {
  const words = buildWordTimingMap(project);
  const issues: Issue<"tau-silence">[] = [];
  for (const rc of project.compositions) {
    const comp = rc.composition;
    const name = comp.name ?? "?";
    if (name === "raw") continue;
    const taus = rc.taus;
    const audioRefs = taus.map((t) => t.audioSegment?.mediaRefId).filter((x): x is string => !!x);
    if (audioRefs.length < MIN_AUDIO_TAUS) continue;
    // A clip whose ref has no energy renders as zeros — a false silence across the whole
    // clip. Plan only comps the energy map covers completely.
    if (audioRefs.some((id) => !audio.has(id))) continue;
    const hit = memo.get(comp);
    if (hit && hit.energy === audio) {
      issues.push(...hit.issues);
      continue;
    }
    const plan = planSilence(taus, audio, words);
    const mine: Issue<"tau-silence">[] = plan.items.map((it) => ({
      rule: "tau-silence",
      severity: "warn",
      message: `${mss(it.region.start)}: ${it.region.duration.toFixed(2)}s silence — ${KIND_WORD[it.kind]}, −${it.saved.toFixed(2)}s (${it.keep.toFixed(2)}s stays)`,
      location: `composition "${name}" @ ${mss(it.region.start)}`,
      fixable: false,
      data: {
        compName: name,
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
    memo.set(comp, { energy: audio, issues: mine });
    issues.push(...mine);
  }
  return issues;
}

export const tauSilenceRule = defineRule({
  name: "tau-silence",
  description:
    "A silent gap the silence trim would shorten — the op's own plan, one row per gap, so a deliberate beat can be auditioned and dismissed before the batch runs. Suspicion, never auto-fixed: apply from FST (Trim, or Trim silences) or `descript edit silence`; an Ignore here is honoured by both.",
  class: "suspicion",
  needs: ["mix", "project"],
  check: (inp) => computeSilenceRows(inp),
});
