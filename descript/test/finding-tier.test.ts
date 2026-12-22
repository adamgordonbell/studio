import { describe, it, expect } from "vitest";
import { findingTier } from "../lib/fst/tier.js";

describe("findingTier", () => {
  it("puts audible defects in fix", () => {
    expect(findingTier({ rule: "tau-crosstalk" })).toBe("fix");
    expect(findingTier({ rule: "tau-suspect-gap" })).toBe("fix");
    expect(findingTier({ rule: "seq-stored-vs-rebuilt", severity: "error" })).toBe("fix");
  });
  it("keeps fillers and quiet cuts out of fix", () => {
    expect(findingTier({ rule: "tau-filler", category: "near", conf: "high" })).toBe("check");
    expect(findingTier({ rule: "tau-filler", category: "near", conf: "rescued" })).toBe("check");
    expect(findingTier({ rule: "tau-crosstalk", category: "continuer" })).toBe("check");
    expect(findingTier({ rule: "tau-continuer" })).toBe("check"); // retired: a category of tau-crosstalk
    expect(findingTier({ rule: "tau-energy-cut" })).toBe("fix"); // retired: read as tau-cut-sound
  });
  it("puts every cut through a sound in fix, whatever the row offers", () => {
    expect(findingTier({ rule: "tau-cut-sound", category: "own-off-tile", cutDb: -10 })).toBe("fix");
    expect(findingTier({ rule: "tau-cut-sound", category: "other-word", redact: true })).toBe("fix");
    expect(findingTier({ rule: "tau-cut-sound", category: "other-noise", spreadOut: {} })).toBe("fix");
    expect(findingTier({ rule: "tau-cut-sound", category: "own-off-tile", moveEdge: {} })).toBe("fix");
    expect(findingTier({ rule: "tau-cut-sound", category: "own-touching" })).toBe("fix");
  });
  it("low confidence drops one tier", () => {
    expect(findingTier({ rule: "tau-filler", category: "near", conf: "low" })).toBe("info");
    expect(findingTier({ rule: "tau-crosstalk", conf: "low" })).toBe("check");
    expect(findingTier({ rule: "track-sync", severity: "error", conf: "low" })).toBe("fix");
  });
  it("planned slivers are info, listen slivers are check", () => {
    expect(findingTier({ rule: "tau-suspect-sliver", sliverAction: "absorb" })).toBe("info");
    expect(findingTier({ rule: "tau-suspect-sliver", sliverAction: "listen" })).toBe("check");
    expect(findingTier({ rule: "tau-tight-seam" })).toBe("info");
    expect(findingTier({ rule: "seq-stored-vs-rebuilt", severity: "warn" })).toBe("info");
  });
  it("a piece of a pause is info whatever its plan; a wordless clip that fails the tests is check", () => {
    expect(findingTier({ rule: "tau-suspect-sliver", sliverAction: "listen", pause: true })).toBe("info");
    expect(findingTier({ rule: "tau-suspect-sliver", sliverAction: "absorb", pause: false })).toBe("check");
    expect(findingTier({ rule: "tau-suspect-sliver", sliverAction: "keep", pause: false })).toBe("check");
    // not judged (no labels): the plan decides, as before
    expect(findingTier({ rule: "tau-suspect-sliver", sliverAction: "keep" })).toBe("info");
  });
});
