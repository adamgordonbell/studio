/**
 * sliver-plan.test.ts — the per-sliver verdict (lib/fst/sliver-plan.ts), one case per kind.
 */

import { asRef, type RefT } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { makeTau } from "../lib/doc-helpers";
import { planSliver } from "../lib/fst/sliver-plan";
import type { LabelsByRef } from "../lib/label-lift.js";
import { tilingTo } from "./tiling-fixture.js";

const REF = "ref-1";
const clip = (id: string, offset: number, duration: number, text = "words here\n") =>
  Object.assign(makeTau({ text, mediaRefId: REF, offset: asRef(offset), duration }), { id });
const tiles = (...spans: [string, number, number][]): LabelsByRef => ({ [REF]: tilingTo<RefT>(0, ...spans) });

describe("planSliver", () => {
  it("absorbs a silent sliver whose neighbour can grow into silence", () => {
    const taus = [clip("a", 0, 10), clip("s", 10.5, 0.2, "\n"), clip("b", 20, 5)];
    const p = planSliver(taus, "s", tiles(["word", 0, 10], ["silence", 10, 11], ["word", 20, 25]));
    expect(p?.action).toBe("absorb");
    expect(p?.absorb?.tauId).toBe("a");
  });

  it("deletes an orphan stub under 50ms, voiced or not", () => {
    const taus = [clip("a", 0, 10), clip("s", 30, 0.03, "\n"), clip("b", 50, 5)];
    expect(planSliver(taus, "s", tiles(["word", 0, 60]))?.action).toBe("delete");
    expect(planSliver(taus, "s", {})?.action).toBe("delete"); // geometry alone decides it
  });

  it("never deletes a stub that continues a neighbour's audio", () => {
    const taus = [clip("a", 0, 10), clip("s", 10, 0.03, "\n"), clip("b", 50, 5)];
    expect(planSliver(taus, "s", tiles(["word", 0, 60]))?.action).toBe("listen");
  });

  it("keeps silence nothing can absorb (both neighbours would grow into words)", () => {
    const taus = [clip("a", 0, 10), clip("s", 30, 0.127, "\n"), clip("b", 50, 5)];
    const p = planSliver(taus, "s", tiles(["word", 0, 29], ["silence", 29, 31], ["word", 31, 60]));
    expect(p?.action).toBe("keep");
  });

  it("keeps silence between struck clips, which give back no time, and says that is why", () => {
    const struck = (t: ReturnType<typeof clip>) => ({ ...t, isBlocked: true });
    const p = planSliver([struck(clip("a", 0, 10)), clip("s", 30, 0.127, "\n"), struck(clip("b", 50, 5))], "s", tiles(["silence", 0, 60]));
    expect(p).toMatchObject({ action: "keep", why: expect.stringContaining("a clip beside it is struck") });
  });

  it("keeps labelled silence only when the rule does not know it fails the pause tests", () => {
    const taus = [clip("a", 0, 10), clip("s", 30, 0.127, "\n"), clip("b", 50, 5)];
    const t = tiles(["word", 0, 29], ["silence", 29, 31], ["word", 31, 60]);
    expect(planSliver(taus, "s", t, { pause: true })?.action).toBe("keep");
    const p = planSliver(taus, "s", t, { pause: false, pauseWhy: 'adam\'s word "And" is in it' });
    expect(p?.action).toBe("listen");
    expect(p?.why).toContain('"And"');
  });

  it("never absorbs or deletes a wordless clip of SLIVER_MAX or more", () => {
    const taus = [clip("a", 0, 10), clip("s", 10.5, 0.6, "\n"), clip("b", 20, 5)];
    const p = planSliver(taus, "s", tiles(["word", 0, 10], ["silence", 10, 11.5], ["word", 20, 25]), { pause: false, pauseWhy: "noise on don's track" });
    expect(p?.action).toBe("listen");
  });

  it("sends a longer voiced fragment to the ear, and unlabelled audio too", () => {
    const taus = [clip("a", 0, 10), clip("s", 30, 0.154, "\n"), clip("b", 50, 5)];
    expect(planSliver(taus, "s", tiles(["word", 0, 60]))?.action).toBe("listen");
    expect(planSliver(taus, "s", {})?.action).toBe("listen");
  });
});
