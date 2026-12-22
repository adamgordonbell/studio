/**
 * lint-inputs — what a rule is given (lib/lint/inputs.ts), and what the runner does when a
 * rule's needs cannot be met.
 */
import { describe, it, expect } from "vitest";
import { allRules, runLint, runRule, isDocOnly, anyRuleReads } from "../lib/lint/index.js";
import { compositionView, lintInputs, missingLayers } from "../lib/lint/inputs.js";
import { tauCutSoundRule } from "../lib/lint/rules/tau-cut-sound.js";
import { tauOverhangRule } from "../lib/lint/rules/tau-overhang.js";
import { resolveProject } from "../lib/doc-helpers.js";
import type { DescriptDocument } from "../lib/types.js";

const EMPTY = { compositions: [], mediaLibrary: { mediaRefs: [] } } as unknown as DescriptDocument;

describe("lint inputs", () => {
  it("builds each derived layer once and shares it", () => {
    const inp = lintInputs({ doc: EMPTY });
    expect(inp.project).toBe(inp.project);
    expect(inp.clocks).toBe(inp.clocks);
    expect(inp.project.doc).toBe(EMPTY);
  });

  it("a project the caller has already resolved is used only for its own document and scope", () => {
    const project = resolveProject(EMPTY);
    expect(lintInputs({ doc: EMPTY, project }).project).toBe(project);
    expect(lintInputs({ doc: { ...EMPTY }, project }).project).not.toBe(project);
    expect(lintInputs({ doc: EMPTY, project, scope: { sequenceRefIds: [] } }).project).not.toBe(project);
  });

  it("one composition's inputs read the compositions and media refs already worked out for the whole document", () => {
    const comps = ["a", "b"].map((name) => ({ id: name, name }));
    const doc = { ...EMPTY, compositions: comps, mediaLibrary: { mediaRefs: [{ id: "r" }] } } as unknown as DescriptDocument;
    const inp = lintInputs({ doc });
    const one = compositionView(inp, doc.compositions[1]);
    expect(one.comps.map((c) => c.name)).toEqual(["b"]);
    expect(one.comps[0]).toBe(inp.comps[1]);
    expect(one.refById).toBe(inp.refById);
  });

  it("a source layer is missing when not supplied or empty; derived layers never are", () => {
    expect(missingLayers({ doc: EMPTY }, ["tracks", "mix", "project", "clocks", "labels"])).toEqual(["tracks", "mix"]);
    expect(missingLayers({ doc: EMPTY, tracks: [], mix: new Map() }, ["tracks", "mix"])).toEqual(["tracks", "mix"]);
  });

  it("the runner reports a rule it could not run, instead of an unexplained empty result", () => {
    const res = runLint(EMPTY, [tauCutSoundRule, tauOverhangRule]);
    expect(res.skipped.get("tau-cut-sound")).toEqual(["tracks"]);
    expect(res.issuesByRule.get("tau-cut-sound")).toEqual([]);
    // tau-overhang only WANTS audio: it runs without it
    expect(res.skipped.has("tau-overhang")).toBe(false);
    expect(runRule(tauCutSoundRule, EMPTY)).toEqual([]);
  });

  it("every rule that needs a source layer is not doc-only, and the audio lookups agree", () => {
    for (const r of allRules) {
      const src = (r.needs ?? []).some((l) => l === "tracks" || l === "mix");
      if (src) expect(isDocOnly(r), r.name).toBe(false);
    }
    expect(anyRuleReads("tracks")).toBe(true);
    expect(anyRuleReads("mix", [tauCutSoundRule])).toBe(false);
    expect(anyRuleReads("mix", [tauOverhangRule])).toBe(true);
  });
});
