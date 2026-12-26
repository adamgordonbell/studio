/**
 * lib/fst/sections.ts — a composition's sections: each heading marker, to where the next one stands.
 *
 * In: the markers in time order (lib/markers.ts) and the length. Out: named stretches of composition
 * time, and which one holds an instant. Must not know the page, or how wide a name may be.
 */
import { plus, zero, type CompT } from "../clock-types.js";
import type { MarkerAt } from "../markers.js";

export interface Section { text: string; t0: CompT; t1: CompT }

/** What comes before the first marker is in no section. An older build's marker still has its hashes. */
export function sectionsOf(markers: readonly Pick<MarkerAt, "text" | "compTime" | "inTauS">[], total: number): Section[] {
  const at = markers
    .map((m) => ({ text: m.text.replace(/\s+/g, " ").trim().replace(/^#+\s*/, "") || "(untitled)", t: plus(zero<CompT>(), Math.min(total, m.compTime + m.inTauS)) }))
    .sort((a, b) => a.t - b.t);
  return at.map(({ text, t }, i) => ({ text, t0: t, t1: at[i + 1]?.t ?? plus(zero<CompT>(), total) }));
}

/** The section that plays at `t`, -1 before the first. Of two at one place, the later. */
export function sectionAt(sections: readonly Section[], t: CompT): number {
  let on = -1;
  sections.forEach((s, i) => { if (s.t0 <= t + 1e-3) on = i; });
  return on;
}
