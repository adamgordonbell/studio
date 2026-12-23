/**
 * tau-suspect-sliver — the conjunction is the whole rule, so the tests are mostly
 * about what it REFUSES to flag: short-but-worded (real speech, tau-energy-cut's
 * business) and wordless-but-long (a deliberate held beat).
 */

import { describe, it, expect } from "vitest";
import { computeSlivers, tauSuspectSliverRule } from "../lib/lint/rules/tau-suspect-sliver.js";
import { SLIVER_MAX } from "../lib/pause-piece.js";
import { compViews } from "../lib/lint/comp-view.js";
import type { DescriptDocument, Tau } from "../lib/types.js";

const slivers = (doc: DescriptDocument, judge?: Parameters<typeof computeSlivers>[1]) => computeSlivers(compViews(doc), judge);

let n = 0;
/** One composition tau: `dur` seconds of `ref`, carrying `text`. */
function tau(dur: number, text: string, extra: Partial<Tau> = {}): Tau {
  return {
    id: `t${++n}`,
    text: { string: text, attributes: [] },
    audioSegment: { mediaRefId: "ref1", offset: 0, duration: dur },
    ...extra,
  } as unknown as Tau;
}

function docOf(taus: Tau[], name = "draft1"): DescriptDocument {
  return { compositions: [{ name, timeline: { superTau: { taus } } }] } as unknown as DescriptDocument;
}

describe("computeSlivers", () => {
  it("flags a short wordless clip", () => {
    const issues = slivers(docOf([tau(0.15, "\n")]));
    expect(issues).toHaveLength(1);
    expect(issues[0].rule).toBe("tau-suspect-sliver");
    expect(issues[0].message).toContain("150ms");
  });

  it("does NOT flag a short clip that still has words", () => {
    // 0.150s of "have." is clipped speech — abrupt maybe, but not residue. If it
    // sounds wrong that is tau-energy-cut's judgement, made against audio.
    expect(slivers(docOf([tau(0.15, "have.")]))).toHaveLength(0);
  });

  it("does NOT flag a long wordless clip", () => {
    // A carried pause / room tone. draft1 has 30 of these over half a second.
    expect(slivers(docOf([tau(1.2, "\n")]))).toHaveLength(0);
  });

  it("treats SLIVER_MAX as exclusive", () => {
    expect(slivers(docOf([tau(SLIVER_MAX, "\n")]))).toHaveLength(0);
    expect(slivers(docOf([tau(SLIVER_MAX - 0.001, "\n")]))).toHaveLength(1);
  });

  it("counts whitespace-only text as wordless", () => {
    expect(slivers(docOf([tau(0.1, "   \n  ")]))).toHaveLength(1);
  });

  it("skips text-only taus (script clips, no audio to remove)", () => {
    const t = { id: "x", text: { string: "\n", attributes: [] } } as unknown as Tau;
    expect(slivers(docOf([t]))).toHaveLength(0);
  });

  it("files the clip's exact span as compTime/compTimeEnd on the comp clock", () => {
    // A sliver only has a meaningful comp time once preceded by real material, and
    // compTimeEnd is what both the audition arm and the Remove button consume.
    const taus = [tau(10, "hello there."), tau(0.2, "\n"), tau(5, "more.")];
    const issues = slivers(docOf(taus));
    expect(issues).toHaveLength(1);
    const d = issues[0].data as { compTime: number; compTimeEnd: number; tauId: string; durationS: number };
    expect(d.compTime).toBeCloseTo(10, 6);
    expect(d.compTimeEnd).toBeCloseTo(10.2, 6);
    expect(d.durationS).toBeCloseTo(0.2, 6);
    expect(d.tauId).toBe(taus[1].id);
  });

  it("measures rendered length, not source length, under a speed change", () => {
    // 0.6s of source at 2× plays as 0.3s — a sliver on the comp clock even though
    // the stored duration is over the threshold.
    const fast = tau(0.6, "\n", { audioSegment: { mediaRefId: "ref1", offset: 0, duration: 0.6, speed: 2 } } as Partial<Tau>);
    const issues = slivers(docOf([fast]));
    expect(issues).toHaveLength(1);
    expect((issues[0].data as { durationS: number }).durationS).toBeCloseTo(0.3, 6);
  });

  it("names the composition and reports one finding per comp", () => {
    const doc = {
      compositions: [
        { name: "draft1", timeline: { superTau: { taus: [tau(0.1, "\n")] } } },
        { name: "pre-edit-draft1", timeline: { superTau: { taus: [tau(0.1, "\n")] } } },
      ],
    } as unknown as DescriptDocument;
    const issues = slivers(doc);
    expect(issues.map((i) => (i.data as { compName: string }).compName)).toEqual(["draft1", "pre-edit-draft1"]);
  });

  it("ignores sequence scenes entirely", () => {
    // Comp-only by design: the comp-form delete path doesn't apply to scene taus,
    // and scene tau ids are cited by combinedRef…alignmentSource.
    const doc = {
      sequenceScenes: [{ id: "s1", timeline: { superTau: { taus: [tau(0.1, "\n")] } } }],
    } as unknown as DescriptDocument;
    expect(slivers(doc)).toHaveLength(0);
  });

  it("is never auto-fixable", () => {
    // Removal shortens the composition — `lint --fix` must not do it. Two independent
    // guards: the suspicion class (enforced by collectFixEdits) and fixable:false.
    expect(tauSuspectSliverRule.class).toBe("suspicion");
    expect(tauSuspectSliverRule.fix).toBeUndefined();
    expect(slivers(docOf([tau(0.15, "\n")]))[0].fixable).toBe(false);
  });
});

describe("finding identity", () => {
  it("carries source offsets that survive a comp shortening", () => {
    // The panel keys rows by srcStart/srcEnd; without them it falls back to the
    // message, whose mm:ss moves whenever an earlier clip is removed. Source offsets
    // are in the tau's own ref clock and don't move when the composition shortens.
    const t = tau(0.15, "\n", {
      audioSegment: { mediaRefId: "ref1", offset: 812.5, duration: 0.15 },
    } as Partial<Tau>);
    const d = slivers(docOf([tau(30, "words here."), t]))[0].data as {
      srcStart: number; srcEnd: number; compTime: number;
    };
    expect(d.srcStart).toBeCloseTo(812.5, 6);
    expect(d.srcEnd).toBeCloseTo(812.65, 6);
    // and they are NOT the comp clock — that's what moves
    expect(d.compTime).toBeCloseTo(30, 6);
  });
});
