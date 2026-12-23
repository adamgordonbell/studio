/**
 * edit-points.test.ts — the planning half of `descript edge` / `problems show` (lib/edit-points.ts),
 * and the flags of the generic edit commands (cli/fst-ops.ts opFromArgs). Synthetic tiles and
 * levels; no server.
 */
import { asComp, asRef } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { parseTo, findEdge, wordTarget, landBetween, cleanPoints, clipSpeaker, type Lbl, type Level, type ClipLike } from "../lib/edit-points.js";
import { opFromArgs } from "../cli/fst-ops.js";

const w = (word: string, start: number, end: number): Lbl => ({ kind: "word", w: word, start, end });
const sil = (start: number, end: number): Lbl => ({ kind: "silence", start, end });

/** "so | he does it. | and then | he left": a pause after "it." and after "then", the rest touching. */
const OWN: Lbl[] = [w("so", 10.0, 10.2), w("he", 10.2, 10.4), w("does", 10.4, 10.7), w("it", 10.7, 11.0), sil(11.0, 11.5), w("and", 11.5, 11.7), w("then", 11.7, 12.0), sil(12.0, 12.3), w("he", 12.3, 12.5), w("left", 12.5, 12.9)];

/** A level that is loud inside words and has a clear dip at 10.4 (between "he" and "does"). */
function level(): Level {
  const hz = 100, t0 = 9;
  const rms = Array.from({ length: 500 }, (_, i) => {
    const t = t0 + i / hz;
    if (Math.abs(t - 10.4) < 0.015) return 0.001; // the dip: −60 dB
    return OWN.some((l) => l.kind === "word" && l.start <= t && t < l.end) ? 0.3 : 0.0005;
  });
  return { rms, hz, t0 };
}

describe("times", () => {
  it("--to is absolute, or a shift from where the edge is", () => {
    expect(parseTo("+0.3", 10)).toBeCloseTo(10.3);
    expect(parseTo("-0.25", 10)).toBeCloseTo(9.75);
    expect(parseTo("0:12", 10)).toBe(12);
  });
});

describe("findEdge", () => {
  const clip = (tauId: string, outStart: number, outEnd: number): ClipLike => ({ tauId, sourceId: "seq", sourceStart: asRef(outStart + 100), sourceEnd: asRef(outEnd + 100), outStart: asComp(outStart), outEnd: asComp(outEnd), text: `${tauId} words here` });
  const clips = [clip("a", 0, 5), clip("b", 5, 9)];
  it("a lone edge needs no --edge", () => {
    expect(findEdge(clips, 9.1)).toMatchObject({ edge: "end", i: 1 });
  });
  it("where two clips meet, --edge picks one, and without it the two are named", () => {
    expect(() => findEdge(clips, 5)).toThrow(/--edge end .*--edge start/);
    expect(findEdge(clips, 5, "start").clip.tauId).toBe("b");
    expect(findEdge(clips, 5, "end").clip.tauId).toBe("a");
  });
  it("nothing near is refused", () => {
    expect(() => findEdge(clips, 2.5)).toThrow(/no clip/);
  });
});

describe("--to-word", () => {
  it("an end --after a word lands in the pause after it", () => {
    const t = wordTarget(OWN, 10.5, "end", "it", undefined, level());
    expect(t.at).toBe("pause");
    expect(t.to).toBeCloseTo(11.15); // 0.15 s into the 0.5 s pause
  });
  it("a start --before a word lands just before it, in the pause", () => {
    const t = wordTarget(OWN, 12.6, "start", "and", undefined, level());
    expect([t.at, +t.to.toFixed(2)]).toEqual(["pause", 11.35]);
  });
  it("touching words: the quietest point within 120 ms of the boundary, a dip when clean", () => {
    const t = wordTarget(OWN, 11.0, "end", "so he", "after", level());
    expect(t.at).toBe("dip");
    expect(t.to).toBeCloseTo(10.4, 1);
  });
  it("touching words with no dip land on the quietest point near the boundary, said as such", () => {
    const flat: Level = { rms: Array(500).fill(0.3), hz: 100, t0: 9 };
    const t = landBetween(OWN, OWN[2], OWN[3], "end", flat);
    expect(t.at).toBe("boundary");
    expect(Math.abs(t.to - 10.7)).toBeLessThanOrEqual(0.12);
  });
  it("words said twice near the edge are refused, each with its time and what is said around it; the time or a longer phrase says which", () => {
    const he = (at?: number) => wordTarget(OWN, 12.0, "end", "he", "after", level(), at);
    expect(() => he()).toThrow(/“he” is said 2 times[\s\S]*--word-at 0:10.20 {3}so \[he\] does it and then\n {2}--word-at 0:12.30 {3}does it and then \[he\] left/);
    expect(he(10.2).from).toBeCloseTo(10.2);
    expect(he(12.3).from).toBeCloseTo(12.3);
    expect(() => he(11)).toThrow(/no “he” starts at 0:11.00/);
    expect(wordTarget(OWN, 12.0, "end", "so he", "after", level()).from).toBeCloseTo(10.0);
  });
  it("a word not on the track is refused", () => {
    expect(() => wordTarget(OWN, 11, "end", "banana")).toThrow(/no “banana”/);
  });
});

describe("cleanPoints", () => {
  const base = { own: OWN, others: [] as Lbl[][], level: level(), sentenceEnd: (l: Lbl) => l.w === "it" };
  it("an end early in 'then': keeps it out to the next pause, drops back to the pause before 'and'", () => {
    const pts = cleanPoints({ ...base, edge: "end", x: 11.8, clipFar: 9 });
    const keep = pts.filter((p) => p.kind === "extend"), drop = pts.filter((p) => p.kind === "drop");
    expect(keep[0]).toMatchObject({ words: ["then"], at: "pause" });
    expect(keep[0].toWord).toBe('--to-word "then" --after');
    expect(drop[0]).toMatchObject({ words: ["and"], at: "pause" });
    // the walk back stops at the sentence end after "it": the dip inside "so he does" is not reached
    expect(drop).toHaveLength(1);
  });
  it("each point's --to-word lands back on it", () => {
    const pts = cleanPoints({ ...base, sentenceEnd: () => false, edge: "start", x: 11.6, clipFar: 13 });
    expect(pts.length).toBeGreaterThan(0);
    for (const p of pts) {
      const m = /--to-word "([^"]+)" --(before|after)/.exec(p.toWord!)!;
      expect(wordTarget(OWN, 11.6, "start", m[1], m[2] as "before", level()).to).toBeCloseTo(p.to, 3);
    }
  });
  it("stops where the other speaker talks in the stretch, and before the neighbouring clip", () => {
    const other = [[w("yeah", 12.05, 12.25)]];
    expect(cleanPoints({ ...base, others: other, edge: "end", x: 11.8, clipFar: 9 }).filter((p) => p.kind === "extend")).toEqual([]);
    expect(cleanPoints({ ...base, edge: "end", x: 11.8, clipFar: 9, nbEdge: 11.9 }).filter((p) => p.kind === "extend")).toEqual([]);
  });
});

describe("clipSpeaker", () => {
  it("the track with the most word time near the edge inside the clip", () => {
    const tracks = [{ name: "a", labels: OWN }, { name: "b", labels: [w("mm", 11.1, 11.3)] }];
    expect(clipSpeaker({ sourceStart: asRef(10), sourceEnd: asRef(12) }, "end", tracks)).toBe("a");
  });
});

describe("the generic edit commands' flags", () => {
  it("edge: --at in composition time, --to or --to-word with a side", () => {
    expect(opFromArgs("edge", { comp: "c", at: "1:02.5", edge: "end", to: "+0.2" }).args).toMatchObject({ at: 62.5, edge: "end", to: "+0.2" });
    expect(opFromArgs("edge", { comp: "c", at: "62", "to-word": "so he", before: "true" }).args).toMatchObject({ toWord: "so he", side: "before" });
    expect(opFromArgs("edge", { comp: "c", clip: "838b7c13", edge: "end", to: "+0.2" }).args).toEqual({ clip: "838b7c13", edge: "end", to: "+0.2" });
    expect(() => opFromArgs("edge", { comp: "c", clip: "838b7c13", to: "+0.2" })).toThrow(/--edge/);
    expect(() => opFromArgs("edge", { comp: "c", at: "62" })).toThrow(/--to/);
    expect(() => opFromArgs("edge", { comp: "c", at: "62", to: "1", edge: "middle" })).toThrow(/start or end/);
    expect(() => opFromArgs("edge", { at: "62", to: "1" })).toThrow(/--comp/);
  });
  it("mute: a span from --at, on one speaker", () => {
    expect(opFromArgs("mute", { at: "1:00", span: "0.5", speaker: "don" }).args).toMatchObject({ clock: "seq", speaker: "don", s0: 60, s1: 60.5 });
    expect(() => opFromArgs("mute", { at: "1:00", speaker: "don" })).toThrow(/--span/);
  });
  it("cut: composition times; spread: --first, --span defaults to 1", () => {
    expect(opFromArgs("cut", { comp: "c", from: "1:00", to: "1:02" }).args).toEqual({ t0: 60, t1: 62 });
    expect(opFromArgs("spread", { at: "10", first: "adam" }).args).toMatchObject({ at: 10, first: "adam", span: 1 });
    expect(() => opFromArgs("listen", {})).toThrow(/unknown verb/);
  });
});
