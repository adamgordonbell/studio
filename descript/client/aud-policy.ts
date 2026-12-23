// client/aud-policy.ts — the audition transport POLICY, pure and engine-agnostic
// (docs/audition-design.md Part 1). Decisions only — no store, no media, no DOM:
// widgets/transport.ts actuates these against the comp HTMLAudioElement today, and Part 2's
// preview player must consume THIS module against its own engine so bounds and loop behave
// identically on both (the spec's "same audition range and transport surface" rule).
// Unit-tested in test/client-aud-policy.test.ts.
//
// THE model (2026-07-18, replacing the roll/escalation design): the armed band IS the whole
// play region. Playback happens only inside it — park at its start, stop at its end, the
// playhead never exists outside the band while armed. There is no pre/post-roll OUTSIDE the
// band and no escalating replay: each Space at the end simply replays the band. Rolls exist
// only as arithmetic some producers use to BUILD a wider band at arm time (widenPoint below):
// a post-Remove splice is a point, so it arms splice ± AUD_ROLL as the confirmation-listen
// window. A lint arm is the finding's span exactly — the wider-band-around-a-lint variant
// ("wider lint auditions") is a possible future feature, deliberately not built.

import type { CompT } from "../lib/clock-types.js";

/** seconds each side used to widen a POINT-ish arm into a listenable band (the post-Remove
 *  splice window; also zero-width lint point findings). Not a play-time roll. */
export const AUD_ROLL = 1.5;

/** spans narrower than this are "a point" — nothing to play edge-to-edge, so widenPoint
 *  turns them into a band. Real spans (even a 0.2s filler) arm exactly. */
export const POINT_EPS = 0.05;

/** The band a raw arm [c0,c1] actually arms: a real span stays exact; a point-ish span
 *  becomes [mid−AUD_ROLL, mid+AUD_ROLL], clamped to [0,total]. Every producer routes
 *  through this (in armAud), so "widen the splice" is one rule, not per-caller math. */
export function widenPoint(c0: number, c1: number, total: number): [number, number] {
  if (c1 - c0 >= POINT_EPS) return [c0, c1];
  const mid = (c0 + c1) / 2;
  return [Math.max(0, mid - AUD_ROLL), Math.min(total, mid + AUD_ROLL)];
}

/** Unconditional widening: the SPAN'S EDGES ± AUD_ROLL (clamped) — a confirmation-listen
 *  band around a real span, not just a point. Producers that KEEP a span in place (the
 *  Silence filler action — length-preserving, comp times stable) arm through this so the
 *  first Space plays the word in context; the exact span stays visible as the core. */
export function widenSpan(c0: number, c1: number, total: number): [number, number] {
  return [Math.max(0, c0 - AUD_ROLL), Math.min(total, c1 + AUD_ROLL)];
}

/** Playback crossed (or ended holding) the band-end bound: "loop" = wrap to the band start
 *  and keep rolling; "stop" = park AT the end, inside the band (the next Space replays). */
export function atBound(loop: boolean, armed: boolean): "loop" | "stop" { return loop && armed ? "loop" : "stop"; }

/** Where the next Space starts playing from: resume from the head when it sits mid-band;
 *  replay from the band start when the last pass ran to the end (or the head is at/outside
 *  an edge — defensive; producers park the head inside). */
export function playFrom(range: [CompT, CompT], headC: CompT, stoppedAtEnd: boolean): CompT {
  const [a, b] = range;
  if (stoppedAtEnd || headC < a || headC >= b - 0.01) return a;
  return headC;
}

/** Findings shorter than this (seconds) are over before the ear lands on them. */
export const SHORT_FINDING = 1.0;

/** How a lint click on [t, tEnd] is heard. A finding long enough is its own band, played once. A
 *  short one, a point, or a silence (a gap alone is nothing to hear) gets AUD_ROLL of context
 *  each side and loops. `end` is null when the finding is a point. */
export function findingListen(t: number, tEnd: number | undefined, rule?: string): { end: number | null; widen: boolean; loop: boolean } {
  const end = tEnd !== undefined && tEnd > t + 0.02 ? tEnd : null;
  const short = end === null || end - t < SHORT_FINDING || rule === "tau-silence";
  return { end, widen: short, loop: short };
}
