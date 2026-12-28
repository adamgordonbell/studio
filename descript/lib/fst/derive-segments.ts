/**
 * deriveViewSegments — composition taus → folded view segments.
 *
 * Faithful TS port of fst.py's `_load_comp` + `_version` + `derive`, which is
 * the parity target for the TS-native viewer. Two stages:
 *
 *   1. load   — step-0 filter (drop taus with no audio / non-positive duration:
 *               text-only "script clips" and whitespace anchors), then split
 *               into audio vs silence (silence = audioSegment present but no
 *               mediaRefId). Accumulate composition time (outStart/outEnd).
 *   2. derive  — emit each loaded seg as kept/silence, and between two
 *               consecutive *kept* clips emit the structural marker implied by
 *               their source-time relationship (source-change / jump /
 *               collapsed-skip / visible-cut).
 *
 * Pure and offline — no audio, no network. Unit-tested against fixtures.
 */

import type { CompT, PlayDur, RefT } from "../clock-types.js";
import { SAME_EDGE_S } from "../close-seam.js";
import type { ResolvedComposition } from "../types.js";
import type { ViewSegment } from "./types.js";
import { compSlots, outEnd, renderedDuration } from "../coordinate-clock.js";

const GAP_BACK = -0.06; // source goes backwards past this → a jump (re-take / reorder)

type Loaded =
  | {
      kind: "audio";
      tauId: string;
      sourceId: string;
      sourceStart: RefT;
      sourceEnd: RefT;
      gain: number;
      speed: number;
      text: string;
      outStart: CompT;
      outEnd: CompT;
    }
  | { kind: "silence"; tauId: string; dur: PlayDur; outStart: CompT; outEnd: CompT }
  | { kind: "struck"; tauId: string; at: CompT; drawn: PlayDur; text: string };

/**
 * The composition's per-tau timeline. Exported for tests / the source-context lane.
 *
 * Delegates the coordinate math to `compSlots` (the shared clock), so output time
 * is speed-correct (`duration/speed`) and a struck tau takes no time and is not kept
 * audio — fixing the two latent bugs the hand-rolled accumulator carried. Audio
 * slots recover their tau's text/gain/id; gaps become silence bands.
 */
export function loadCompSegments(comp: ResolvedComposition): Loaded[] {
  return (
    compSlots(comp.taus)
      // step-0: a zero-duration audio tau is a structural anchor, not a clip — drop it.
      // (compSlots, like resolve, still emits a zero-length seg for it; gaps are already > 0.)
      .filter((slot) => slot.kind === "gap" || (slot.kind === "struck" ? renderedDuration(slot.tau.audioSegment) > 0 : slot.seg.srcEnd > slot.seg.srcStart))
      .map((slot): Loaded => {
        if (slot.kind === "struck") {
          const { tau, at } = slot;
          return { kind: "struck", tauId: tau.id, at, drawn: renderedDuration(tau.audioSegment), text: (tau.text?.string ?? "").trim() };
        }
        if (slot.kind === "gap") {
          return { kind: "silence", tauId: slot.tau.id, dur: slot.outEnd - slot.outStart, outStart: slot.outStart, outEnd: slot.outEnd };
        }
        const { seg, tau } = slot;
        return {
          kind: "audio",
          tauId: tau.id,
          sourceId: seg.refId,
          sourceStart: seg.srcStart,
          sourceEnd: seg.srcEnd,
          gain: tau.audioSegment?.gain ?? 1,
          speed: seg.speed,
          text: (tau.text?.string ?? "").trim(),
          outStart: seg.outStart,
          outEnd: outEnd(seg),
        };
      })
  );
}

export interface DeriveOptions {
  /** Forward source gap (s) above which a cut collapses to a skip marker instead of grey waveform. */
  threshold: number;
  /** Optional mediaRefId → display name, for source-change labels. */
  refName?: (id: string) => string | undefined;
}

export function deriveViewSegments(comp: ResolvedComposition, opts: DeriveOptions): ViewSegment[] {
  const { threshold, refName } = opts;
  const segs = loadCompSegments(comp);
  const vs: ViewSegment[] = [];

  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    if (seg.kind === "silence") {
      vs.push({ type: "silence", tauId: seg.tauId, dur: seg.dur, outStart: seg.outStart, outEnd: seg.outEnd, playable: true });
    } else if (seg.kind === "struck") {
      vs.push({ type: "struck", tauId: seg.tauId, at: seg.at, drawn: seg.drawn, text: seg.text, playable: false });
    } else {
      vs.push({
        type: "kept",
        tauId: seg.tauId,
        sourceId: seg.sourceId,
        srcName: refName?.(seg.sourceId),
        sourceStart: seg.sourceStart,
        sourceEnd: seg.sourceEnd,
        outStart: seg.outStart,
        outEnd: seg.outEnd,
        gain: seg.gain,
        speed: seg.speed,
        text: seg.text,
        playable: true,
      });
    }

    // Markers only sit between two directly-consecutive AUDIO clips
    // (silence already fills its own time).
    const next = segs[i + 1];
    if (!next || seg.kind !== "audio" || next.kind !== "audio") continue;

    if (seg.sourceId !== next.sourceId) {
      vs.push({
        type: "source-change",
        fromSourceId: seg.sourceId,
        toSourceId: next.sourceId,
        toName: refName?.(next.sourceId),
        playable: false,
      });
      continue;
    }

    const gap = next.sourceStart - seg.sourceEnd;
    if (gap < GAP_BACK) {
      vs.push({
        type: "jump",
        sourceId: seg.sourceId,
        fromSourceTime: seg.sourceEnd,
        toSourceTime: next.sourceStart,
        playable: false,
      });
    } else if (gap > threshold) {
      vs.push({
        type: "collapsed-skip",
        sourceId: seg.sourceId,
        sourceStart: seg.sourceEnd,
        sourceEnd: next.sourceStart,
        duration: gap,
        playable: false,
      });
    } else if (gap > SAME_EDGE_S) {
      vs.push({
        type: "visible-cut",
        sourceId: seg.sourceId,
        sourceStart: seg.sourceEnd,
        sourceEnd: next.sourceStart,
        playable: false,
      });
    }
  }

  return vs;
}
