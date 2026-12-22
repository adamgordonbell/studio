/**
 * read-body.test.ts — what each write route takes from its request body, and what it refuses
 * (lib/fst/read-body.ts). No server: the readers are pure.
 */
import { describe, it, expect } from "vitest";
import { EDIT_READERS, isEditPath, readEditCommon, readIgnore, type EditBodyPath } from "../lib/fst/read-body.js";
import type { ResolvedProject } from "../lib/types.js";

const noProject = { compositions: [] } as unknown as ResolvedProject;
/** Read as the server does: the body went through JSON, so a NaN arrives as null. */
const read = (path: EditBodyPath, body: object) => EDIT_READERS[path](JSON.parse(JSON.stringify(body)) as Record<string, unknown>, "open", noProject);

/** A body each route accepts, and what it asks for. */
const GOOD: Record<EditBodyPath, [body: Record<string, unknown>, request: object]> = {
  "/edit/trim": [{ tauId: "t", edge: "start", toSrcTime: 4 }, { kind: "edit", edit: { op: "trim", comp: "open", tauId: "t", edge: "start", toSrcTime: 4 } }],
  "/edit/cut": [{ comp: "c", s0: 0, s1: 2, refId: "r" }, { kind: "edit", edit: { op: "cut", comp: "c", refId: "r", s0: 0, s1: 2 } }],
  "/edit/merge": [{ headTauId: "t" }, { kind: "edit", edit: { op: "merge", comp: "open", headTauId: "t" } }],
  "/edit/remove-taus": [{ tauIds: ["a", "", 3, "b"] }, { kind: "edit", edit: { op: "remove-taus", comp: "open", tauIds: ["a", "b"] } }],
  "/edit/absorb": [{ sliverTauId: "s", tauId: "t", edge: "end", toSrcTime: 0 }, { kind: "edit", edit: { op: "absorb", comp: "open", sliverTauId: "s", tauId: "t", edge: "end", toSrcTime: 0 } }],
  "/edit/redact": [{ speaker: "adam", s0: 1, s1: 2, coord: "sequence" }, { kind: "edit", edit: { op: "redact", speaker: "adam", s0: 1, s1: 2, seqCoord: true } }],
  "/edit/restore": [{ trackMediaRefId: "m", s0: 1, s1: 2 }, { kind: "edit", edit: { op: "restore", trackMediaRefId: "m", s0: 1, s1: 2 } }],
  "/edit/remove-pool": [{ pool: "auto", conf: "odd" }, { kind: "remove-pool", comp: "open", pool: "auto" }],
  "/edit/spread": [{ first: "a", second: "b", s0: 1, s1: 2, gap: 0.1 }, { kind: "spread", spread: { first: "a", second: "b", s0: 1, s1: 2, gap: 0.1 } }],
  "/edit/delete-range": [{ t0: 0, t1: 3 }, { kind: "delete-range", range: { comp: "open", t0: 0, t1: 3 } }],
  "/edit/revert": [{ id: "row" }, { kind: "revert", id: "row" }],
  "/edit/resolve-slivers": [{}, { kind: "resolve-slivers", comp: "open" }],
  "/edit/trim-silence": [{ s0: 1, s1: 2, raw: { adam: [1, 2], don: "x" } }, { kind: "trim-silence", comp: "open", s0: 1, s1: 2, raw: { adam: [1, 2] } }],
};

describe("reading a write's body", () => {
  it.each(Object.entries(GOOD) as [EditBodyPath, (typeof GOOD)[EditBodyPath]][])("%s", (path, [body, request]) => {
    expect(read(path, body)).toEqual(request);
  });

  it("a delete-range that names a track silences that track", () => {
    expect(read("/edit/delete-range", { speaker: "adam", s0: 1, s1: 2 })).toEqual({ kind: "silence-range", range: { speaker: "adam", s0: 1, s1: 2 } });
  });

  it("a body that names nothing to edit is refused with what the route needs", () => {
    for (const path of Object.keys(GOOD) as EditBodyPath[]) {
      if (path === "/edit/resolve-slivers" || path === "/edit/trim-silence") continue; // the whole comp
      expect(read(path, {}), path).toEqual({ error: expect.stringMatching(/ needs /) });
    }
  });

  it("the fields every write may carry", () => {
    expect(readEditCommon({ comp: "c", baseSeq: 3, defer: true })).toEqual({ comp: "c", baseSeq: 3, defer: true });
    expect(readEditCommon({ comp: 4, baseSeq: "3", defer: "yes" })).toEqual({ defer: false });
  });

  it("knows its own routes", () => {
    expect(["/undo", "/redo", "/edit/cut"].every(isEditPath)).toBe(true);
    expect(["/edit/nothing", "/lint", "toString"].some(isEditPath)).toBe(false);
  });
});

describe("reading an ignore", () => {
  it("takes a lint finding; a review mark is refused", () => {
    expect(readIgnore({ rule: "tau-filler", s0: 1, s1: 2, run: [1, 2] })).toEqual({ rule: "tau-filler", s0: 1, s1: 2, run: [1, 2] });
    expect(readIgnore({ rule: "mark-x", s0: 1, s1: 2 })).toEqual({ error: "ignore needs {rule, s0, s1}" });
  });
});
