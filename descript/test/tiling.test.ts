/**
 * tiling.test.ts — what makes a `Tiling` a labeling (lib/tiling.ts): it covers its span after every
 * operation, and moving it to another clock says of each instant heard what it said of it in the
 * recording. Generated tilings and scenes; then the cases that were wrong.
 */
import { describe, expect, it } from "vitest";
import { asSeq, asTrack, type Clocked, type SeqT, type TrackT } from "../lib/clock-types.js";
import { outEnd, segAt, srcOf, toOutput, toOutputSpans, type TrackSeg } from "../lib/coordinate-clock.js";
import { labelsToSequence, silenceTilesByRef } from "../lib/label-lift.js";
import { isSilence, Tiling, type Tile } from "../lib/tiling.js";
import type { ResolvedProject } from "../lib/types.js";
import { tilingTo, type Written, uneditedTilings } from "./tiling-fixture.js";

/** mulberry32: the same cases every run */
function dice(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (n: number) => Math.floor(next() * n), pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)] };
}
type Dice = ReturnType<typeof dice>;

const LEN = 20;
function someTiling(d: Dice, len = LEN): Tiling<TrackT> {
  const tiles: Tile<TrackT>[] = [];
  for (let at = 0; at < len; ) {
    const end = Math.min(len, Math.round((at + 0.05 + d.next() * 2) * 1000) / 1000), kind = d.pick(["word", "word", "silence", "noise"] as const);
    tiles.push((kind === "word" ? { kind, w: "w" + tiles.length, startDb: 1, endDb: 2 } : { kind, w: "" }) as Tile<TrackT>);
    Object.assign(tiles.at(-1)!, { start: at, end });
    at = end;
  }
  return Tiling.of(tiles);
}
/** A scene: pieces played on, cut out, repeated, out of order, sped, with time put in between. */
function someScene(d: Dice, len = LEN): TrackSeg[] {
  const segs: TrackSeg[] = [];
  let out = 0, src = 0;
  for (let n = 1 + d.int(7); n > 0; n--) {
    const how = d.int(6);
    if (how === 0) out += 0.1 + d.next() * 3;
    if (how === 1) src = d.next() * (len - 1);
    if (how === 2) src = Math.min(len - 0.5, src + d.next() * 3);
    const end = Math.min(len, src + 0.2 + d.next() * 6), speed = d.pick([1, 1, 1, 1.5]);
    if (end - src < 0.01) src = 0;
    else {
      segs.push({ refId: "r", outStart: asSeq(out), srcStart: asTrack(src), srcEnd: asTrack(end), speed });
      out = outEnd(segs.at(-1)!);
      src = end;
    }
  }
  return segs;
}
function covers<C extends Clocked>(t: Tiling<C>, from: number, to: number): void {
  expect(t.start).toBe(from);
  expect(t.end).toBeCloseTo(to, 6);
  t.tiles.forEach((x, i) => {
    expect(x.end).toBeGreaterThan(x.start);
    if (i) expect(x.start).toBe(t.tiles[i - 1].end);
  });
}
const CASES = Array.from({ length: 200 }, (_, k) => k);
const awayFromEdges = (t: Tiling<Clocked>, at: number) => t.tiles.every((x) => Math.abs(x.start - at) > 1e-5 && Math.abs(x.end - at) > 1e-5);

describe("the laws", () => {
  it("lifted: a cover, and each instant heard has the label it has in the recording", () => {
    let heard = 0, silent = 0;
    for (const k of CASES) {
      const d = dice(k), T = someTiling(d), segs = someScene(d), L = T.lift(segs, "r");
      if (!segs.length) continue;
      covers(L, 0, outEnd(segs.at(-1)!));
      for (let i = 0; i < 40; i++) {
        const s = asSeq(d.next() * L.end), seg = segs.find((x) => s >= x.outStart && s < outEnd(x));
        if (!awayFromEdges(L, s)) continue;
        const says = L.at(s)!;
        if (!seg) { expect(says.kind).toBe("silence"); silent++; continue; }
        const was = T.at(srcOf(seg, s))!;
        expect([says.kind, says.w]).toEqual([was.kind, was.w]);
        heard++;
      }
      // and the other way: everywhere the clock layer says a recorded instant is heard
      for (let i = 0; i < 10; i++) {
        const t = asTrack(d.next() * LEN);
        if (awayFromEdges(T, t)) for (const s of toOutput(segs, "r", t)) if (awayFromEdges(L, s) && segAt(segs, s)) expect(L.at(s)!.kind).toBe(T.at(t)!.kind);
      }
    }
    expect(heard).toBeGreaterThan(3000);
    expect(silent).toBeGreaterThan(100);
  });

  it("silent all through, asked before the lift or after it", () => {
    let yes = 0;
    for (const k of CASES) {
      const d = dice(1000 + k), T = someTiling(d), segs = someScene(d), L = T.lift(segs, "r");
      for (const run of T.runs("silence")) for (const at of toOutputSpans(segs, run.start, run.end)) {
        if (at.end - at.start < 0.01) continue;
        expect(L.every(at.start, at.end, isSilence)).toBe(true);
        yes++;
      }
      for (const w of T.words) for (const at of toOutputSpans(segs, w.start, w.end)) if (at.end - at.start > 0.01) expect(L.every(at.start, at.end, isSilence)).toBe(false);
    }
    expect(yes).toBeGreaterThan(200);
  });

  it("runs part the span: each instant is in the runs of its own kind and of no other", () => {
    for (const k of CASES.slice(0, 60)) {
      const T = someTiling(dice(2000 + k)), kinds = ["word", "silence", "noise"] as const;
      const all = kinds.flatMap((kind) => T.runs(kind).map((r) => ({ kind, ...r }))).sort((a, b) => a.start - b.start);
      expect(all[0].start).toBe(T.start);
      expect(all.at(-1)!.end).toBe(T.end);
      all.slice(1).forEach((r, i) => { expect(r.start).toBe(all[i].end); expect(r.kind).not.toBe(all[i].kind); });
      for (const r of all) expect(T.every(r.start, r.end, (t) => t.kind === r.kind)).toBe(true);
    }
  });

  it("combined: a cover, a word where anyone speaks, silence only where all are silent", () => {
    for (const k of CASES.slice(0, 60)) {
      const d = dice(3000 + k), each = [someTiling(d), someTiling(d, 15), someTiling(d)], C = Tiling.combine(each);
      covers(C, 0, LEN);
      for (let i = 0; i < 40; i++) {
        const t = asTrack(d.next() * LEN), kinds = each.flatMap((x) => x.at(t)?.kind ?? []);
        expect(C.at(t)!.kind).toBe((["word", "noise", "silence"] as const).find((x) => kinds.includes(x)));
      }
    }
  });
});

describe("what is let in", () => {
  const w = (start: number, end: number) => ({ kind: "word", w: "x", start: asTrack(start), end: asTrack(end) }) as const;
  it("a word squeezed to nothing by an old tiler is left out, and tiles its rounding parted meet", () => {
    expect(Tiling.of([w(0, 1), w(1, 1), w(1, 2), w(2.001, 3)]).tiles.map((t) => [t.start, t.end])).toEqual([[0, 1], [1, 2.001], [2.001, 3]]);
  });
  it.each([["a hole", [w(0, 1), w(1.5, 2)], /leaves a hole after 1/], ["an overlap", [w(0, 1), w(0.5, 2)], /overlaps the tile before it, to 1/], ["a tile backwards", [w(1, 0)], /ends before it starts/]] as const)("%s is refused", (_, tiles, why) => {
    expect(() => Tiling.of(tiles)).toThrow(why);
  });
});

describe("a stretch asked about", () => {
  const T = tilingTo(10, ["word", 0, 1], ["noise", 3, 4], ["word", 6, 7]);
  it("is all one kind, give or take a millisecond at its edges, or says what breaks it", () => {
    expect(T.every(asTrack(1), asTrack(3), isSilence)).toBe(true);
    expect(T.every(asTrack(0.9995), asTrack(3.0005), isSilence)).toBe(true);
    expect(T.every(asTrack(0.9), asTrack(3), isSilence)).toBe(false);
    expect(T.breaks(asTrack(2), asTrack(8), isSilence)).toMatchObject({ kind: "noise" });
  });
  it("is not silent where the labels do not reach, nor when it is no stretch", () => {
    expect(T.breaks(asTrack(9), asTrack(11), isSilence)).toBe("outside");
    expect(Tiling.none<TrackT>().every(asTrack(0), asTrack(1), isSilence)).toBe(false);
    expect(T.every(asTrack(2), asTrack(2), isSilence)).toBe(false);
    expect(T.every(asTrack(2.5), asTrack(2), isSilence)).toBe(false);
  });
});

const piece = (offset: number, duration: number, mediaRefId = "r") => ({ audioSegment: { mediaRefId, offset, duration, speed: 1 } });
const track = (id: string, taus: object[]) => ({ formattedWords: [{ speaker: { speakerId: id } }], scene: { timeline: { superTau: { taus } } }, mediaRef: { id } });
const project = (...tracks: object[]) => ({ tracks, sequences: [{ mediaRef: { id: "seq" }, tracks }] }) as unknown as ResolvedProject;
const spread = [piece(0, 6), { audioSegment: { duration: 2 } }, piece(6, 4)];

describe("a track's labels on the sequence", () => {
  const T = tilingTo(10, ["word", 0, 4, "a"], ["word", 8, 10, "b"]);
  const lifted = (taus: object[], labels = T) => labelsToSequence(project(track("r", taus)), { name: "x", speakerId: "r" }, uneditedTilings(labels).edited);
  const said = (t: Tiling<SeqT>) => t.tiles.map((l) => [l.kind, l.start, l.end, l.w]);

  it("a spread inside a pause: the pause runs on through what was inserted", () => {
    expect(said(lifted(spread))).toEqual([["word", 0, 4, "a"], ["silence", 4, 10, ""], ["word", 10, 12, "b"]]);
  });
  it("a cut out of a pause: the pause is shorter, and the next word starts where it plays", () => {
    expect(said(lifted([piece(0, 5), piece(7, 3)]))).toEqual([["word", 0, 4, "a"], ["silence", 4, 6, ""], ["word", 6, 8, "b"]]);
  });
  it("a cut from inside one word to inside another: each is labelled where it is heard, without the edge it lost", () => {
    const words = tilingTo(10, { kind: "word", w: "a", start: 0, end: 4, startDb: 1, endDb: 2 }, { kind: "word", w: "b", start: 8, end: 10, startDb: 3, endDb: 4 });
    const L = lifted([piece(0, 3), piece(9, 1)], words);
    expect(said(L)).toEqual([["word", 0, 3, "a"], ["word", 3, 4, "b"]]);
    expect(L.words.map((w) => [w.startDb, w.endDb])).toEqual([[1, undefined], [undefined, 4]]);
  });
  it("a clip boundary inside a word, played straight through, leaves it one word", () => {
    expect(said(lifted([piece(0, 2), piece(2, 8)]))).toEqual([["word", 0, 4, "a"], ["silence", 4, 8, ""], ["word", 8, 10, "b"]]);
  });
  it("sound past the end of the labels, or of another recording, is not called silence", () => {
    expect(said(lifted([piece(0, 12)])).at(-1)).toEqual(["unlabelled", 10, 12, ""]);
    expect(said(lifted([piece(0, 4), piece(0, 3, "other")]))).toEqual([["word", 0, 4, "a"], ["unlabelled", 4, 7, ""]]);
  });
});

describe("silenceTilesByRef", () => {
  const quiet: Written[] = [["word", 0, 1]];
  it("after a spread, the inserted stretch is silent on the sequence", () => {
    const map = silenceTilesByRef(project(track("r", spread)), [{ track: { name: "x", speakerId: "r" }, tilings: uneditedTilings(tilingTo(10, ...quiet)) }]);
    expect(map.seq.every(asSeq(4), asSeq(12), isSilence)).toBe(true);
  });
  it("a track with no labels may be speaking: nothing it plays under is called silent", () => {
    const p = project(track("r", [piece(0, 10)]), track("q", [piece(0, 5, "q")]));
    const map = silenceTilesByRef(p, [{ track: { name: "x", speakerId: "r" }, tilings: uneditedTilings(tilingTo(10, ...quiet)) }, { track: { name: "y", speakerId: "q" }, tilings: null }]);
    expect(map.seq.every(asSeq(2), asSeq(4), isSilence)).toBe(false);
    expect(map.seq.every(asSeq(6), asSeq(9), isSilence)).toBe(true);
    expect(silenceTilesByRef(p, [{ track: { name: "y", speakerId: "q" }, tilings: null }])).toEqual({});
  });
});
