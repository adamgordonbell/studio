/**
 * comp-roundtrip/headings.ts — the headings a text has and the markers a composition has: how they
 * differ, and the edit that gives the composition the text's.
 *
 * Each side says where a heading stands as `n`, counted over words both sides have, so two headings
 * stand at one place exactly when their `n` is the same. Who counts what is the caller's: an edited
 * pull by the pull's own words (push.ts), an episode's draft by the words it and the composition
 * share (lib/episode/headings.ts).
 */

import { draftModel } from "../build/draft-model.js";
import type { Edit } from "../store/types.js";
import type { MarkerComponent, ResolvedComposition } from "../types.js";
import { isMarkerComponent } from "../types.js";
import { diffWords } from "../text/word-diff.js";

interface Heading {
  text: string;
  /** its place: how many of the words both sides have come before it */
  n: number;
  /** the words it stands before, for a message; "" at the end */
  before: string;
}
/** A heading of the text; `line` is 1-based. */
export interface Written extends Heading { line: number }
/** A marker of the composition. */
export interface Mark extends Heading { id: string }

/** One difference between a draft's headings and its composition's. */
export type HeadingDiff =
  | { kind: "not in draft"; text: string; before: string }
  | { kind: "not in composition"; text: string; line: number }
  | { kind: "moved"; text: string; line: number; before: string }
  | { kind: "reworded"; text: string; line: number; to: string };

/** A difference as every command prints it. */
export function describeHeading(d: HeadingDiff): string {
  const place = (before: string) => (before ? `before "${before}"` : "at the end");
  switch (d.kind) {
    case "not in draft": return `heading "${d.text}" is in the composition only, ${place(d.before)}`;
    case "not in composition": return `heading "${d.text}" (line ${d.line}) is in the draft only`;
    case "moved": return `heading "${d.text}" (line ${d.line}) stands somewhere else in the composition, ${place(d.before)}`;
    case "reworded": return `heading "${d.text}" (line ${d.line}) is "${d.to}" in the composition`;
  }
}

/** A marker's text as a draft that has it reads it back; undefined when a draft cannot have it. */
export const headingText = (raw: string): string | undefined => draftModel(`## ${raw.replace(/\s+/g, " ").trim().replace(/^#+\s*/, "")}`).headings[0]?.text;

export interface HeadingPair { written: number; mark: number; kind: "same" | "moved" | "reworded" }
export interface HeadingMatch { pairs: HeadingPair[]; diffs: HeadingDiff[] }

/** Which marker each heading is: the same words at the same place, in order; the same words elsewhere;
 *  then, of what is left, those at one place in order (one worded anew). Both lists are in order. */
export function matchHeadings(written: readonly Written[], marks: readonly Mark[]): HeadingMatch {
  const pairs: HeadingPair[] = [];
  const freeW = new Set(written.keys()), freeM = new Set(marks.keys());
  const pair = (w: number, m: number, kind: HeadingPair["kind"]) => { pairs.push({ written: w, mark: m, kind }); freeW.delete(w); freeM.delete(m); };
  const key = (h: Heading) => `${h.n}|${h.text}`;
  let w = 0, m = 0;
  for (const h of [...(diffWords(written.map(key), marks.map(key)) ?? []), { a0: written.length, a1: written.length, b1: marks.length }]) {
    while (w < h.a0) pair(w++, m++, "same");
    w = h.a1;
    m = h.b1;
  }
  const rest = (kind: HeadingPair["kind"], is: (i: number, j: number) => boolean) => {
    for (const i of [...freeW]) {
      const j = [...freeM].find((k) => is(i, k));
      if (j !== undefined) pair(i, j, kind);
    }
  };
  rest("moved", (i, j) => written[i].text === marks[j].text);
  // a heading that stays has the others of its place on the side they were
  const inOrder = (i: number, j: number) => pairs.every((p) => p.kind === "moved" || (p.written < i) === (p.mark < j));
  rest("reworded", (i, j) => written[i].n === marks[j].n && inOrder(i, j));
  pairs.sort((a, b) => a.written - b.written);

  const of = new Map(pairs.map((p) => [p.written, p]));
  const diffs = written.flatMap(({ text, line }, i): HeadingDiff[] => {
    const p = of.get(i);
    if (!p) return [{ kind: "not in composition", text, line }];
    if (p.kind === "moved") return [{ kind: "moved", text, line, before: marks[p.mark].before }];
    return p.kind === "reworded" ? [{ kind: "reworded", text, line, to: marks[p.mark].text }] : [];
  });
  return { pairs, diffs: [...diffs, ...[...freeM].map((j): HeadingDiff => ({ kind: "not in draft", text: marks[j].text, before: marks[j].before }))] };
}

export interface Anchor { tauId: string; location: number }

/** The two sides, and where a marker goes for a heading of the text. */
export interface HeadingSides {
  written: Written[];
  marks: Mark[];
  anchorOf: (written: number) => Anchor;
}

const markersOf = (rc: ResolvedComposition): MarkerComponent[] => (rc.composition.timeline?.noAudioTrack?.components ?? []).filter(isMarkerComponent);

/**
 * The edit that gives the composition the text's headings, none when they agree. A marker that is right
 * stays where it is, but one that shares its place with a heading that is not is set down again with it,
 * so that they come in the text's order. Markers no draft can have (blocked, no words) are kept.
 */
export function headingEdits(rc: ResolvedComposition, { written, marks, anchorOf }: HeadingSides): { edits: Edit[]; diffs: HeadingDiff[] } {
  const { pairs, diffs } = matchHeadings(written, marks);
  const compositionId = rc.composition.id;
  if (!diffs.length || !rc.taus.length) return { edits: [], diffs };
  if (diffs.every((d) => d.kind === "reworded")) {
    const texts = pairs.filter((p) => p.kind === "reworded").map((p) => ({ id: marks[p.mark].id, text: written[p.written].text }));
    return { edits: [{ type: "setMarkerTexts", compositionId, texts }], diffs };
  }
  const of = new Map(pairs.map((p) => [p.written, p]));
  const unsettled = new Set(written.flatMap((w, i) => (of.get(i)?.kind === "same" ? [] : [w.n])));
  const own = new Map(markersOf(rc).map((c) => [c.id, c]));
  const shown = new Set(marks.map((x) => x.id));
  const live = new Set(rc.taus.map((t) => t.id));
  const markers = written.map((w, i) => {
    const p = of.get(i), old = p && own.get(marks[p.mark].id);
    const at = old && !unsettled.has(w.n) ? old.tauAnchor : anchorOf(i);
    return { ...(old ? { id: old.id } : {}), text: p?.kind === "same" && old ? old.text : w.text, tauId: at.tauId, location: at.location ?? 0 };
  });
  const others = markersOf(rc).filter((c) => !shown.has(c.id) && live.has(c.tauAnchor?.tauId)).map((c) => ({ id: c.id, text: c.text, tauId: c.tauAnchor.tauId, location: c.tauAnchor.location ?? 0 }));
  return { edits: [{ type: "setMarkers", compositionId, markers: [...markers, ...others] }, ...(others.length ? [{ type: "sortCompositionComponents" as const, compositionId, track: "noAudioTrack" as const }] : [])], diffs };
}
