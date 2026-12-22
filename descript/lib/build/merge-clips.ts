/**
 * merge-clips.ts — two clips the tape says one after the other become one.
 *
 * In: the raw clips, their edge words, the headings pinned to them and the level of the recording.
 * Out: the same lists changed in place, and each seam that now plays recorded as a `bridge`. Knows
 * nothing of tiles, tracks or slides: where a surviving cut lands is place-edges.ts.
 */

import type { CardBoundarySpec, MarkerSpec, TauSpec } from "../store/types.js";
import type { AssemblyDeviation } from "./assembly-verify.js";
import type { SnapMeta, SpecProvenance } from "./clip-words.js";
import type { EnergyLookup, TrackE } from "./edge-inputs.js";

/** True if the source energy across [t0,t1] never rises above the threshold. */
function allSilent(e: TrackE, t0: number, t1: number): boolean {
  const a = Math.max(0, Math.floor(t0 * e.hz));
  const b = Math.min(e.rms.length - 1, Math.ceil(t1 * e.hz));
  for (let i = a; i <= b; i++) if (e.rms[i] >= e.threshold) return false;
  return true;
}

/**
 * Bridge short source-adjacent gaps between consecutive taus. Two cases warrant
 * playing through instead of cutting: a short stretch of continuous speech (≤
 * BRIDGE_SPEECH) or a pure silence gap (≤ BRIDGE_SILENCE). When two consecutive
 * taus play the same source forward, collapse them into one continuous tau.
 * Pinned boundaries (draft headings) and ellipsis-continuation markers are made
 * contiguous but kept as separate taus. Mutates specs, markers, cardBoundaries.
 */
export function mergeTaus(
  specs: TauSpec[],
  markers: MarkerSpec[],
  cardBoundaries: CardBoundarySpec[],
  snap: EnergyLookup,
  snapMeta: Map<TauSpec, SnapMeta>,
  deviations?: AssemblyDeviation[],
  provenance?: SpecProvenance,
): void {
  const BRIDGE_SPEECH = 0.5;
  const BRIDGE_SILENCE = 1.5;
  const pinned = new Set<number>();
  for (const m of markers) pinned.add(m.tauIndex);
  for (const c of cardBoundaries) pinned.add(c.tauIndex);
  const removed: boolean[] = new Array(specs.length).fill(false);

  let i = 0;
  while (i < specs.length) {
    const a = specs[i];
    let j = i + 1;
    while (j < specs.length && removed[j]) j++;
    if (j >= specs.length) break;
    const b = specs[j];
    if (!a.mediaRefId || a.mediaRefId !== b.mediaRefId || a.offset == null || a.duration == null || b.offset == null) {
      i = j;
      continue;
    }
    const aEnd = a.offset + a.duration;
    const gap = b.offset - aEnd;
    const e = snap.get(a.mediaRefId);
    if (!e) {
      i = j;
      continue;
    }
    // Decide on the WORD gap, not the raw-span gap. A run's raw end extends to
    // just shy of the next source word, so when the next tau starts at that
    // word the raw gap is ~0 no matter how long the pause between them — a
    // 50 s silence between two consecutive draft lines used to bridge (and
    // play) here, leaving the trim pass to find it. Fall back to the raw gap
    // when either side lacks word metadata.
    const ma = snapMeta.get(a),
      mb = snapMeta.get(b);
    const wordGap = ma && mb ? mb.startWordOnset - ma.endWordOffset : gap;
    const silentSpan: [number, number] = ma && mb ? [ma.endWordOffset, mb.startWordOnset] : [aEnd, b.offset];
    const join =
      b.offset > a.offset &&
      (wordGap <= BRIDGE_SPEECH || (wordGap <= BRIDGE_SILENCE && allSilent(e, silentSpan[0], silentSpan[1])));
    if (!join) {
      i = j;
      continue;
    }
    // The seam gap [aEnd, b.offset) will now PLAY — record it so the assembly
    // verify can label any word inside as an intentional bridge.
    if (gap > 0.001 && deviations) {
      deviations.push({ mediaRefId: a.mediaRefId, t0: aEnd, t1: b.offset, kind: "bridge" });
    }
    const bEnd = b.offset + (b.duration ?? 0);
    const mergeable = !pinned.has(j) && !b.prependText;
    if (mergeable) {
      a.duration = Math.max(aEnd, bEnd) - a.offset;
      a.continuesAsParagraph = b.continuesAsParagraph;
      if (ma && mb) {
        ma.endSpeaker = mb.endSpeaker;
        ma.endWordStart = mb.endWordStart;
        ma.endWordOffset = mb.endWordOffset;
        ma.nextWordStart = mb.nextWordStart;
        ma.contigNext = mb.contigNext;
      }
      removed[j] = true;
      if (provenance) {
        // The merged spec now plays both draft lines: it belongs to both.
        const pa = provenance.get(a) ?? [];
        for (const seg of provenance.get(b) ?? []) if (!pa.includes(seg)) pa.push(seg);
        provenance.set(a, pa);
        provenance.delete(b);
      }
    } else {
      a.duration = b.offset - a.offset;
      if (ma) ma.contigNext = true;
      i = j;
    }
  }

  if (removed.some(Boolean)) {
    const idxMap = new Map<number, number>();
    const compacted: TauSpec[] = [];
    for (let k = 0; k < specs.length; k++) {
      if (removed[k]) continue;
      idxMap.set(k, compacted.length);
      compacted.push(specs[k]);
    }
    const remap = (idx: number) => (idx >= specs.length ? compacted.length : (idxMap.get(idx) ?? compacted.length));
    for (const m of markers) m.tauIndex = remap(m.tauIndex);
    for (const c of cardBoundaries) c.tauIndex = remap(c.tauIndex);
    specs.length = 0;
    specs.push(...compacted);
  }
}
