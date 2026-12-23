/**
 * redact-bleeds-edits.test.ts — target selection for the redact-bleeds batch op.
 *
 * The apply path is buildTrackRedactEdit (covered by the FST edit suites); what
 * this op adds is WHICH findings get applied: tau-cut-sound rows with a mute on offer
 * only, ignores honoured (also those stored under the retired tau-energy-cut name),
 * comp-scoped, the same sound sliced from two faces deduped.
 */

import { describe, it, expect } from "vitest";
import { selectBleedTargets } from "../lib/redact-bleeds-edits.js";
import type { IgnoreEntry } from "../lib/fst/ignores.js";
import { trackSpan } from "../lib/lint/finding-span.js";
import { asTrack, asRef } from "../lib/clock-types.js";
import { compClip } from "../lib/lint/subject.js";
import type { RuleName } from "../lib/lint/rule-names.js";

// Partial payloads on purpose (a row of another rule, a redact flag with no mute), so not IssueData.
function issue(data: Record<string, unknown>, comp = "draft", rule: RuleName = "tau-cut-sound") {
  return { rule, data, subject: compClip("clip", comp) } as never;
}
/** A cut through the other speaker's word at `at` on their track, with a mute of [s0,s1]. */
const bleed = (speaker: string, s0: number, s1: number, comp = "draft", compTime = 10, at = (s0 + s1) / 2, category = "other-word") =>
  issue({ compTime, speaker, category, redact: true, mutes: [{ speaker, s0, s1 }], ...trackSpan(asTrack(at - 0.02), asTrack(at + 0.02)) }, comp);
/** The clip's own word sliced: no mute. */
const ownCut = (speaker: string, at: number) =>
  issue({ compTime: 20, speaker, category: "own-off-tile", ...trackSpan(asTrack(at - 0.02), asTrack(at + 0.02)) });

describe("selectBleedTargets", () => {
  it("takes the rows with a mute on offer only; the clip's own sound is never a target", () => {
    const r = selectBleedTargets([bleed("don", 100.0, 100.4), ownCut("adam", 50.2)], []);
    expect(r.mute).toBe(1);
    expect(r.listenFirst).toBe(1);
    expect(r.targets).toEqual([{ speaker: "don", s0: 100.0, s1: 100.4, what: "word", compTime: 10 }]);
  });

  it("a breath or noise of theirs is a target too, and says so", () => {
    const r = selectBleedTargets([bleed("don", 100.0, 100.3, "draft", 10, 100.1, "other-noise")], []);
    expect(r.targets.map((t) => t.what)).toEqual(["noise"]);
  });

  it("dedupes the same sound sliced from two faces", () => {
    const r = selectBleedTargets([bleed("don", 100.0, 100.4, "draft", 10, 100.05), bleed("don", 100.0, 100.4, "draft", 12, 100.3)], []);
    expect(r.targets).toHaveLength(1);
  });

  it("honours FST ignores of the row", () => {
    const ignores: IgnoreEntry[] = [{ rule: "tau-cut-sound", speaker: "don", s0: asRef(100.18), s1: asRef(100.22) }];
    const r = selectBleedTargets([bleed("don", 100.0, 100.4), bleed("don", 200.0, 200.3)], ignores);
    expect(r.ignored).toBe(1);
    expect(r.targets.map((t) => t.s0)).toEqual([200.0]);
  });

  it("an ignore stored under the retired tau-energy-cut (the bleeding word's span) still skips the cut in it", () => {
    const ignores: IgnoreEntry[] = [{ rule: "tau-energy-cut", speaker: "don", s0: asRef(100.0), s1: asRef(100.4) }];
    const r = selectBleedTargets([bleed("don", 100.0, 100.4, "draft", 10, 100.1), bleed("adam", 100.0, 100.4, "draft", 10, 100.1)], ignores);
    expect(r.ignored).toBe(1);
    expect(r.targets.map((t) => t.speaker)).toEqual(["adam"]); // another track's cut is another finding
  });

  it("comp scoping filters targets but same-word bleeds in other comps don't leak in", () => {
    const r = selectBleedTargets([bleed("don", 100.0, 100.4, "draft"), bleed("don", 300.0, 300.5, "other-comp")], [], "draft");
    expect(r.targets.map((t) => t.s0)).toEqual([100]);
  });

  it("other rules, and a redact flag with no mute, are ignored", () => {
    const r = selectBleedTargets(
      [issue({ redact: true, mutes: [{ speaker: "x", s0: 1, s1: 2 }], ...trackSpan(asTrack(1), asTrack(2)), speaker: "x" }, "draft", "tau-filler"), issue({ redact: true, speaker: "don" })],
      [],
    );
    expect(r.targets).toHaveLength(0);
    expect(r.listenFirst).toBe(1); // the mute-less row can't be applied — counted listen-first
  });
});
