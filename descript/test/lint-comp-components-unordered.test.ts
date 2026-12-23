/**
 * comp-components-unordered: the check (Descript's getAreComponentsOrdered, mirrored in
 * lib/component-order.ts) and its fix (sortCompositionComponents — a stable re-sort by resolved
 * anchor time plus tiebreaker repair, anchors untouched).
 *
 * The fixture is the shape found on a real video project (2026-09-25): cards[4] on tau 25
 * stored before cards[5] on tau 23, and the same pair on noAudioTrack ("5. Definition" then
 * "6. Alice · plus one"). Descript rejected the document at load.
 */

import { asRef } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { compComponentsUnorderedRule } from "../lib/lint/rules/comp-components-unordered.js";
import { allRules, runLint, collectFixEdits } from "../lib/lint/index.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { makeTau, resolveProject } from "../lib/doc-helpers.js";
import { restoreComponentOrder } from "../lib/store/anchors.js";
import { refLookup } from "../lib/app-clips.js";
import { clipIndex, sortTrackComponents, findOrderViolations } from "../lib/component-order.js";
import type { CardBoundaryComponent, Composition, DescriptDocument, MarkerComponent, Tau, Timeline } from "../lib/types.js";
import { runRule } from "../lib/lint/inputs.js";

// ─── Fixture ─────────────────────────────────────────────────────────────────

function taus(n: number): Tau[] {
  return Array.from({ length: n }, (_, i) => makeTau({ text: `word${i}\n`, duration: 1 + (i % 3) * 0.5, mediaRefId: "ref-1", offset: asRef(i * 2) }));
}

function card(id: string, tau: Tau, tb: number, extra: Partial<CardBoundaryComponent> = {}): CardBoundaryComponent {
  return { type: "cardBoundaryComponent", id, tauAnchor: { tauId: tau.id, location: 0 }, sortTiebreaker: tb, layers: [], ...extra };
}

function marker(id: string, text: string, tau: Tau, tb: number, extra: Partial<MarkerComponent> = {}): MarkerComponent {
  return { type: "markerComponent", id, text, tauAnchor: { tauId: tau.id, location: 0 }, sortTiebreaker: tb, ...extra };
}

/** full2's shape: seven headings; the 5th and 6th stored in swapped time order on both tracks. */
function full2Shape(): { comp: Composition; taus: Tau[] } {
  const t = taus(40);
  const anchors = [0, 11, 12, 17, 25, 23, 34]; // tau index per heading, in STORED order
  const names = ["1. Migration", "2. Title card", "3. Everything retries", "4. The shape", "5. Definition", "6. Alice · plus one", "7. A change"];
  const cards = anchors.map((a, i) => card(`card-${i}`, t[a], 0.002 + i * 0.001));
  const markers = anchors.map((a, i) => marker(`marker-${i}`, names[i], t[a], 0.003 + i * 0.001));
  // full2's first marker also carries an offsetFromBaseTime — harmless, and part of the shape.
  markers[0].offsetFromBaseTime = 1.49;
  const comp: Composition = {
    id: "full2",
    name: "full2",
    timeline: {
      id: "tl-full2",
      superTau: { id: "st-full2", taus: t },
      cards: { id: "cards-full2", type: "cardTrack", components: cards },
      noAudioTrack: { id: "noaudio-full2", type: "noAudioTrack", components: markers },
      pins: { id: "pins-full2", type: "pinsTrack", components: [] },
      cues: { id: "cues-full2", type: "cueTrack", components: [] },
    },
  } as Composition;
  return { comp, taus: t };
}

function doc(compositions: Composition[]): DescriptDocument {
  return {
    documentVersion: "134.0.0",
    projectId: "test-project-id",
    mediaLibrary: { mediaRefs: [{ id: "ref-1", assetGuid: "asset-1" } as never] },
    compositions,
    sequenceScenes: [],
    transcripts: [],
  } as DescriptDocument;
}

const tauIdOf = (c: unknown) => (c as { tauAnchor: { tauId: string } }).tauAnchor.tauId;
const tbOf = (c: unknown) => (c as { sortTiebreaker?: number }).sortTiebreaker ?? 0;

// ─── check ───────────────────────────────────────────────────────────────────

describe("comp-components-unordered: check", () => {
  it("flags the swapped pair on both tracks of the full2 shape, as fixable, naming the track", () => {
    const { comp } = full2Shape();
    const issues = runRule(compComponentsUnorderedRule, doc([comp]));
    expect(issues.map((i) => i.message.split(" ")[0])).toEqual(["noAudioTrack[4→5]", "cards[4→5]"]);
    expect(issues.every((i) => i.fixable)).toBe(true);
    expect(issues.map((i) => i.data)).toEqual([
      { compositionId: "full2", track: "noAudioTrack" },
      { compositionId: "full2", track: "cards" },
    ]);
    expect(issues[0].message).toMatch(/"6\. Alice · plus one"/);
  });

  it("is quiet on an ordered composition, and on a same-tau tie with increasing tiebreakers", () => {
    const t = taus(4);
    const comp = {
      id: "c",
      name: "c",
      timeline: {
        id: "tl",
        superTau: { id: "st", taus: t },
        cards: { id: "cards", type: "cardTrack", components: [card("a", t[0], 0.002), card("b", t[2], 0.003)] },
        noAudioTrack: {
          id: "na",
          type: "noAudioTrack",
          components: [marker("m1", "one", t[2], 0.003), marker("m2", "two", t[2], 0.004)],
        },
      },
    } as unknown as Composition;
    expect(runRule(compComponentsUnorderedRule, doc([comp]))).toEqual([]);
  });

  it("flags an exact tie (same tau, location, offset AND tiebreaker) and a decreasing tiebreaker", () => {
    const t = taus(4);
    const comp = {
      id: "c",
      name: "c",
      timeline: {
        id: "tl",
        superTau: { id: "st", taus: t },
        noAudioTrack: {
          id: "na",
          type: "noAudioTrack",
          components: [marker("m1", "one", t[1], 0.003), marker("m2", "two", t[1], 0.003), marker("m3", "three", t[3], 0.002)],
        },
      },
    } as unknown as Composition;
    const issues = runRule(compComponentsUnorderedRule, doc([comp]));
    expect(issues.map((i) => i.message.split(" ")[0])).toEqual(["noAudioTrack[0→1]", "noAudioTrack[1→2]"]);
  });
});

// ─── fix ─────────────────────────────────────────────────────────────────────

describe("comp-components-unordered: fix (sortCompositionComponents)", () => {
  it("produces one edit per offending track, however many pairs were reported", () => {
    const { comp, taus: t } = full2Shape();
    // a second bad pair on cards
    comp.timeline.cards!.components.push(card("card-7", t[38], 0.009), card("card-8", t[36], 0.01));
    const d = doc([comp]);
    const issues = runRule(compComponentsUnorderedRule, d);
    expect(issues).toHaveLength(3);
    const edits = compComponentsUnorderedRule.fix!(resolveProject(d), issues);
    expect(edits).toEqual([
      { type: "sortCompositionComponents", compositionId: "full2", track: "noAudioTrack" },
      { type: "sortCompositionComponents", compositionId: "full2", track: "cards" },
    ]);
  });

  it("is an auto-fix: collectFixEdits includes it", () => {
    const { comp } = full2Shape();
    const d = doc([comp]);
    expect(compComponentsUnorderedRule.autoFix).toBe(true);
    const edits = collectFixEdits(runLint(d, allRules), resolveProject(d), allRules);
    expect(edits.filter((e) => e.type === "sortCompositionComponents")).toHaveLength(2);
  });

  it("re-sorts full2 by anchor time, keeps every anchor, repairs tiebreakers, and keeps cards paired with markers", () => {
    const { comp, taus: t } = full2Shape();
    const d = doc([comp]);
    const project = resolveProject(d);
    const before = {
      cards: Object.fromEntries(comp.timeline.cards!.components.map((c) => [(c as CardBoundaryComponent).id, { ...(c as CardBoundaryComponent).tauAnchor }])),
      markers: Object.fromEntries(comp.timeline.noAudioTrack!.components.map((c) => [(c as MarkerComponent).id, { ...(c as MarkerComponent).tauAnchor }])),
    };
    const issues = runRule(compComponentsUnorderedRule, d);
    const result = applyEdits(project, compComponentsUnorderedRule.fix!(project, issues));
    const tl = result.doc.compositions[0].timeline;

    // Stored order is now time order: heading 6 (tau 23) before heading 5 (tau 25).
    const cardTaus = tl.cards!.components.map((c) => t.findIndex((x) => x.id === tauIdOf(c)));
    expect(cardTaus).toEqual([0, 11, 12, 17, 23, 25, 34]);
    expect(tl.cards!.components.map((c) => (c as CardBoundaryComponent).id)).toEqual(["card-0", "card-1", "card-2", "card-3", "card-5", "card-4", "card-6"]);
    expect(tl.noAudioTrack!.components.map((c) => (c as MarkerComponent).text)).toEqual([
      "1. Migration", "2. Title card", "3. Everything retries", "4. The shape", "6. Alice · plus one", "5. Definition", "7. A change",
    ]);

    // Every component still hangs off the tau it did — only position and tiebreaker changed.
    for (const c of tl.cards!.components) expect((c as CardBoundaryComponent).tauAnchor).toEqual(before.cards[(c as CardBoundaryComponent).id]);
    for (const c of tl.noAudioTrack!.components) expect((c as MarkerComponent).tauAnchor).toEqual(before.markers[(c as MarkerComponent).id]);

    // Cards and markers pair by anchor tau, so the two independent sorts agree.
    expect(tl.noAudioTrack!.components.map(tauIdOf)).toEqual(tl.cards!.components.map(tauIdOf));

    // Tiebreakers never decrease (gP), and the carried-past component got a strictly greater one.
    for (const track of [tl.cards!, tl.noAudioTrack!]) {
      const tbs = track.components.map(tbOf);
      for (let i = 1; i < tbs.length; i++) expect(tbs[i]).toBeGreaterThanOrEqual(tbs[i - 1]);
    }
    expect(tbOf(tl.cards!.components[5])).toBeGreaterThan(tbOf(tl.cards!.components[4]));

    // And Descript would accept it.
    expect(runRule(compComponentsUnorderedRule, result.doc)).toEqual([]);
  });

  it("refuses when the composition is unknown", () => {
    const { comp } = full2Shape();
    const project = resolveProject(doc([comp]));
    expect(() => applyEdits(project, [{ type: "sortCompositionComponents", compositionId: "nope", track: "cards" }])).toThrow(/composition nope not found/);
  });
});

// ─── sortTrackComponents / restoreComponentOrder ─────────────────────────────

describe("sortTrackComponents", () => {
  const refOf = refLookup(doc([]));
  const sortCards = (timeline: Timeline) => sortTrackComponents({ timeline }, "cards", clipIndex({ timeline }, refOf));

  function timeline(components: unknown[], t: Tau[]): Timeline {
    return { id: "tl", superTau: { id: "st", taus: t }, cards: { id: "cards", type: "cardTrack", components: components as never[] } } as Timeline;
  }

  it("leaves an ordered track untouched (same array reference, 0 moved)", () => {
    const t = taus(5);
    const tl = timeline([card("a", t[0], 0.002), card("b", t[2], 0.003), card("c", t[4], 0.004)], t);
    const ref = tl.cards!.components;
    expect(sortCards(tl)).toBe(0);
    expect(tl.cards!.components).toBe(ref);
  });

  it("orders same-tau components by (location, offsetFromBaseTime, tiebreaker) and is stable on exact ties", () => {
    const t = taus(3);
    const a = card("a", t[1], 0.004, { tauAnchor: { tauId: t[1].id, location: 3 } });
    const b = card("b", t[1], 0.003, { tauAnchor: { tauId: t[1].id, location: 0 }, offsetFromBaseTime: 0.2 });
    const c = card("c", t[1], 0.002, { tauAnchor: { tauId: t[1].id, location: 0 } });
    const tie1 = card("tie1", t[2], 0.005);
    const tie2 = card("tie2", t[2], 0.005); // exact tie with tie1 — stays after it
    const tl = timeline([tie2, a, b, tie1, c], t);
    sortCards(tl);
    // c (loc 0, off 0) < b (loc 0, off 0.2) < a (loc 3) on tau 1; then tau 2's tie in original order.
    expect(tl.cards!.components.map((x) => (x as CardBoundaryComponent).id)).toEqual(["c", "b", "a", "tie2", "tie1"]);
  });

  it("keeps anchorless and dangling components in their slots", () => {
    const t = taus(3);
    const dangling = card("dangling", { id: "gone" } as Tau, 0.001);
    const bare = { type: "cardBoundaryComponent", id: "bare" };
    const tl = timeline([card("late", t[2], 0.003), dangling, bare, card("early", t[0], 0.002)], t);
    sortCards(tl);
    expect(tl.cards!.components.map((x) => (x as { id: string }).id)).toEqual(["early", "dangling", "bare", "late"]);
  });

  it("restoreComponentOrder sorts every ordered track and then repairs tiebreakers", () => {
    const { comp } = full2Shape();
    const moved = restoreComponentOrder(comp, refOf);
    expect(moved).toBe(4); // two components swapped on each of two tracks
    expect(findOrderViolations(comp.timeline.cards!.components, clipIndex(comp, refOf))).toEqual([]);
    expect(findOrderViolations(comp.timeline.noAudioTrack!.components, clipIndex(comp, refOf))).toEqual([]);
    expect(restoreComponentOrder(comp, refOf)).toBe(0); // idempotent
  });
});

// ─── the safety net: any edit batch leaves the tracks ordered ────────────────

describe("applyEdits restores component order after any batch", () => {
  it("an unrelated edit on an unordered composition leaves it ordered", () => {
    const { comp } = full2Shape();
    const project = resolveProject(doc([comp]));
    const result = applyEdits(project, [
      { type: "setMarkerTexts", compositionId: "full2", texts: [{ id: "marker-0", text: "1. Migration (renamed)" }] },
    ]);
    expect(runRule(compComponentsUnorderedRule, result.doc)).toEqual([]);
    expect((result.doc.compositions[0].timeline.noAudioTrack!.components[0] as MarkerComponent).text).toBe("1. Migration (renamed)");
  });
});
