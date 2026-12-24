/**
 * delta.ts — what an edit did to the findings: those that are gone, those still there, those it made.
 *
 *   in      the findings before and after, and how to read one (`Known`)
 *   out     `{ gone, still, made }`
 *   owns    when a finding of one lint is a finding of another (`sameKnown`)
 *   not     what was to be cleared, or which new ones are all right (row-law.ts)
 *
 * A finding with a span is known by its place on the recordings (`sameFinding`), one without by its rule
 * and what it is about. A stretch that plays twice is two findings of one place: while either is there,
 * both are. The save gate asks another question, by exact id and with counts (lib/no-new.ts).
 *
 * Bundled into the browser client.
 */
import { aboutOf, compositionOf } from "../lint/subject.js";
import { currentRule } from "../lint/rule-names.js";
import type { Issue } from "../lint/types.js";
import { pushTo } from "../maps.js";
import { findingIdOf, probeOfRow, sameFinding, type FindingProbe } from "./finding-id.js";
import { probKey } from "./row-list.js";
import type { LintRow } from "./routes.js";

/** What a finding is known by. */
export interface Known {
  rule: string;
  /** its span and place; null when it has none */
  probe: FindingProbe | null;
  /** its rule and what it is about, as text: asked when it has no span */
  about: string;
  /** the composition it is in, where findings of several are compared */
  comp?: string;
}

/** Is it the same finding? */
export const sameKnown = (a: Known, b: Known): boolean =>
  a.comp === b.comp && (a.probe && b.probe ? sameFinding(a.probe, b.probe) : !a.probe && !b.probe && a.about === b.about);

/** A finding as the lint gives it, once stamped (finding-stamp.ts). */
export const knownIssue = (i: Issue): Known => ({ rule: i.rule, probe: findingIdOf(i), about: `${i.rule}|${aboutOf(i)}`, comp: compositionOf(i.subject) });
/** A row of one composition's list. */
export const knownRow = (r: LintRow): Known => ({ rule: r.rule, probe: r.mark ? null : probeOfRow({ ...r, raw: r.raw }), about: probKey(r) });

export interface Delta<T> {
  gone: T[];
  still: { was: T; now: T }[];
  made: T[];
}

export function delta<T>(before: readonly T[], after: readonly T[], known: (finding: T) => Known): Delta<T> {
  const read = (list: readonly T[]) => list.map((finding) => ({ finding, is: known(finding) }));
  // only findings of one rule in one composition can be the same
  const kind = ({ is }: { is: Known }): string => `${currentRule(is.rule)}|${is.comp ?? ""}`;
  const [was, now] = [read(before), read(after)];
  const by = (list: typeof was): Map<string, typeof was> => {
    const out = new Map<string, typeof was>();
    for (const x of list) pushTo(out, kind(x), x);
    return out;
  };
  const [wasBy, nowBy] = [by(was), by(now)];
  const out: Delta<T> = { gone: [], still: [], made: [] };
  for (const w of was) {
    const n = nowBy.get(kind(w))?.find((x) => sameKnown(x.is, w.is));
    if (n) out.still.push({ was: w.finding, now: n.finding });
    else out.gone.push(w.finding);
  }
  for (const n of now) if (!wasBy.get(kind(n))?.some((x) => sameKnown(x.is, n.is))) out.made.push(n.finding);
  return out;
}
