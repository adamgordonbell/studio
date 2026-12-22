/**
 * pick-comp.test.ts — the composition-by-name matcher shared by fst-serve and the FST client
 * and every command (lib/pick-comp.ts). Pins the one rule (exact, else ignoring case, else the only
 * one containing it), what a miss says, and the editor's pick when no name is given.
 */

import { describe, it, expect } from "vitest";
import { pickCompByName, requireCompByName, cname, soleComposition, selectComposition, requireComposition, CompositionNameError } from "../lib/pick-comp.js";
import type { ResolvedComposition } from "../lib/types.js";

const comp = (name: string | undefined): ResolvedComposition =>
  ({ composition: { name }, taus: [] }) as unknown as ResolvedComposition;

describe("selectComposition", () => {
  it.each<[string, string[], string, string | string[] | null]>([
    ["the exact name", ["Draft7", "draft7"], "draft7", "draft7"],
    ["the exact name over names containing it", ["full3 alt", "full3"], "full3", "full3"],
    ["the name ignoring case", ["Draft7", "Draft70"], "draft7", "Draft7"],
    ["the only name containing it", ["Draft7", "Interview notes"], "INTERVIEW", "Interview notes"],
    ["several with exactly this name", ["cut", "cut", "CUT"], "cut", ["cut", "cut"]],
    ["several ignoring case", ["Cut", "CUT", "cut 2"], "cut", ["Cut", "CUT"]],
    ["several containing it", ["draft1", "Draft2", "raw"], "draft", ["draft1", "Draft2"]],
    ["nothing", ["draft1"], "draft9", null],
    ["an empty name", ["draft1"], "", null],
    ["no compositions", [], "draft1", null],
  ])("%s", (_, names, typed, want) => {
    const m = selectComposition(names.map(comp), typed);
    if (typeof want === "string") expect(m).toMatchObject({ status: "found", comp: { composition: { name: want } } });
    else if (want) expect(m).toEqual({ status: "ambiguous", candidates: want, names });
    else expect(m).toEqual({ status: "none", names });
  });

  it("takes raw compositions too", () => {
    expect(selectComposition([{ name: "Draft7" }], "draft7")).toEqual({ status: "found", comp: { name: "Draft7" } });
  });

  it("requireComposition: a miss lists the names, an ambiguous one its candidates as well", () => {
    const comps = ["draft1", "Draft2", "raw"].map(comp);
    expect(() => requireComposition(comps, "nope")).toThrow(CompositionNameError);
    expect(() => requireComposition(comps, "nope")).toThrow(/^composition "nope" not found\. Compositions:\n  draft1\n  Draft2\n  raw$/);
    expect(() => requireComposition(comps, "draft")).toThrow(/^composition "draft" is ambiguous: 2 match:\n  draft1\n  Draft2\nCompositions:\n  draft1\n  Draft2\n  raw$/);
  });
});

describe("pickCompByName", () => {
  const draft1 = comp("Draft1");
  const draft2 = comp("Draft2 final");
  const notes = comp("Interview notes");
  const comps = [draft1, draft2, notes];

  it("prefers an exact name match over a substring match", () => {
    const exact = comp("Draft");
    // "Draft" is an exact hit AND a substring of "Draft1"/"Draft2 final" — exact must win.
    expect(pickCompByName([draft1, exact, draft2], "Draft")).toBe(exact);
  });

  it("falls back to a case-insensitive substring match", () => {
    expect(pickCompByName(comps, "interview")).toBe(notes);
    expect(pickCompByName(comps, "FINAL")).toBe(draft2);
  });

  it("returns null when nothing matches", () => {
    expect(pickCompByName(comps, "nonexistent")).toBeNull();
  });

  it("returns null when several contain the name: never the first of them", () => {
    expect(pickCompByName(comps, "draft")).toBeNull();
  });

  it("two compositions with exactly this name: the first, so the editor can still open one", () => {
    const twin = comp("Draft1");
    expect(pickCompByName([draft1, twin], "Draft1")).toBe(draft1);
  });

  it("returns null for an empty project", () => {
    expect(pickCompByName([], "anything")).toBeNull();
    expect(pickCompByName([], undefined)).toBeNull();
  });

  it("with no name, picks the first draft2* comp, else the first comp", () => {
    expect(pickCompByName(comps, undefined)).toBe(draft2);
    expect(pickCompByName([draft1, notes], undefined)).toBe(draft1); // no draft2 → first
  });

  it("cname yields '?' for an unnamed composition", () => {
    expect(cname(comp(undefined))).toBe("?");
    expect(pickCompByName([comp(undefined)], "?")).not.toBeNull(); // matchable via the fallback name
  });
});

describe("soleComposition", () => {
  const only = comp("draft2");

  it("returns the only composition without a name", () => {
    expect(soleComposition([only], "Demo")).toBe(only);
  });

  it("refuses to guess among several — lists them so the caller names one", () => {
    const two = [{ ...comp("draft2"), taus: [] }, { ...comp("raw"), taus: [1, 2] }] as unknown as ResolvedComposition[];
    expect(() => soleComposition(two, "Demo")).toThrow(/--comp is required: "Demo" has 2 compositions:[\s\S]*draft2[\s\S]*raw/);
  });

  it("names the project when it has no compositions at all", () => {
    expect(() => soleComposition([], "Empty")).toThrow(/"Empty" has no compositions/);
  });
});

describe("requireCompByName", () => {
  const comps = ["draft1", "Draft2", "raw", "raw"].map(comp);
  it("is the editor's pick, but a miss or a name that means several is an error with the names", () => {
    expect(requireCompByName(comps, "DRAFT1")).toBe(comps[0]);
    expect(requireCompByName(comps, "raw"), "several with exactly this name: the first").toBe(comps[2]);
    expect(() => requireCompByName(comps, "draft7")).toThrow(/"draft7" not found\. Compositions:\n {2}draft1/);
    expect(() => requireCompByName(comps, "draft"), "never the first that contains it").toThrow(/ambiguous: 2 match/);
  });
});
