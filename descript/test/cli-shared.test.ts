/**
 * cli-shared.test.ts — the short-selector matcher behind `resolveProjectId` (cli/shared.ts).
 *
 * Every command takes `<project>`; a full id/URL still parses directly, and anything else of
 * MIN_SELECTOR_LEN+ chars is matched against the project list: a unique id prefix wins, then
 * an exact name, then a unique case-insensitive name substring. Ambiguity is reported, never
 * guessed — the wrong project is a live edit on someone else's work.
 */

import { describe, it, expect } from "vitest";
import { matchProjectSelector, MIN_SELECTOR_LEN, projectAndComposition } from "../cli/shared.js";
import type { ProjectInfo } from "../lib/types.js";

const p = (id: string, name: string): ProjectInfo => ({ id, name });

const launch = p("c0ffee01-0000-4171-b38f-58eec92acb7d", "Launch walk-and-talk");
const pocket = p("5eed5eed-c2f4-4c12-9e3b-eb378c17c927", "Pocket guide 01");
const pocketClone = p("5eed5eed-ffff-4c12-9e3b-eb378c17c927", "Pocket guide 01 (clone)");
const ep = p("e9150122-0000-4c12-9e3b-eb378c17c927", "CoRecursive 122");
const projects = [launch, pocket, pocketClone, ep];

describe("matchProjectSelector", () => {
  it("a unique id prefix resolves (case-insensitive)", () => {
    expect(matchProjectSelector(projects, "c0ffee").match).toBe(launch);
    expect(matchProjectSelector(projects, "E9150122").match).toBe(ep);
  });

  it("a shared id prefix is ambiguous and lists exactly the prefix candidates", () => {
    const r = matchProjectSelector(projects, "5eed5eed");
    expect(r.match).toBeUndefined();
    expect(r.candidates).toEqual([pocket, pocketClone]);
  });

  it("an exact name beats the substring pass even when the name is a prefix of another", () => {
    expect(matchProjectSelector(projects, "pocket guide 01").match).toBe(pocket);
  });

  it("a unique name fragment resolves, case-insensitively", () => {
    expect(matchProjectSelector(projects, "LAUNCH").match).toBe(launch);
    expect(matchProjectSelector(projects, "corecursive").match).toBe(ep);
  });

  it("an ambiguous name fragment returns every candidate and no match", () => {
    const r = matchProjectSelector(projects, "pocket");
    expect(r.match).toBeUndefined();
    expect(r.candidates).toEqual([pocket, pocketClone]);
  });

  it("nothing matching → no match, empty candidates", () => {
    expect(matchProjectSelector(projects, "zzzzzz")).toEqual({ match: undefined, candidates: [] });
  });

  it("id prefix wins over a name that happens to contain the same text", () => {
    const odd = p("deadbeef-0000-4c12-9e3b-eb378c17c927", "project c0ffee notes");
    expect(matchProjectSelector([...projects, odd], "c0ffee").match).toBe(launch);
  });

  it("an id prefix that is another project's whole name is ambiguous", () => {
    const dated = p("deadbeef-0000-4c12-9e3b-eb378c17c927", "C0FFEE");
    expect(matchProjectSelector([...projects, dated], "c0ffee")).toEqual({ match: undefined, candidates: [launch, dated] });
  });

  it("the minimum selector length is 6", () => {
    expect(MIN_SELECTOR_LEN).toBe(6);
  });
});

it("of two arguments the first is the project, whatever it is written as", () => {
  expect(projectAndComposition(["Launch walk-and-talk", "draft1"])).toEqual({ projectInput: "Launch walk-and-talk", compositionName: "draft1" });
  expect(projectAndComposition(["draft1"])).toEqual({ projectInput: null, compositionName: "draft1" });
});
