/**
 * composition-names.test.ts — every place that takes a composition's name goes by the one rule
 * (lib/pick-comp.ts, whose table is test/pick-comp.test.ts). One row per place: a name in the
 * wrong case or cut short finds the composition, one that means several or none is refused.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findComposition } from "../lib/audio/audio-energy.js";
import { buildStrikeMarkdown } from "../lib/apply-strikes-edits.js";
import { findComp } from "../lib/comp-edits.js";
import { computeCopyCompositionEdits } from "../lib/copy-composition-edits.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { scopeEdits } from "../lib/edit-scope.js";
import { buildRemoveTausEdits } from "../lib/fst/edits.js";
import { computeSetMarkersEdits, listMarkers, setMarkerTextEdits } from "../lib/markers.js";
import { computeMergeContiguousEdits } from "../lib/merge-contiguous-edits.js";
import { computeResolveSliverEdits } from "../lib/resolve-slivers-edits.js";
import { resolveSequenceScope } from "../lib/sequence-scope.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { EpisodePointers } from "../lib/episode/pointers.js";
import type { ResolvedProject } from "../lib/types.js";
import { dumpComposition } from "../lib/dump.js";
import { episodeComposition } from "../cli/open-episode.js";
import { compositionOrExit } from "../cli/shared.js";
import { COMP } from "./fst-commit-fuzz-util.js";
import { tierDoc } from "./ui-edit-slice.js";

/** The fixture's composition twice, as "Draft6 long" and "Draft7 long". */
function project(): ResolvedProject {
  const doc = tierDoc();
  const one = doc.compositions.find((c) => c.name === COMP)!;
  one.name = "Draft6 long";
  doc.compositions = [one];
  return applyEdits(resolveProject(doc), [{ type: "copyComposition", sourceCompositionName: "Draft6 long", newName: "Draft7 long" }]);
}

const p = project();
const second = p.compositions[1];
const firstTau = second.taus[0].id;
const scope = { name: "x", resolved: "x", refIds: new Set<string>() };

const PLACES: [string, (name: string) => unknown][] = [
  ["the silence and filler passes", (n) => findComposition(p.compositions, n)],
  ["--only", (n) => scopeEdits(p, n, [{ type: "replaceTau", tauId: firstTau, newTaus: [] }], scope)],
  ["listing markers", (n) => listMarkers(p, n)],
  ["relabelling markers", (n) => setMarkerTextEdits(p, n, [])],
  ["merge-contiguous", (n) => computeMergeContiguousEdits(p, { compositionName: n })],
  ["resolve-slivers", (n) => computeResolveSliverEdits(p, { compositionName: n, tiles: {} })],
  ["the clip edits", (n) => findComp(p, n)],
  ["the edit engine", (n) => buildRemoveTausEdits(p, { op: "remove-taus", comp: n, tauIds: [firstTau] })],
  ["dump --strikes", (n) => buildStrikeMarkdown(p, { compositionName: n })],
  ["planning a copy", (n) => computeCopyCompositionEdits(p, n)],
  ["making a copy", (n) => applyEdits(p, [{ type: "copyComposition", sourceCompositionName: n }])],
  ["choosing the sequence", (n) => resolveSequenceScope(p, { composition: n })],
  ["dump", (n) => dumpComposition(structuredClone(p.doc), n)],
];

describe.each(PLACES)("%s", (_, take) => {
  it("finds it by its name in another case, or by a part only it has", () => {
    expect(() => take("draft7 LONG")).not.toThrow();
    expect(() => take("draft7")).not.toThrow();
  });
  it("refuses a part of two names, and a name nothing has", () => {
    expect(() => take("long")).toThrow(/"long" is ambiguous: 2 match:\n {2}Draft6 long\n {2}Draft7 long/);
    expect(() => take("nope")).toThrow(/"nope" not found\. Compositions:\n {2}Draft6 long\n {2}Draft7 long/);
  });
});

it("replacing the marker set refuses a name nothing has", () => {
  expect(() => computeSetMarkersEdits(p, "nope", "")).toThrow(/"nope" not found/);
});

it("it is the one meant that is found", () => {
  expect(findComp(p, "draft7")).toBe(second);
  expect(computeCopyCompositionEdits(p, "draft7").stats).toMatchObject({ sourceComposition: "Draft7 long", newComposition: "Draft7 long (copy)" });
});

describe("a command", () => {
  let printed: string[];
  beforeEach(() => {
    printed = [];
    vi.spyOn(console, "error").mockImplementation((...a) => void printed.push(a.join(" ")));
    vi.spyOn(process, "exit").mockImplementation((code) => { throw new Error(`exit ${code}`); });
  });
  afterEach(() => vi.restoreAllMocks());

  it("prints a miss and exits 2", () => {
    expect(compositionOrExit(p.compositions, "draft7")).toBe(second);
    expect(() => compositionOrExit(p.compositions, "nope")).toThrow("exit 2");
    expect(printed).toEqual([expect.stringMatching(/"nope" not found[\s\S]*Draft6 long/)]);
  });

  it("pull / apply: the episode's composition by the same rule, else its only one", () => {
    const pair = (name: string) => ({ name, draft: `/${name}.md`, transcript: "/t.md" });
    const ptr = (...names: string[]) => ({ dataToml: "/e/data.toml", compositions: names.map(pair) }) as unknown as EpisodePointers;
    expect(episodeComposition(ptr("Draft6", "Draft7"), "draft7").name).toBe("Draft7");
    expect(episodeComposition(ptr("Draft6"), undefined).name).toBe("Draft6");
    for (const [names, wanted] of [[["Draft6", "Draft7"], "draft"], [["Draft6"], "nope"], [["Draft6", "Draft7"], undefined], [[], undefined]] as const) {
      expect(() => episodeComposition(ptr(...names), wanted)).toThrow("exit 2");
    }
    expect(printed[2]).toBe("/e/data.toml names 2 compositions (Draft6, Draft7): pass --composition <name>");
  });
});
