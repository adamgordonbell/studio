/**
 * write-request.test.ts — the op name each write goes by (lib/fst/write-request.ts).
 *
 * The client and the History view compare these strings, so each is spelled out here.
 */
import { describe, it, expect } from "vitest";
import { isWriteOf, opLabel, reversalOf, type WriteName, type WriteRequest } from "../lib/fst/write-request";
import { asComp, asRef, asSeq, asTrack } from "../lib/clock-types";
import { asTrackRefId, asTrackName, trackById, trackByName } from "../lib/id-types";

const comp = "draft1";
const s0 = asSeq(1);
const s1 = asSeq(2);

const LABELS: [string, WriteRequest][] = [
  ["undo", { kind: "undo" }],
  ["redo", { kind: "redo" }],
  ["trim", { kind: "edit", edit: { op: "trim", comp, tauId: "t", edge: "end", toSrcTime: asRef(1) } }],
  ["cut", { kind: "edit", edit: { op: "cut", comp, s0: asRef(1), s1: asRef(2) } }],
  ["merge", { kind: "edit", edit: { op: "merge", comp, headTauId: "t" } }],
  ["remove-taus", { kind: "edit", edit: { op: "remove-taus", comp, tauIds: ["t"] } }],
  ["absorb", { kind: "edit", edit: { op: "absorb", comp, sliverTauId: "s", tauId: "t", edge: "start", toSrcTime: asRef(1) } }],
  ["space:0.50 s put in", { kind: "edit", edit: { op: "space", comp, at: { before: "t" }, seconds: 0.5 } }],
  ["space:made 0.75 s", { kind: "edit", edit: { op: "space", comp, at: { gap: "g" }, seconds: 0.75 } }],
  ["space:taken out", { kind: "edit", edit: { op: "space", comp, at: { gap: "g" }, seconds: 0 } }],
  ["split", { kind: "edit", edit: { op: "split", comp, tauId: "t", toSrcTime: asRef(1) } }],
  ["split:0.50 s of space put in", { kind: "edit", edit: { op: "split", comp, tauId: "t", toSrcTime: asRef(1), space: 0.5 } }],
  ["redact", { kind: "edit", edit: { op: "redact", clock: "track", track: trackByName(asTrackName("don")), s0: asTrack(1), s1: asTrack(2) } }],
  ["redact", { kind: "edit", edit: { op: "redact", clock: "seq", track: trackByName(asTrackName("don")), s0, s1 } }],
  ["restore", { kind: "edit", edit: { op: "restore", track: trackByName(asTrackName("don")), s0, s1 } }],
  ["remove-pool:default", { kind: "remove-pool", comp, pool: "default", conf: "pool" }],
  ["remove-pool:auto", { kind: "remove-pool", comp, pool: "auto", conf: "pool" }],
  ["remove-pool:near-word:high", { kind: "remove-pool", comp, pool: "near-word", conf: "high" }],
  ["remove-pool:seam-safe:rescued", { kind: "remove-pool", comp, pool: "seam-safe", conf: "rescued" }],
  ["remove-pool:word-safe:low", { kind: "remove-pool", comp, pool: "word-safe", conf: "low" }],
  ["spread:adam→don", { kind: "spread", spread: { first: "adam", second: "don", s0, s1 } }],
  ["spread:adam→don", { kind: "spread", spread: { first: "adam", second: "don", s0, s1, overlap: 0.05, gap: 0.1 } }],
  ["delete-range", { kind: "delete-range", range: { comp, t0: asComp(1), t1: asComp(2) } }],
  ["silence-range", { kind: "silence-range", range: { track: trackByName(asTrackName("don")), s0, s1 } }],
  ["silence-range", { kind: "silence-range", range: { track: trackById(asTrackRefId("R")), s0, s1 } }],
  ["revert", { kind: "revert", id: "e1" }],
  ["edit-comp", { kind: "edit-comp", comp, specs: [{ op: "remove", clip: ["aaaaaaaa"] }] }],
  ["repair", { kind: "repair" }],
  ["resolve-slivers", { kind: "resolve-slivers", comp }],
  ["trim-silence", { kind: "trim-silence", comp, gaps: { scope: "all" } }],
  ["trim-silence", { kind: "trim-silence", comp, gaps: { scope: "span", s0: 1, s1: 2, run: [3, 4] } }],
];

describe("opLabel", () => {
  it.each(LABELS)("%s", (label, request) => {
    expect(opLabel(request)).toBe(label);
  });
});

describe("reversalOf", () => {
  it("names undo, redo and revert, and nothing else", () => {
    expect(LABELS.map(([, r]) => reversalOf(r)).filter(Boolean)).toEqual(["undo", "redo", "revert"]);
  });
});

describe("isWriteOf", () => {
  // every name a write can go by; a new kind missing here is a compile error
  const NAMES = Object.keys({
    undo: 1, redo: 1, revert: 1, trim: 1, cut: 1, merge: 1, "remove-taus": 1, absorb: 1, space: 1, split: 1, music: 1, redact: 1, restore: 1,
    "remove-pool": 1, spread: 1, "delete-range": 1, "silence-range": 1, "silence-fillers": 1, "resolve-slivers": 1, repair: 1, "trim-silence": 1, "edit-comp": 1,
  } satisfies Record<WriteName, 1>) as WriteName[];

  it.each(LABELS)("%s is its own write and no other", (_, request) => {
    const own: WriteName = request.kind === "edit" ? request.edit.op : request.kind;
    expect(NAMES.filter((n) => isWriteOf(opLabel(request), n))).toEqual([own]);
  });

  it("a reversal renamed after the row it reverses is still an undo, a redo or a revert, not that row's op", () => {
    for (const label of ["revert:cut", "revert:spread:adam→don", "revert:revert:cut"] as const)
      expect(NAMES.filter((n) => isWriteOf(label, n))).toEqual(["undo", "redo", "revert"]);
  });

  // client/main.ts `applied`: the poke for the tab's own pending write is skipped, any other refreshes
  it("the poke for a pending undo is its own write; an undo's poke is not a pending cut's", () => {
    expect(isWriteOf("revert:cut", "undo")).toBe(true);
    expect(isWriteOf("revert:spread:adam→don", "redo")).toBe(true);
    expect(isWriteOf("revert:cut", "cut")).toBe(false);
    expect(isWriteOf("cut", "undo")).toBe(false);
  });
});
