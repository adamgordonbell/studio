/**
 * Rule: tau-run-on (needs per-track audio)
 *
 * A cut where one speaker finishes a sentence and goes straight on with the next: the pause between the two
 * thoughts was in what the cut took. Both edges can be clean, so tau-cut-sound has nothing to say, and the
 * speaker need not be loud at them, so neither has tau-suspect-seam; tau-tight-seam is about two speakers.
 *
 * On one edited hour, cuts at a sentence's end leave about 0.5 s; the 0.2 s this files is well under that. It is
 * only ever a cut: people do run their own sentences on (their uncut sentence ends have a median pause of about
 * 0.12 s), and that is how they talk. A join inside a sentence is meant to be tight, and is not filed either.
 *
 * Offer: the pause opened with the quiet tape beside the cut, where there is enough of it.
 */

import { asSeq, plus } from "../../clock-types.js";
import { SENTENCE_END } from "../../edit-points.js";
import type { MoveEdgeOffer } from "../../offer.js";
import { seqSpan, type SeqSpan } from "../finding-span.js";
import { atComp } from "../finding-time.js";
import { joinPauses, type JoinPause } from "../join-pause.js";
import { compClip } from "../subject.js";
import { defineRule, type Issue } from "../types.js";

/** s — a pause shorter than this runs one sentence into the next */
const TIGHT = 0.2;
/** "I was just being like...": the thought is not over */
const TRAILS_OFF = /(\.\.|…)["”’)\]]*\s*$/;
/** s — the pause the offer opens it to, */
const OPEN = 0.4;
/** and the least it is worth offering */
const ENOUGH = 0.3;

export type TauRunOnPayload = {
  tauId: string;
  compTime: number;
  speaker: string;
  /** s of silence left between the two sentences */
  left: number;
  moveEdge?: MoveEdgeOffer;
} & SeqSpan;

/** The edge to move out over quiet tape, by how much: the one that opens the pause furthest, the first clip's when even. */
function opened(j: JoinPause): MoveEdgeOffer | undefined {
  const want = OPEN - j.pause, [end, start] = [j.room("end", want), j.room("start", want)];
  const by = Math.max(end, start), pause = j.pause + by;
  if (pause < ENOUGH) return undefined;
  const said = `${by.toFixed(2)} s of quiet, so the pause is ${pause.toFixed(2)} s`;
  return end >= start
    ? { tauId: j.before.tau.id, edge: "end", toSrcTime: plus(j.end, by), by, why: `out over ${said}` }
    : { tauId: j.after.tau.id, edge: "start", toSrcTime: plus(j.start, -by), by, why: `back over ${said}` };
}

const tail = (text: string): string => text.trim().split(/\s+/).slice(-3).join(" ");
const head = (text: string): string => text.trim().split(/\s+/).slice(0, 4).join(" ");

export const tauRunOnRule = defineRule({
  name: "tau-run-on",
  description:
    "Two thoughts run together: a cut where one speaker ends a sentence and carries straight on, with under 0.2 s of pause left. Cuts inside a sentence and speech nobody cut are not filed. Offers the quiet tape beside the cut, to a pause of 0.4 s. A review row; never auto-fix.",
  docReads: "per-composition",
  needs: ["tracks", "project", "clocks"],
  check(inp) {
    const issues: Issue<"tau-run-on">[] = [];
    for (const comp of inp.comps) {
      if (!comp.isCut) continue;
      for (const j of joinPauses(inp, comp)) {
        const [speaker, next] = j.speakers, said = j.before.tau.text.string;
        if (speaker !== next || j.pause > TIGHT - 0.005 || !SENTENCE_END.test(said) || TRAILS_OFF.test(said)) continue;
        const moveEdge = opened(j);
        issues.push({
          rule: "tau-run-on",
          severity: "warn",
          at: atComp(j.after.start),
          message: `two thoughts run together: ${speaker} “…${tail(said)}” | “${head(j.after.tau.text.string)}…” with ${j.pause.toFixed(2)}s between${moveEdge ? "" : " (no quiet tape beside the cut to open it with)"}`,
          subject: compClip(j.after.tau.id, comp.id),
          fixable: false,
          data: { tauId: j.after.tau.id, compTime: j.after.start, speaker, left: j.pause, ...(moveEdge ? { moveEdge } : {}), ...seqSpan(asSeq(j.end), asSeq(j.start)) },
        });
      }
    }
    return issues;
  },
});
