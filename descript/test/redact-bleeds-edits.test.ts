/**
 * redact-bleeds-edits.test.ts — target selection for the redact-bleeds batch op.
 *
 * The apply path is buildTrackRedactEdit (covered by the FST edit suites); what
 * this op adds is WHICH findings get auto-applied: redact-other only, ignores
 * honoured, comp-scoped, start/end duplicate faces deduped.
 */

import { describe, it, expect } from "vitest";
import { selectBleedTargets } from "../lib/redact-bleeds-edits.js";
import type { IgnoreEntry } from "../lib/fst/ignores.js";
import { trackSpan } from "../lib/lint/finding-span.js";
import { asTrack, asRef } from "../lib/clock-types.js";
import type { RuleName } from "../lib/lint/rule-names.js";

// Partial payloads on purpose (a row with no span, a span on the wrong rule), so not IssueData.
function issue(data: Record<string, unknown>, rule: RuleName = "tau-energy-cut") {
  return { rule, data } as never;
}
const bleed = (speaker: string, s0: number, s1: number, compName = "draft", compTime = 10) =>
  issue({ compName, compTime, speaker, redact: true, ...trackSpan(asTrack(s0), asTrack(s1)) });
const loudCut = (speaker: string, s0: number, s1: number) =>
  issue({ compName: "draft", compTime: 20, speaker, redact: false, ...trackSpan(asTrack(s0), asTrack(s1)), category: "within-reach" });

describe("selectBleedTargets", () => {
  it("takes redact-other only; listen-first categories are never targets", () => {
    const r = selectBleedTargets([bleed("don", 100.0, 100.4), loudCut("adam", 50.0, 50.5)], []);
    expect(r.redactOther).toBe(1);
    expect(r.listenFirst).toBe(1);
    expect(r.targets).toEqual([{ speaker: "don", s0: 100.0, s1: 100.4, compName: "draft", compTime: 10 }]);
  });

  it("dedupes the same bleeding word flagged from two faces", () => {
    const r = selectBleedTargets([bleed("don", 100.0, 100.4), bleed("don", 100.0, 100.4)], []);
    expect(r.targets).toHaveLength(1);
  });

  it("honours FST ignores", () => {
    const ignores: IgnoreEntry[] = [{ rule: "tau-energy-cut", speaker: "don", s0: asRef(100.0), s1: asRef(100.4) }];
    const r = selectBleedTargets([bleed("don", 100.0, 100.4), bleed("don", 200.0, 200.3)], ignores);
    expect(r.ignored).toBe(1);
    expect(r.targets.map((t) => t.s0)).toEqual([200.0]);
  });

  it("comp scoping filters targets but same-word bleeds in other comps don't leak in", () => {
    const r = selectBleedTargets(
      [bleed("don", 100.0, 100.4, "draft"), bleed("don", 300.0, 300.5, "other-comp")],
      [],
      "draft",
    );
    expect(r.targets.map((t) => t.compName)).toEqual(["draft"]);
  });

  it("non-energy-cut rules and payloads without spans are ignored", () => {
    const r = selectBleedTargets(
      [issue({ redact: true, ...trackSpan(asTrack(1), asTrack(2)), speaker: "x" }, "tau-filler"), issue({ redact: true, speaker: "don" })],
      [],
    );
    expect(r.targets).toHaveLength(0);
    expect(r.listenFirst).toBe(1); // the span-less redact row can't be applied — counted listen-first
  });
});

describe("selectBleedTargets — the span's clock", () => {
  it("a redact row whose span is not track time is never a target", () => {
    const seqRow = { rule: "tau-energy-cut", severity: "warn", message: "", data: { compName: "draft", speaker: "don", redact: true, srcStart: 10, srcEnd: 11, spanClock: "seq" } };
    const untagged = { rule: "tau-energy-cut", severity: "warn", message: "", data: { compName: "draft", speaker: "don", redact: true, srcStart: 10, srcEnd: 11 } };
    const r = selectBleedTargets([seqRow, untagged] as never, []);
    expect(r.targets).toEqual([]);
  });
});
