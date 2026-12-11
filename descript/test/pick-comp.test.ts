/**
 * pick-comp.test.ts — the composition-by-name matcher shared by fst-serve and the FST client
 * (lib/pick-comp.ts). Pins the matching semantics both callers depend on: exact match beats
 * substring, matching is case-insensitive, no match resolves to null, and the no-name path
 * takes the default-composition pick (first draft2*, else first).
 */

import { describe, it, expect } from "vitest";
import { pickCompByName, cname, soleComposition } from "../lib/pick-comp.js";
import type { ResolvedComposition } from "../lib/types.js";

const comp = (name: string | undefined): ResolvedComposition =>
  ({ composition: { name }, taus: [] }) as unknown as ResolvedComposition;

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
    expect(() => soleComposition(two, "Demo")).toThrow(/--comp is required — "Demo" has 2 compositions:[\s\S]*draft2[\s\S]*raw/);
  });

  it("names the project when it has no compositions at all", () => {
    expect(() => soleComposition([], "Empty")).toThrow(/"Empty" has no compositions/);
  });
});
