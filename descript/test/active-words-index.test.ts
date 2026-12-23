/**
 * The indexed word-range reads (`wordSliceIndex`, the clip index inside
 * `resolvedAlignmentForTrack`, the partial rebuild's span growth) are speedups of plain scans,
 * so they must return exactly what the scans do — on any word list, sorted or not, overlapping or not, with NaN/Infinity times.
 * The scans are restated here as the oracle.
 */
import { describe, it, expect } from "vitest";
import { resolvedAlignmentForTrack } from "../lib/active-words.js";
import { sliceFormattedWords } from "../lib/text/resolve-formatted-words.js";
import { wordsInSpan, wordSliceIndex } from "../lib/word-slice.js";
import { growSplicedSpans, growSplicedSpansScan } from "../lib/store/partial-rebuild.js";
import { seqWindowToSrc, seqWindowToSrcIndex } from "../lib/audio/track-clock.js";
import { asSeq, asTrack, type RefT, asRef } from "../lib/clock-types.js";
import type { TrackSeg } from "../lib/coordinate-clock.js";
import type { AlignmentWord, FormattedWord, Tau } from "../lib/types.js";

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Times on a coarse grid (ties and exact edge hits are common) plus the odd wild value. */
function words(r: () => number, n: number, opts: { sorted: boolean; weird: boolean }): AlignmentWord<RefT>[] {
  const out: AlignmentWord<RefT>[] = [];
  let t = 0;
  for (let i = 0; i < n; i++) {
    const start = opts.sorted ? (t += Math.round(r() * 4) / 4) : Math.round(r() * 40) / 4;
    let end = start + Math.round(r() * 6 - 1) / 4; // sometimes zero or negative length
    let s = start;
    if (opts.weird && r() < 0.03) s = [NaN, Infinity, -Infinity][Math.floor(r() * 3)];
    if (opts.weird && r() < 0.03) end = [NaN, Infinity, -Infinity][Math.floor(r() * 3)];
    out.push({ word: `w${i}`, startTime: asRef(s), endTime: asRef(end) } as AlignmentWord<RefT>);
  }
  return out;
}

/** The pre-index resolvedAlignmentForTrack: every word against every clip. */
function scanTrack(taus: Tau[], alignment: AlignmentWord<RefT>[]): AlignmentWord<RefT>[] {
  const audio = taus.filter((t) => t.audioSegment?.mediaRefId && !t.isBlocked && !t.isScriptClip);
  if (audio.length === 0) return [];
  return alignment.filter((w) => {
    const wDur = w.endTime - w.startTime;
    if (wDur <= 0) return false;
    return audio.some((t) => {
      const o = t.audioSegment!.offset;
      const e = o + t.audioSegment!.duration;
      return Math.min(w.endTime, e) - Math.max(w.startTime, o) >= wDur * 0.5;
    });
  });
}

function taus(r: () => number, n: number, weird: boolean): Tau[] {
  const out: Tau[] = [];
  for (let i = 0; i < n; i++) {
    let offset = Math.round(r() * 40) / 4;
    const duration = Math.round(r() * 12) / 4;
    if (weird && r() < 0.05) offset = [NaN, Infinity][Math.floor(r() * 2)];
    const kind = r();
    out.push({
      id: `t${i}`,
      audioSegment: { mediaRefId: kind < 0.1 ? undefined : "m", offset, duration },
      ...(kind > 0.9 ? { isBlocked: true } : {}),
      ...(kind > 0.85 && kind <= 0.9 ? { isScriptClip: true } : {}),
      text: { string: "" },
    } as unknown as Tau);
  }
  return out;
}

describe("wordSliceIndex", () => {
  it("returns exactly what wordsInSpan returns", () => {
    for (let seed = 1; seed <= 400; seed++) {
      const r = rng(seed);
      const ws = words(r, Math.floor(r() * 30), { sorted: r() < 0.6, weird: seed % 5 === 0 });
      const at = wordSliceIndex(ws);
      for (let q = 0; q < 40; q++) {
        const a = Math.round(r() * 44 - 2) / 4;
        const b = a + Math.round(r() * 20 - 2) / 4;
        expect(at(asRef(a), asRef(b)), `seed ${seed} [${a}, ${b}]`).toEqual(wordsInSpan(ws, asRef(a), asRef(b)));
      }
    }
  });

  it("hands back the list's own word objects", () => {
    const ws = words(rng(7), 20, { sorted: true, weird: false });
    const got = wordSliceIndex(ws)(asRef(1), asRef(6));
    expect(got.length).toBeGreaterThan(0);
    for (const w of got) expect(ws).toContain(w);
  });
});

describe("resolvedAlignmentForTrack (indexed clip lookup)", () => {
  it("keeps exactly the words the all-clips scan keeps", () => {
    for (let seed = 1; seed <= 400; seed++) {
      const r = rng(seed * 31);
      const ws = words(r, Math.floor(r() * 40), { sorted: r() < 0.5, weird: seed % 4 === 0 });
      const ts = taus(r, Math.floor(r() * 12), seed % 6 === 0);
      expect(resolvedAlignmentForTrack(ts, ws), `seed ${seed}`).toEqual(scanTrack(ts, ws));
    }
  });
});

describe("wordSliceIndex against a clip's slice", () => {
  it("returns exactly what sliceFormattedWords returns (offset, offset + duration)", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const r = rng(seed * 7);
      const ws = words(r, Math.floor(r() * 30), { sorted: r() < 0.6, weird: seed % 5 === 0 }) as unknown as FormattedWord[];
      const at = wordSliceIndex(ws);
      for (let q = 0; q < 40; q++) {
        const off = Math.round(r() * 44 - 2) / 4 + (q % 3 === 0 ? 0.1 : 0);
        const dur = Math.round(r() * 20 - 2) / 4 + (q % 4 === 0 ? 0.2 : 0);
        expect(at(off, off + dur), `seed ${seed} ${off}+${dur}`).toEqual(sliceFormattedWords(ws, off, dur));
      }
    }
  });
});

describe("growSplicedSpans", () => {
  it("reaches the same spans as growing every edge against every word", () => {
    for (let seed = 1; seed <= 400; seed++) {
      const r = rng(seed * 13);
      const ws = words(r, Math.floor(r() * 60), { sorted: r() < 0.5, weird: seed % 7 === 0 }).filter((w) => w.endTime >= w.startTime || r() < 0.3);
      const spans = (): [number, number][] => {
        const rr = rng(seed * 101);
        return Array.from({ length: 1 + Math.floor(rr() * 6) }, () => {
          const a = Math.round(rr() * 160) / 16;
          return [a, a + Math.round(rr() * 16) / 16] as [number, number];
        });
      };
      expect(growSplicedSpans(spans(), ws), `seed ${seed}`).toEqual(growSplicedSpansScan(spans(), ws));
    }
  });
});

describe("seqWindowToSrcIndex", () => {
  it("returns exactly what seqWindowToSrc returns, on ordered and unordered clocks", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const r = rng(seed * 17);
      const segs: TrackSeg[] = [];
      let out = 0;
      const n = Math.floor(r() * 12);
      for (let i = 0; i < n; i++) {
        const len = Math.round(r() * 8) / 4; // zero-length segs too
        const speed = r() < 0.2 ? 1.25 : 1;
        const src = Math.round(r() * 80) / 4;
        out += r() < 0.3 ? 0.0005 : 0; // starts a hair apart (inside EPS)
        segs.push({ outStart: asSeq(out), refId: "m", srcStart: asTrack(src), srcEnd: asTrack(src + len * speed), speed });
        out += r() < 0.15 ? -0.5 : len; // an occasional overlap breaks the order
      }
      const at = seqWindowToSrcIndex(segs);
      for (let q = 0; q < 60; q++) {
        const t = Math.round(r() * (out + 2) * 100) / 100 - 0.5;
        const w = Math.round(r() * 8) / 100;
        expect(at(asSeq(t - w), asSeq(t + w)), `seed ${seed} t ${t}`).toEqual(seqWindowToSrc(segs, asSeq(t - w), asSeq(t + w)));
      }
    }
  });
});
