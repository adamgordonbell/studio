/**
 * finding-id.test.ts — durable lint-finding identity (lib/fst/finding-id.ts).
 *
 * The scenario under test is the real failure: ignores/resolves keyed on a
 * sequence-clock span (tau-crosstalk) broke whenever a spread inserted time
 * upstream — every downstream span shifted by +d and stopped matching. The raw
 * track clock doesn't shift, so identities mapped onto it survive the edit.
 */

import { asSeq, asRef } from "../lib/clock-types";
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { trackSlots, type TrackSeg } from "../lib/coordinate-clock.js";
import { rawSpansOf, sameFinding, MATCH_EPS, type FindingId } from "../lib/fst/finding-id.js";
import { addIgnore, isIgnored, readIgnores } from "../lib/fst/ignores.js";
import { addResolved, readResolved } from "../lib/fst/resolved.js";
import type { TrackTau } from "../lib/types.js";
import { asTrackName, type TrackName } from "../lib/id-types";

const audio = (offset: number, duration: number, gain?: number): TrackTau =>
  ({
    id: `t${offset}`,
    audioSegment: { mediaRefId: "ref1", offset, duration, ...(gain != null ? { gain } : {}) },
    text: { string: "" },
  }) as unknown as TrackTau;
const spacer = (duration: number): TrackTau =>
  ({ id: `sp${duration}`, audioSegment: { offset: 0, duration }, text: { string: "" } }) as unknown as TrackTau;

const segsOf = (taus: TrackTau[]): TrackSeg[] => {
  const out: TrackSeg[] = [];
  for (const s of trackSlots(taus)) {
    if (s.kind === "audio" && (s.tau.audioSegment?.gain ?? 1) > 0) out.push(s.seg);
  }
  return out;
};

// before any edit: both tracks are identity layouts
const IDENTITY = new Map([
  [asTrackName("adam"), segsOf([audio(0, 100)])],
  [asTrackName("don"), segsOf([audio(0, 100)])],
]);
// after a spread at seq 50 (+2s inserted on both track scenes): material from raw 50
// onward now plays 2s later — every downstream sequence instant shifted by +2
const SPREAD = new Map([
  [asTrackName("adam"), segsOf([audio(0, 50), spacer(2), audio(50, 50)])],
  [asTrackName("don"), segsOf([audio(0, 50), spacer(2), audio(50, 50)])],
]);

describe("rawSpansOf", () => {
  it("maps a span onto every track that plays it", () => {
    const raw = rawSpansOf(IDENTITY, asSeq(60), asSeq(61))!;
    expect(raw[asTrackName("adam")][0]).toBeCloseTo(60, 2);
    expect(raw[asTrackName("adam")][1]).toBeCloseTo(61, 2);
    expect(raw[asTrackName("don")][0]).toBeCloseTo(60, 2);
  });
  it("is undefined when no track plays the span (fully redacted)", () => {
    const MUTED = new Map([[asTrackName("adam"), segsOf([audio(0, 60), audio(60, 2, 0), audio(62, 38)])]]);
    expect(rawSpansOf(MUTED, asSeq(60.5), asSeq(61.5))).toBeUndefined();
  });
});

describe("rawSpansOf — a span whose ends sit in a spread's inserted silence", () => {
  // a tight turn at an earlier spread: each track has its spacer at one end of the span
  const turn = (lead: number) =>
    new Map([
      [asTrackName("adam"), segsOf([...(lead ? [spacer(lead)] : []), audio(0, 50), spacer(2), audio(50, 50)])],
      [asTrackName("don"), segsOf([...(lead ? [spacer(lead)] : []), audio(0, 49), spacer(2), audio(49, 51)])],
    ]);
  it("takes each track's played part of the span", () => {
    const raw = rawSpansOf(turn(0), asSeq(49.5), asSeq(51.5))!;
    expect(raw[asTrackName("adam")][0]).toBeCloseTo(49.5, 2);
    expect(raw[asTrackName("adam")][1]).toBeCloseTo(50, 2);
    expect(raw[asTrackName("don")][0]).toBeCloseTo(49, 2);
    expect(raw[asTrackName("don")][1]).toBeCloseTo(49.5, 2);
  });
  it("so the finding is still the same one after a spread upstream moves it", () => {
    const f = (s0: number, clocks: Map<TrackName, TrackSeg[]>) => ({ rule: "tau-tight-seam" as const, speaker: "both", s0, s1: s0 + 2, raw: rawSpansOf(clocks, asSeq(s0), asSeq(s0 + 2)) });
    expect(sameFinding(f(49.5, turn(0)), f(52.5, turn(3)))).toBe(true);
    expect(sameFinding(f(49.5, turn(0)), f(49.5, turn(3)))).toBe(false); // the same numbers, other audio
  });
});

describe("sameFinding", () => {
  const f = (s0: number, s1: number, clocks: Map<TrackName, TrackSeg[]>) => ({
    rule: "tau-crosstalk" as const,
    speaker: "both",
    s0,
    s1,
    raw: rawSpansOf(clocks, asSeq(s0), asSeq(s1)),
  });
  it("matches on the plain span (raw-clock rules, legacy entries)", () => {
    expect(sameFinding({ rule: "tau-filler", speaker: "adam", s0: 12.3, s1: 12.9 }, { rule: "tau-filler", speaker: "adam", s0: 12.3, s1: 12.9 })).toBe(true);
    expect(sameFinding({ rule: "tau-filler", speaker: "adam", s0: 12.3, s1: 12.9 }, { rule: "tau-filler", speaker: "don", s0: 12.3, s1: 12.9 })).toBe(false);
  });
  it("survives a spread's downstream sequence shift via the raw clock", () => {
    const before = f(60, 61, IDENTITY); // detected pre-spread
    const after = f(62, 63, SPREAD); // same material, re-detected post-spread (+2s)
    expect(sameFinding(before, after)).toBe(true); // plain spans differ by 2s — only raw matches
    expect(Math.abs(before.s0 - after.s0)).toBeGreaterThan(MATCH_EPS);
  });
  it("absorbs detector re-grid jitter but separates distinct findings", () => {
    const a = f(60, 61, IDENTITY);
    expect(sameFinding(a, f(60.02, 61.02, IDENTITY))).toBe(true); // one 0.02s scan step
    expect(sameFinding(a, f(60.3, 61.3, IDENTITY))).toBe(false); // past HOLE-scale separation
  });
});

describe("word-run identity (tau-filler cut-span drift)", () => {
  // A tau-filler hit carries s0/s1 = cut span (cutStart/cutEnd) and run = the
  // stable word-run anchors. The two-signal seam upgrade moves cutStart back up
  // to ~120ms and shifts cutEnd; the run doesn't move.
  it("matches after the cut span drifts, via the run span", () => {
    const before = { rule: "tau-filler" as const, speaker: "adam", s0: 12.3, s1: 12.9, run: [12.3, 12.7] as [number, number] };
    const upgraded = { rule: "tau-filler" as const, speaker: "adam", s0: 12.18, s1: 12.82, run: [12.3, 12.7] as [number, number] };
    expect(Math.abs(before.s0 - upgraded.s0)).toBeGreaterThan(MATCH_EPS); // cut span moved past tolerance
    expect(sameFinding(before, upgraded)).toBe(true); // run span still anchors it
  });
  it("a legacy cut-span ignore still matches after cutStart moves 0.1s (upgrade)", () => {
    // Legacy entry: no run field, s0 == run start (a near row before its upgrade).
    const legacy = { rule: "tau-filler" as const, speaker: "adam", s0: 12.3, s1: 12.9 };
    // Same finding re-detected upgraded: cutStart dipped 0.1s earlier, run unchanged.
    const hit = { rule: "tau-filler" as const, speaker: "adam", s0: 12.2, s1: 12.95, run: [12.3, 12.7] as [number, number] };
    expect(Math.abs(legacy.s0 - hit.s0)).toBeGreaterThan(MATCH_EPS); // plain span no longer matches
    expect(sameFinding(legacy, hit)).toBe(true); // bridged on the stable run start
  });
  it("keeps distinct filler runs apart", () => {
    const a = { rule: "tau-filler" as const, speaker: "adam", s0: 12.3, s1: 12.9, run: [12.3, 12.7] as [number, number] };
    const b = { rule: "tau-filler" as const, speaker: "adam", s0: 15.1, s1: 15.6, run: [15.1, 15.5] as [number, number] };
    expect(sameFinding(a, b)).toBe(false);
  });
});

describe("ignore + resolved stores with raw identity", () => {
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "fst-id-"));
  it("an ignore recorded pre-spread still matches the shifted finding", () => {
    const dir = tmp();
    addIgnore("p1", { rule: "tau-crosstalk", speaker: "both", s0: asRef(60), s1: asRef(61), raw: rawSpansOf(IDENTITY, asSeq(60), asSeq(61)) }, dir);
    const list = readIgnores("p1", dir);
    expect(isIgnored(list, { rule: "tau-crosstalk", speaker: "both", s0: 62, s1: 63, raw: rawSpansOf(SPREAD, asSeq(62), asSeq(63)) })).toBe(true);
    expect(isIgnored(list, { rule: "tau-crosstalk", speaker: "both", s0: 62, s1: 63 })).toBe(false); // no raw → legacy only
  });
  it("resolved log: re-resolving the same identity APPENDS — the older row is not replaced", () => {
    // Shift-stable identity still recognises the post-spread span as the same finding (that's
    // what makes the /lint resolved chip collapse to one marker), but the log keeps both rows:
    // two edits happened, both are individually revertible, and deleting the first is what ate a
    // revert row and 38 of 40 fixture runs (see resolved.test.ts, "append-only action log").
    const dir = tmp();
    const id = { rule: "tau-crosstalk" as const, speaker: "both", s0: asSeq(60), s1: asSeq(61), raw: rawSpansOf(IDENTITY, asSeq(60), asSeq(61)) };
    const first = { ...id, message: "m", op: "redact", at: "2026-07-15T00:00:00Z" };
    const second = { ...id, s0: asSeq(62), s1: asSeq(63), raw: rawSpansOf(SPREAD, asSeq(62), asSeq(63)), message: "m", op: "spread:adam→don", at: "2026-07-15T01:00:00Z" };
    addResolved("p1", [first], dir);
    addResolved("p1", [second], dir);
    const list = readResolved("p1", dir);
    expect(list.map((e) => e.op)).toEqual(["redact", "spread:adam→don"]);
    expect(sameFinding(list[0] as FindingId, list[1] as FindingId), "still one finding for display purposes").toBe(true);
  });
});

describe("sameFinding — a row stored under the retired tau-energy-cut", () => {
  // the old row named the sliced word's span on its track; tau-cut-sound names the cut instant ±0.02 s
  const old = { rule: "tau-energy-cut" as const, speaker: "don", s0: 100.0, s1: 100.4 };
  const cut = (at: number, speaker = "don") => ({ rule: "tau-cut-sound" as const, speaker, s0: at - 0.02, s1: at + 0.02 });
  it("is the cut-sound row whose cut is inside that word, on the same track, either way round", () => {
    expect(sameFinding(old, cut(100.1))).toBe(true);
    expect(sameFinding(cut(100.38), old)).toBe(true);
  });
  it("is not a cut outside the word, on another track, or another rule's row", () => {
    expect(sameFinding(old, cut(100.6))).toBe(false);
    expect(sameFinding(old, cut(100.1, "adam"))).toBe(false);
    expect(sameFinding(old, { ...cut(100.1), rule: "tau-filler" })).toBe(false);
  });
});
