/**
 * lint-inputs — what a rule is given (lib/lint/inputs.ts), and what the runner does when a
 * rule's needs cannot be met.
 */
import { describe, it, expect } from "vitest";
import { allRules, runLint, runRule, isDocOnly, anyRuleReads } from "../lib/lint/index.js";
import { lintInputs, missingLayers } from "../lib/lint/inputs.js";
import { tauEnergyCutRule } from "../lib/lint/rules/tau-energy-cut.js";
import { tauOverhangRule } from "../lib/lint/rules/tau-overhang.js";
import type { DescriptDocument } from "../lib/types.js";

const EMPTY = { compositions: [], mediaLibrary: { mediaRefs: [] } } as unknown as DescriptDocument;

describe("lint inputs", () => {
  it("builds each derived layer once and shares it", () => {
    const inp = lintInputs({ doc: EMPTY });
    expect(inp.project).toBe(inp.project);
    expect(inp.clocks).toBe(inp.clocks);
    expect(inp.project.doc).toBe(EMPTY);
  });

  it("a source layer is missing when not supplied or empty; derived layers never are", () => {
    expect(missingLayers({ doc: EMPTY }, ["tracks", "mix", "project", "clocks", "labels"])).toEqual(["tracks", "mix"]);
    expect(missingLayers({ doc: EMPTY, tracks: [], mix: new Map() }, ["tracks", "mix"])).toEqual(["tracks", "mix"]);
  });

  it("the runner reports a rule it could not run, instead of an unexplained empty result", () => {
    const res = runLint(EMPTY, [tauEnergyCutRule, tauOverhangRule]);
    expect(res.skipped.get("tau-energy-cut")).toEqual(["tracks"]);
    expect(res.issuesByRule.get("tau-energy-cut")).toEqual([]);
    // tau-overhang only WANTS audio: it runs without it
    expect(res.skipped.has("tau-overhang")).toBe(false);
    expect(runRule(tauEnergyCutRule, EMPTY)).toEqual([]);
  });

  it("every rule that needs a source layer is not doc-only, and the audio lookups agree", () => {
    for (const r of allRules) {
      const src = (r.needs ?? []).some((l) => l === "tracks" || l === "mix");
      if (src) expect(isDocOnly(r), r.name).toBe(false);
    }
    expect(anyRuleReads("tracks")).toBe(true);
    expect(anyRuleReads("mix", [tauEnergyCutRule])).toBe(false);
    expect(anyRuleReads("mix", [tauOverhangRule])).toBe(true);
  });
});
