/**
 * read-body.test.ts — what each write route takes from its request body, and what it refuses
 * (lib/fst/read-body.ts). No server: the readers are pure.
 */
import { describe, it, expect } from "vitest";
import { EDIT_READERS, isEditPath, readEditCommon, readIgnore, type EditBodyPath } from "../lib/fst/read-body.js";
import type { ResolvedProject } from "../lib/types.js";

const noProject = { compositions: [] } as unknown as ResolvedProject;
/** Read as the server does: the body went through JSON, so a NaN arrives as null. */
const read = (path: EditBodyPath, body: object) => EDIT_READERS[path](JSON.parse(JSON.stringify(body)) as Record<string, unknown>, noProject);

const ADAM = { by: "name", name: "adam" };
/** A body each route accepts, and what it asks for. */
const GOOD: Record<EditBodyPath, [body: Record<string, unknown>, request: object]> = {
  "/edit/trim": [{ comp: "c", tauId: "t", edge: "start", toSrcTime: 4 }, { kind: "edit", edit: { op: "trim", comp: "c", tauId: "t", edge: "start", toSrcTime: 4 } }],
  "/edit/cut": [{ comp: "c", s0: 0, s1: 2, refId: "r" }, { kind: "edit", edit: { op: "cut", comp: "c", refId: "r", s0: 0, s1: 2 } }],
  "/edit/merge": [{ comp: "c", headTauId: "t" }, { kind: "edit", edit: { op: "merge", comp: "c", headTauId: "t" } }],
  "/edit/remove-taus": [{ comp: "c", tauIds: ["a", "b"] }, { kind: "edit", edit: { op: "remove-taus", comp: "c", tauIds: ["a", "b"] } }],
  "/edit/absorb": [{ comp: "c", sliverTauId: "s", tauId: "t", edge: "end", toSrcTime: 0 }, { kind: "edit", edit: { op: "absorb", comp: "c", sliverTauId: "s", tauId: "t", edge: "end", toSrcTime: 0 } }],
  "/edit/space": [{ comp: "c", gap: "g", seconds: 0 }, { kind: "edit", edit: { op: "space", comp: "c", at: { gap: "g" }, seconds: 0 } }],
  "/edit/split": [{ comp: "c", tauId: "t", toSrcTime: 0, space: 0.5 }, { kind: "edit", edit: { op: "split", comp: "c", tauId: "t", toSrcTime: 0, space: 0.5 } }],
  "/edit/music": [{ comp: "c", bed: ["a", "b"], change: { do: "length", by: -2.5, edge: "end" } }, { kind: "edit", edit: { op: "music", comp: "c", bed: ["a", "b"], change: { do: "length", by: -2.5, edge: "end" } } }],
  "/edit/redact": [{ track: ADAM, s0: 1, s1: 2, clock: "seq" }, { kind: "edit", edit: { op: "redact", clock: "seq", track: ADAM, s0: 1, s1: 2 } }],
  "/edit/restore": [{ track: { by: "mediaRef", id: "m" }, s0: 1, s1: 2 }, { kind: "edit", edit: { op: "restore", track: { by: "mediaRef", id: "m" }, s0: 1, s1: 2 } }],
  "/edit/remove-pool": [{ comp: "c", pool: "auto", conf: "low" }, { kind: "remove-pool", comp: "c", pool: "auto", conf: "low" }],
  "/edit/silence-fillers": [{ comp: "c", spans: [{ track: ADAM, s0: 1, s1: 2 }] }, { kind: "silence-fillers", spans: [{ track: ADAM, s0: 1, s1: 2 }] }],
  "/edit/spread": [{ first: "a", second: "b", s0: 1, s1: 2, gap: 0.1 }, { kind: "spread", spread: { first: "a", second: "b", s0: 1, s1: 2, gap: 0.1 } }],
  "/edit/delete-range": [{ kind: "comp", comp: "c", t0: 0, t1: 3 }, { kind: "delete-range", range: { comp: "c", t0: 0, t1: 3 } }],
  "/edit/revert": [{ id: "row" }, { kind: "revert", id: "row" }],
  "/edit/comp": [{ comp: "c", edits: [{ op: "remove", clip: "aaaaaaaa" }, { op: "trim", clip: "aaaaaaaa", edge: "end", to: "0:01.50" }], byIndex: true }, { kind: "edit-comp", comp: "c", byIndex: true, specs: [{ op: "remove", clip: ["aaaaaaaa"] }, { op: "trim", clip: "aaaaaaaa", edge: "end", to: 1.5 }] }],
  "/edit/repair": [{ comp: "c" }, { kind: "repair" }],
  "/edit/resolve-slivers": [{ comp: "c" }, { kind: "resolve-slivers", comp: "c" }],
  "/edit/trim-silence": [{ comp: "c", scope: "span", s0: 1, s1: 2, raw: { adam: [1, 2], don: "x" } }, { kind: "trim-silence", comp: "c", gaps: { scope: "span", s0: 1, s1: 2, raw: { adam: [1, 2] } } }],
};

describe("reading a write's body", () => {
  it.each(Object.entries(GOOD) as [EditBodyPath, (typeof GOOD)[EditBodyPath]][])("%s", (path, [body, request]) => {
    expect(read(path, body)).toEqual(request);
  });

  it("a delete-range of a track silences that track", () => {
    expect(read("/edit/delete-range", { kind: "track", track: ADAM, s0: 1, s1: 2 })).toEqual({ kind: "silence-range", range: { track: ADAM, s0: 1, s1: 2 } });
  });

  it("an undo of several names them all; a list of silences with one that is none is refused whole", () => {
    expect(read("/edit/revert", { id: "a", with: ["b", "c"] })).toEqual({ kind: "revert", id: "a", with: ["b", "c"] });
    expect(read("/edit/revert", { run: "r" })).toEqual({ kind: "revert", run: "r" });
    for (const body of [{ run: "" }, { run: 1 }, { run: "r", id: "a" }]) expect(read("/edit/revert", body)).toMatchObject({ error: expect.stringContaining("run") as string });
    for (const spans of [[], "x", [{ track: ADAM, s0: 1, s1: 2 }, { track: ADAM, s0: 3, s1: NaN }], [{ s0: 1, s1: 2 }]]) expect(read("/edit/silence-fillers", { spans }), JSON.stringify(spans)).toEqual({ error: expect.any(String) as string });
  });

  it("a body that names nothing to edit is refused with what the route needs", () => {
    for (const path of Object.keys(GOOD) as EditBodyPath[]) {
      if (path === "/edit/repair") continue; // it is of the whole project
      expect(read(path, {}), path).toEqual({ error: expect.stringMatching(/ needs /) });
    }
  });

  // JSON has no NaN: a browser that worked out NaN for a time sends null, and Number(null) is 0
  const bad = [["null", null], ["NaN", NaN], ["missing", undefined], ["a string", "12"], ["empty", ""], ["true", true], ["a list", [3]]] as const;
  const times: [EditBodyPath, field: string, body?: Record<string, unknown>][] = [
    ["/edit/trim", "toSrcTime"],
    ["/edit/cut", "s0"], ["/edit/cut", "s1"],
    ["/edit/absorb", "toSrcTime"], ["/edit/space", "seconds"], ["/edit/split", "toSrcTime"],
    ["/edit/redact", "s0"], ["/edit/redact", "s1"],
    ["/edit/restore", "s0"], ["/edit/restore", "s1"],
    ["/edit/spread", "s0"], ["/edit/spread", "s1"],
    ["/edit/delete-range", "t0"], ["/edit/delete-range", "t1"],
    ["/edit/delete-range", "s0", { kind: "track", track: ADAM, s0: 1, s1: 2 }], ["/edit/delete-range", "s1", { kind: "track", track: ADAM, s0: 1, s1: 2 }],
    ["/edit/trim-silence", "s0"], ["/edit/trim-silence", "s1"],
  ];
  it.each(times)("%s refuses a %s that is not a number, never reads it as 0", (path, field, body = GOOD[path][0]) => {
    for (const [what, v] of bad) expect(read(path, { ...body, [field]: v }), what).toEqual({ error: expect.stringMatching(/ needs /) });
  });

  // a field whose absence once meant an edit: to the clip's end, to every band, on the track's clock, to the open composition
  const chosen: [EditBodyPath, field: string][] = [
    ["/edit/trim", "edge"], ["/edit/absorb", "edge"], ["/edit/remove-pool", "conf"], ["/edit/redact", "clock"],
    ["/edit/delete-range", "kind"], ["/edit/trim-silence", "scope"],
    ...(["trim", "cut", "merge", "remove-taus", "absorb", "space", "split", "remove-pool", "delete-range", "resolve-slivers", "trim-silence"] as const).map((n): [EditBodyPath, string] => [`/edit/${n}`, "comp"]),
  ];
  it.each(chosen)("%s refuses a %s that is not one, never picks one", (path, field) => {
    for (const v of ["", 5, null, ["start"], undefined])
      expect(read(path, { ...GOOD[path][0], [field]: v }), String(v)).toEqual({ error: expect.stringMatching(new RegExp(` needs .*${field}`)) });
  });

  it("an edge, band or clock there is none of is refused", () => {
    expect(read("/edit/trim", { ...GOOD["/edit/trim"][0], edge: "strat" })).toEqual({ error: expect.stringMatching(/ needs .*edge/) });
    expect(read("/edit/remove-pool", { ...GOOD["/edit/remove-pool"][0], conf: "odd" })).toEqual({ error: expect.stringMatching(/ needs .*conf/) });
    expect(read("/edit/redact", { ...GOOD["/edit/redact"][0], clock: "sequence" })).toEqual({ error: expect.stringMatching(/ needs .*clock/) });
  });

  it("a silence row with no times at all is refused, not read as every gap in the composition", () => {
    expect(read("/edit/trim-silence", { comp: "c", scope: "span", s0: NaN, s1: NaN })).toHaveProperty("error");
    expect(read("/edit/trim-silence", { comp: "c", scope: "span", raw: { adam: [1, 2] } })).toHaveProperty("error");
    expect(read("/edit/trim-silence", { comp: "c", scope: "list", gaps: [{ s0: 1, s1: 2 }] })).toEqual({ kind: "trim-silence", comp: "c", gaps: { scope: "list", gaps: [{ s0: 1, s1: 2 }] } });
    for (const gaps of [undefined, [], [{ s0: 1, s1: 2 }, { s0: 1 }], [null]]) expect(read("/edit/trim-silence", { comp: "c", scope: "list", gaps }), "one left out would be told as done").toHaveProperty("error");
    expect(read("/edit/trim-silence", { comp: "c", scope: "all" })).toEqual({ kind: "trim-silence", comp: "c", gaps: { scope: "all" } });
  });

  it("a track is named by its id or its name, in any case; anything else is refused, not read as the other", () => {
    const body = { ...GOOD["/edit/redact"][0], track: undefined };
    expect(read("/edit/redact", { ...body, track: { by: "name", name: "Adam" } })).toMatchObject({ edit: { track: ADAM } });
    for (const track of [undefined, "adam", {}, { name: "adam" }, { by: "mediaRef", name: "adam" }, { by: "name", id: "m" }, { by: "name", name: "" }, { by: "speaker", name: "adam" }])
      expect(read("/edit/redact", { ...body, track }), JSON.stringify(track)).toEqual({ error: expect.stringMatching(/ needs .*track/) });
  });

  it("a list with something in it that is no id is refused: the rest alone would be told as all of it", () => {
    for (const tauIds of [["a", 5], ["a", ""], [null], []]) expect(read("/edit/remove-taus", { comp: "c", tauIds }), JSON.stringify(tauIds)).toEqual({ error: expect.stringMatching(/ needs .*tauIds/) });
  });

  it("a space is at one join: the space there or the clip after it, not both and not neither", () => {
    expect(read("/edit/space", { comp: "c", before: "t", seconds: 1 })).toMatchObject({ edit: { at: { before: "t" }, seconds: 1 } });
    for (const at of [{}, { gap: "g", before: "t" }, { gap: 5 }]) expect(read("/edit/space", { comp: "c", seconds: 1, ...at }), JSON.stringify(at)).toHaveProperty("error");
    expect(read("/edit/space", { comp: "c", gap: "g", seconds: -1 })).toHaveProperty("error");
    expect(read("/edit/split", { ...GOOD["/edit/split"][0], space: "long" })).toHaveProperty("error");
  });

  it("a trim to two places at once is refused", () => {
    expect(read("/edit/trim", { ...GOOD["/edit/trim"][0], toCompTime: 9 })).toHaveProperty("error");
  });

  it("a spread's overlap and gap may be left out, but not be something else", () => {
    const body = GOOD["/edit/spread"][0];
    expect(read("/edit/spread", { ...body, gap: null })).toEqual({ kind: "spread", spread: { first: "a", second: "b", s0: 1, s1: 2 } });
    expect(read("/edit/spread", { ...body, overlap: "0.3" })).toHaveProperty("error");
  });

  it("the fields every write may carry", () => {
    expect(readEditCommon({ comp: "c", baseSeq: 3, defer: true })).toEqual({ comp: "c", baseSeq: 3, defer: true });
    expect(readEditCommon({ defer: "yes" })).toEqual({ defer: false });
    for (const maker of ["editor", { command: "mute" }, { command: "mute", run: "r" }] as const) expect(readEditCommon({ maker })).toMatchObject({ maker });
    // read as left out, the write would be made without the check it asks for
    for (const [field, v] of [["baseSeq", null], ["baseSeq", "3"], ["comp", 4], ["comp", ""], ["projectId", null], ["maker", "me"], ["maker", { command: "" }], ["maker", { command: "mute", run: 1 }]] as const)
      expect(readEditCommon({ [field]: v }), field).toEqual({ error: expect.stringContaining(field) });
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
    expect(readIgnore({ rule: "tau-filler", s0: null, s1: 2 }), "a span with no start").toEqual({ error: "ignore needs {rule, s0, s1}" });
  });
});
