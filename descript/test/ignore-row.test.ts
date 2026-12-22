/**
 * ignore-row.test.ts — an ignore is stored for the finding its row lists, or not at all
 * (lib/fst/ignore-row.ts), when an edit upstream has moved the sequence since the row was listed.
 */
import { describe, expect, it } from "vitest";
import { sceneClocks } from "../lib/audio/track-clock.js";
import { asRef, asSeq } from "../lib/clock-types.js";
import { rawSpansOf } from "../lib/fst/finding-id.js";
import { placeOfRow, unignoreProbe } from "../lib/fst/ignore-row.js";
import { isIgnored, type IgnoreEntry } from "../lib/fst/ignores.js";
import { uiEdit } from "./exact-fixtures.js";

const clocks = sceneClocks(uiEdit());
const place = (at: number) => rawSpansOf(clocks, asSeq(at), asSeq(at + 0.4));
/** A crosstalk finding now at sequence time `at`, `by` seconds later than when it was at `at - by`. */
const finding = (at: number, by = 0) => ({ rule: "tau-crosstalk" as const, data: { speaker: "both", srcStart: at, srcEnd: at + 0.4, spanClock: "seq", raw: place(at - by) } });
const row = (at: number) => ({ rule: "tau-crosstalk" as const, speaker: "both", s0: at, s1: at + 0.4 });
const stored = (at: number): IgnoreEntry => ({ rule: "tau-crosstalk", speaker: "both", s0: asRef(at), s1: asRef(at + 0.4), raw: place(at) });

describe("the finding an Ignore click is about", () => {
  it("a row of the current list is stored with its finding's own place on the tracks", () => {
    expect(place(5665)).toBeDefined();
    expect(placeOfRow([finding(5662), finding(5665)], row(5665))).toEqual(place(5665));
  });

  it("a row from before a spread upstream is refused, not stored for what is at its times now", () => {
    const moved = finding(5667, 2); // was listed at 5665
    expect(() => placeOfRow([moved], row(5665))).toThrow(/from before an edit that moved or changed it/);
    expect(placeOfRow([moved], row(5667)), "the list read again").toEqual(place(5665));
  });

  it("a track-clock row needs no lookup: its times never move", () => {
    expect(placeOfRow([], { rule: "tau-filler", speaker: "adam", s0: 12, s1: 12.4 })).toBeUndefined();
  });

  it("Unignore takes back a History row's ignore by the times it was stored with, after the finding has moved", () => {
    const entry = stored(5665);
    expect(isIgnored([entry], unignoreProbe([finding(5667, 2)], [entry], row(5665)))).toBe(true);
  });

  it("and a panel row's by where its finding is now, and a row that is neither is refused", () => {
    const entry = stored(5665);
    expect(isIgnored([entry], unignoreProbe([finding(5667, 2)], [entry], row(5667)))).toBe(true);
    expect(() => unignoreProbe([finding(5667, 2)], [entry], row(5663))).toThrow(/reload the problems list/);
  });
});
