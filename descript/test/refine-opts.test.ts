import { describe, it, expect } from "vitest";
import { FlagError } from "../cli/flags.js";
import { quoteLimit, resolveRefineOpts } from "../cli/plan-build.js";

// Locks the default-ON behavior of refine-loud-cuts (shipped in 888297e). The CLI
// enables the loud-edge round-up unless --no-refine-loud-cuts is passed; flipping
// that ternary or breaking the flag parse must fail a test, not pass silently.
describe("resolveRefineOpts (refine-loud-cuts CLI defaults)", () => {
  it("ON by default with no flags", () => {
    expect(resolveRefineOpts({})).toEqual({ reach: 0.35, loudDb: -40, gainDb: 10, reachScale: 0 });
  });

  it("--no-refine-loud-cuts disables it", () => {
    expect(resolveRefineOpts({ "no-refine-loud-cuts": "" })).toBeUndefined();
  });

  it("--refine-loud-cuts=<s> overrides reach (not loud)", () => {
    expect(resolveRefineOpts({ "refine-loud-cuts": "0.5" })).toMatchObject({ reach: 0.5, loudDb: -40 });
  });

  it("each axis flag maps to its own field", () => {
    expect(
      resolveRefineOpts({
        "refine-loud": "-30",
        "refine-gain": "8",
        "refine-reach-scale": "0.02",
      }),
    ).toEqual({ reach: 0.35, loudDb: -30, gainDb: 8, reachScale: 0.02 });
  });

  it.each(["refine-loud-cuts", "refine-loud", "refine-gain", "refine-reach-scale"])("--%s that is not a number stops the build", (flag) => {
    expect(() => resolveRefineOpts({ [flag]: "abc" })).toThrow(FlagError);
    expect(() => resolveRefineOpts({ [flag]: "1O" })).toThrow(`--${flag}: wants a number`);
  });
});

describe("--limit", () => {
  it("is a count of quotes, or nothing", () => {
    expect([quoteLimit({ limit: "5" }), quoteLimit({})]).toEqual([5, undefined]);
  });
  it.each(["abc", "5x", "0", "2.5", "-1"])("%s is refused, not read as no limit", (limit) => {
    expect(() => quoteLimit({ limit })).toThrow(FlagError);
  });
});
