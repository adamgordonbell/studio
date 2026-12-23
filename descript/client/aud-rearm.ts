// client/aud-rearm.ts — the ⌘Z audition-symmetry DIFF, pure (docs/audition-design.md
// producer 3). After an undo/redo's refresh lands, the transport re-arms the audition range
// around the region that CHANGED — the restored material on undo, the re-removed splice on
// redo. The server can't say what that was (the undo stack holds whole doc snapshots, not
// edit records), so this module computes it by diffing TWO interval sets before vs after
// the refresh and mapping the difference onto the POST-refresh view via the shared splice
// rule (lib/fst/layout.ts srcToCompAt) — never pre-edit comp numbers:
//   · kept source-intervals of the comp layout — catches length-CHANGING ops (cut/trim/
//     delete-range), whose splice/restored span moves the kept set;
//   · refClips lane spans (SeqT, per time.ts) — catches length-PRESERVING track ops
//     (redact/restore), which split/merge a lane's audio-tau spans around the gain-0
//     spacer while the comp layout stands still.
// `id` is the subtraction key (per lane, so overlapping lanes can't cancel each other);
// `ref` is the media ref the comp mapping runs against (srcToCompAt).
//
// Pure and DOM-free so it unit-tests in vitest (test/client-aud-rearm.test.ts) — the
// trickiest logic in the audition feature gets millisecond feedback instead of only the
// Playwright undo/redo specs. edits-controller.ts owns the actuation (exec("aud.arm"),
// scroll, repaint). If the server ever reports the changed span on /undo, this whole
// module is what gets deleted.

import { srcToCompAt, type SrcCompSeg } from "../lib/fst/layout.js";
import { asComp, between, earlier, later, plus, type CompT, type RefT, type SeqT } from "./time.js";

/** the refClips store shape: ref → lanes → clip [s0,s1] spans (sequence clock) */
export type LaneClips = Record<string, [SeqT, SeqT][][]>;
export type SrcIv = { id: string; ref: string; s0: RefT; s1: RefT };

/** kept source-intervals of a derived comp layout, keyed per source ref */
export function keptIvs(segs: SrcCompSeg[]): SrcIv[] { const out: SrcIv[] = [];
  for (const s of segs) { if (s.type !== "kept" || s.sourceStart == null || s.sourceEnd == null) continue;
    out.push({ id: s.sourceId || "", ref: s.sourceId || "", s0: s.sourceStart, s1: s.sourceEnd }); }
  return out; }

/** refClips lane spans flattened to intervals, keyed per (ref, lane) */
export function clipIvs(rc: LaneClips): SrcIv[] { const out: SrcIv[] = [];
  for (const ref in rc) { const lanes = rc[ref] || [];
    for (let ln = 0; ln < lanes.length; ln++) for (const c of lanes[ln] || [])
      out.push({ id: ref + "#" + ln, ref: ref, s0: c[0], s1: c[1] }); }
  return out; }

/** intervals of `a` not covered by `b` (per id) — plain interval subtraction; sub-10ms
 *  slivers are dropped (float noise from the re-derive, not real change) */
export function subIvs(a: SrcIv[], b: SrcIv[]): SrcIv[] { const out: SrcIv[] = [];
  for (const x of a) { let parts = [{ s0: x.s0, s1: x.s1 }];
    for (const y of b) { if (y.id !== x.id) continue;
      const next: { s0: RefT; s1: RefT }[] = [];
      for (const p of parts) {
        if (y.s1 <= p.s0 + 1e-6 || y.s0 >= p.s1 - 1e-6) { next.push(p); continue; }
        if (y.s0 > p.s0 + 1e-6) next.push({ s0: p.s0, s1: earlier(p.s1, y.s0) });
        if (y.s1 < p.s1 - 1e-6) next.push({ s0: later(p.s0, y.s1), s1: p.s1 }); }
      parts = next; }
    for (const p of parts) if (p.s1 - p.s0 > 0.01) out.push({ id: x.id, ref: x.ref, s0: p.s0, s1: p.s1 }); }
  return out; }

/** The re-arm span: diff (after − before) both interval sets and map the change onto the
 *  AFTER view. Added material (an undo restored it) arms its full comp extent; removed-only
 *  (a redo re-cut / re-silenced it) arms the splice point(s). null = nothing mappable
 *  changed in this comp (e.g. the undone edit lived in another comp) — keep whatever range
 *  is armed. */
export function rearmSpan(afterSegs: SrcCompSeg[], afterClips: LaneClips,
                          beforeSegs: SrcCompSeg[], beforeClips: LaneClips): [CompT, CompT] | null {
  const keptA = keptIvs(afterSegs), keptB = keptIvs(beforeSegs);
  const clipA = clipIvs(afterClips), clipB = clipIvs(beforeClips);
  const added = subIvs(keptA, keptB).concat(subIvs(clipA, clipB));    // material this undo/redo RESTORED
  const removed = subIvs(keptB, keptA).concat(subIvs(clipB, clipA));  // material it RE-REMOVED
  // source→comp on the AFTER view via the shared splice rule (lib/fst/layout.ts srcToCompAt); the 5ms
  // insets keep the endpoints strictly inside the restored material (its own comp mapping,
  // not a neighbour's splice).
  let c0 = asComp(Infinity), c1 = asComp(-Infinity);
  for (const iv of added) { const a = srcToCompAt(afterSegs, iv.ref, plus(iv.s0, 0.005)), b = srcToCompAt(afterSegs, iv.ref, plus(iv.s1, -0.005));
    if (a != null) c0 = earlier(c0, a); if (b != null) c1 = later(c1, b); }
  if (c0 === Infinity) { // nothing came back — a re-removal/re-silence: arm the splice point(s)
    for (const iv of removed) { const p = srcToCompAt(afterSegs, iv.ref, between(iv.s0, iv.s1)); if (p != null) { c0 = earlier(c0, p); c1 = later(c1, p); } } }
  if (c0 === Infinity) return null;
  return [c0, later(c0, c1)];
}
