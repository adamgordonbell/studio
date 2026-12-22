/**
 * A finding's span says which clock it is on, and its durable identity is stamped by that
 * clock — a track-time span must not be converted as if it were a sequence time.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { stampRaw, stampSeq, durableSpans, sameFinding } from "../lib/fst/finding-id";
import { runOf, seqSpan, trackSpan, spanClockOfRule } from "../lib/lint/finding-span";
import { asSeq, asTrack, type TrackT } from "../lib/clock-types";
import type { Seg } from "../lib/coordinate-clock";
import type { RuleName } from "../lib/lint/rule-names.js";
import { asTrackName } from "../lib/id-types";

// one track with a 30 s spacer at 100 s: sequence 130 s plays track 100 s
const segs: Seg[] = [
  { outStart: 0, refId: "a", srcStart: 0, srcEnd: 100, speed: 1 },
  { outStart: 130, refId: "a", srcStart: 100, srcEnd: 400, speed: 1 },
];
const clocks = new Map([[asTrackName("adam"), segs]]);

describe("runOf", () => {
  it("is the pair only when the row has both ends", () => {
    expect(runOf({ runStart: 0, runEnd: 1.5 })).toEqual([0, 1.5]); // 0 is an end, not a missing one
    expect(runOf({ runStart: 1, runEnd: null })).toBeUndefined();
    expect(runOf({ runEnd: 1 })).toBeUndefined();
    expect(runOf({})).toBeUndefined();
  });
});

describe("stampRaw", () => {
  it("maps a sequence span onto each track", () => {
    const d: Record<string, unknown> = { ...seqSpan(asSeq(200), asSeq(201)) };
    stampRaw(d, clocks);
    const raw = d.raw as Record<string, [number, number]>;
    expect(raw.adam[0]).toBeCloseTo(170, 2);
    expect(raw.adam[1]).toBeCloseTo(171, 2);
  });
  it("leaves a track span alone — it is already the durable identity", () => {
    const d: Record<string, unknown> = { ...trackSpan(asTrack(200), asTrack(201)), speaker: "adam" };
    stampRaw(d, clocks);
    expect(d.raw).toBeUndefined();
    expect(d.spanClock).toBe("track");
  });
  it("reads an untagged span as sequence time, as before", () => {
    const d: Record<string, unknown> = { srcStart: 200, srcEnd: 201 };
    stampRaw(d, clocks);
    expect((d.raw as Record<string, [number, number]>).adam[0]).toBeCloseTo(170, 2);
  });
});

describe("spanClockOfRule", () => {
  // The table answers for stored entries that carry no spanClock, so it has to agree with
  // what each rule actually files. Read off the rule sources: which constructor, which names.
  it("agrees with the constructor every rule uses", () => {
    const dir = path.join(__dirname, "../lib/lint/rules");
    let checked = 0;
    for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".ts"))) {
      const src = fs.readFileSync(path.join(dir, f), "utf8");
      const track = /\.\.\.trackSpan(Opt)?\(/.test(src);
      const seq = /\.\.\.seqSpan\(/.test(src);
      if (!track && !seq) continue;
      expect(track && seq, `${f} files spans on both clocks — the table is per rule`).toBe(false);
      for (const m of src.matchAll(/rule: "([a-z-]+)"/g)) {
        expect(spanClockOfRule(m[1] as RuleName), `${m[1]} (${f})`).toBe(track ? "track" : "seq");
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(8);
  });
});

describe("a recorded finding's durable place", () => {
  it("a track-clock rule: its own span on its speaker's track, never the stored raw", () => {
    // raw here is the mis-converted kind old entries carry
    const f = { rule: "tau-filler" as const, speaker: "adam", s0: 200, s1: 201, raw: { adam: [170, 171] as [TrackT, TrackT] } };
    expect(durableSpans(f)).toEqual({ adam: [200, 201] });
  });
  it("a sequence-clock rule: the raw stamped at detection", () => {
    const f = { rule: "tau-crosstalk" as const, speaker: "adam", s0: 200, s1: 201, raw: { adam: [170, 171] as [TrackT, TrackT] } };
    expect(durableSpans(f)).toEqual({ adam: [170, 171] });
  });
});

describe("sameFinding across an inserted spacer", () => {
  const at = (s0: number, t0: number) => ({ rule: "tau-crosstalk" as const, speaker: "adam", s0, s1: s0 + 1, raw: { adam: [t0, t0 + 1] as [TrackT, TrackT] } });
  it("a sequence-clock finding that moved is still itself", () => {
    expect(sameFinding(at(200, 170), at(230, 170))).toBe(true);
  });
  it("a different finding that slid onto the old sequence numbers is not", () => {
    expect(sameFinding(at(200, 170), at(200, 140))).toBe(false);
  });
  it("without a shared track the recorded sequence span is all there is", () => {
    const a = { rule: "tau-crosstalk" as const, speaker: "adam", s0: 200, s1: 201 };
    expect(sameFinding(a, at(200, 140))).toBe(true);
  });
  it("a track-clock rule matches on its span and ignores stored raw", () => {
    const a = { rule: "tau-filler" as const, speaker: "adam", s0: 200, s1: 201, raw: { adam: [170, 171] as [TrackT, TrackT] } };
    const b = { rule: "tau-filler" as const, speaker: "adam", s0: 230, s1: 231, raw: { adam: [170, 171] as [TrackT, TrackT] } };
    expect(sameFinding(a, b)).toBe(false);
    expect(sameFinding(a, { ...a, raw: undefined })).toBe(true);
  });
});

describe("stampSeq", () => {
  // adam's track 170–171 s plays at sequence 200–201 s (30 s spacer at 100 s)
  it("files a track-clock row's span on the sequence clock", () => {
    const d: Record<string, unknown> = { ...trackSpan(asTrack(170), asTrack(171)), speaker: "adam" };
    stampSeq(d, clocks);
    const [a, b] = d.spanSeq as [TrackT, TrackT];
    expect(a).toBeCloseTo(200, 3);
    expect(b).toBeCloseTo(201, 3);
    expect(d.srcStart).toBe(170); // the track time is untouched
  });
  it("files each mute's sequence span beside its track span", () => {
    const d = { ...seqSpan(asSeq(200), asSeq(201)), mutes: [{ speaker: "adam", s0: 170, s1: 171 }] } as Record<string, unknown>;
    stampSeq(d, clocks);
    const m = (d.mutes as { s0: number; seq?: [number, number] }[])[0];
    expect(m.s0).toBe(170);
    expect(m.seq![0]).toBeCloseTo(200, 3);
    expect(d.spanSeq).toBeUndefined(); // a sequence-clock row has no track span of its own
  });
  it("leaves a span off the timeline unplaced rather than guessing", () => {
    const d: Record<string, unknown> = { ...trackSpan(asTrack(500), asTrack(501)), speaker: "adam" };
    stampSeq(d, clocks);
    expect(d.spanSeq).toBeUndefined();
    const e: Record<string, unknown> = { ...trackSpan(asTrack(170), asTrack(171)), speaker: "nobody" };
    stampSeq(e, clocks);
    expect(e.spanSeq).toBeUndefined();
  });
});
