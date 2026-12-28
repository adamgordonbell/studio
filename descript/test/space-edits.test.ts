/**
 * space-edits.test.ts — the editor's space at a join and its split of a clip (lib/fst/space-edits.ts): where
 * each may go, how long a space is, and what the clips around keep. Random histories with them in are
 * test/undo-exact.test.ts's.
 */
import { describe, expect, it } from "vitest";
import { asRef, plus } from "../lib/clock-types.js";
import { findComp } from "../lib/comp-edits.js";
import { PAUSE_MAX_S, spaceLength, wordsOfRef } from "../lib/comp-pause.js";
import { compPlaces } from "../lib/coordinate-clock.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { applyFstEdit, buildFstEdits, type FstEdit } from "../lib/fst/edits.js";
import { rowsForWrite } from "../lib/fst/write-record.js";
import { SPLIT_LEAST_S, splitSpot } from "../lib/fst/space-edits.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { spacerSpec } from "../lib/spacer.js";
import { isAudioTau, type ResolvedProject } from "../lib/types.js";
import { CUT, FIXTURES } from "./edit-table-fixtures.js";
import { press, settled } from "./undo-harness.js";

const start = () => settled(resolveProject(FIXTURES.cards()));
/** The document to the byte, but for the flag any edit takes off a project the app has just aligned. */
const bytes = (p: ResolvedProject) => JSON.stringify(p.doc).replace('"isAlignmentValid":true', '"isAlignmentValid":false');
const taus = (p: ResolvedProject) => findComp(p, CUT).taus;
const sounds = (p: ResolvedProject) => taus(p).filter(isAudioTau);
const lengths = (p: ResolvedProject) => taus(p).filter((t) => t.audioSegment && !t.audioSegment.mediaRefId).map((t) => t.audioSegment!.duration);
const gapOf = (p: ResolvedProject) => taus(p).find((t) => t.audioSegment && !t.audioSegment.mediaRefId)!.id;
const end = (p: ResolvedProject) => compPlaces(taus(p)).at(-1)!.end;
const said = (p: ResolvedProject) => taus(p).map((t) => t.text.string).join(" ").split(/\s+/).filter(Boolean);
const space = (at: Extract<FstEdit, { op: "space" }>["at"], seconds: number): FstEdit => ({ op: "space", comp: CUT, at, seconds });

describe("how long a space is", () => {
  it("to a hundredth, none under a tenth of a second, no more than the most", () => {
    expect([0.25, 0.254, 0.1, 0.09, 0, -1, 7].map((s) => spaceLength(s))).toEqual([0.25, 0.25, 0.1, 0, 0, 0, PAUSE_MAX_S]);
  });
  it("one the app made longer than that may be made shorter, and not longer", () => {
    expect([8, 7.5, 9].map((s) => spaceLength(s, 8))).toEqual([8, 7.5, 8]);
  });
});

describe("space at a join", () => {
  it("put in, made longer, and taken out: everything after moves by it, and no word is lost", () => {
    const p = start(), before = sounds(p)[1].id;
    const a = applyFstEdit(p, space({ before }, 0.5));
    expect(lengths(a)).toEqual([0.5]);
    expect(end(a)).toBeCloseTo(end(p) + 0.5);
    const b = applyFstEdit(a, space({ gap: gapOf(a) }, 1.25));
    expect([lengths(b), gapOf(b)]).toEqual([[1.25], gapOf(a)]);
    for (const q of [a, b]) expect(said(q)).toEqual(said(p));
    expect(bytes(applyFstEdit(b, space({ gap: gapOf(b) }, 0))) === bytes(p)).toBe(true);
  });
  it("another length keeps all else the app has on it", () => {
    const p = start(), a = applyEdits(p, [{ type: "insertTaus", beforeTauId: sounds(p)[1].id, newTaus: [{ ...spacerSpec(2), suppressAutoMerge: undefined, gain: 1 }] }]);
    const gap = gapOf(a), of = (q: ResolvedProject) => taus(q).find((t) => t.id === gap)!;
    const b = applyFstEdit(a, space({ gap }, 0.3)), was = structuredClone(of(a));
    was.audioSegment!.duration = 0.3;
    expect(JSON.stringify(of(b))).toBe(JSON.stringify(was));
  });
  it("refused where there is one already, on a clip that plays, on one that is gone, and with no length", () => {
    const p = start(), [first, next] = sounds(p), a = applyFstEdit(p, space({ before: next.id }, 0.5));
    expect(() => applyFstEdit(a, space({ before: next.id }, 0.5))).toThrow(/a pause at .* already/);
    expect(() => applyFstEdit(p, space({ before: first.id }, 0.5))).toThrow(/nothing plays before/);
    expect(() => applyFstEdit(p, space({ gap: next.id }, 0.5))).toThrow(/it is no space/);
    expect(() => applyFstEdit(p, space({ gap: "gone" }, 0.5))).toThrow(/no longer in/);
    expect(() => applyFstEdit(p, space({ before: next.id }, 0.04))).toThrow(/needs a length/);
  });
});

describe("a clip split", () => {
  const clip = (p: ResolvedProject) => sounds(p)[0];
  const at = (p: ResolvedProject) => { const { offset, duration } = clip(p).audioSegment, s = splitSpot(p, CUT, clip(p).id, plus(offset, duration / 2)); if (typeof s !== "number") throw new Error(s.why); return s; };
  it("in two, flush: the same is heard, at the same time, and the first half is still that clip", () => {
    const p = start(), q = applyFstEdit(p, { op: "split", comp: CUT, tauId: clip(p).id, toSrcTime: at(p) });
    const [l, r] = sounds(q);
    expect([l.id, sounds(q).length]).toEqual([clip(p).id, sounds(p).length + 1]);
    expect(l.audioSegment.offset + l.audioSegment.duration).toBeCloseTo(r.audioSegment.offset, 9);
    expect(end(q)).toBeCloseTo(end(p), 9);
    expect(said(q)).toEqual(said(p));
  });
  it("with room between the halves", () => {
    const p = start(), q = applyFstEdit(p, { op: "split", comp: CUT, tauId: clip(p).id, toSrcTime: at(p), space: 0.5 });
    expect(lengths(q)).toEqual([0.5]);
    expect(end(q)).toBeCloseTo(end(p) + 0.5);
    expect(taus(q).findIndex((t) => t.id === gapOf(q))).toBe(taus(p).findIndex((t) => t.id === clip(p).id) + 1);
  });
  it("refused inside a word, at an edge, in a space and in a sped clip", () => {
    const p = start(), { id, audioSegment: a } = clip(p), split = (q: ResolvedProject, tauId: string, toSrcTime: number) => () => applyFstEdit(q, { op: "split", comp: CUT, tauId, toSrcTime: asRef(toSrcTime) });
    const w = wordsOfRef(p, a.mediaRefId).find((x) => x.startTime > a.offset + 0.1 && x.endTime - x.startTime > 0.1)!;
    expect(split(p, id, (w.startTime + w.endTime) / 2)).toThrow(/inside the word/);
    expect(split(p, id, a.offset + SPLIT_LEAST_S / 2)).toThrow(/not inside clip/);
    const g = applyFstEdit(p, space({ before: sounds(p)[1].id }, 0.5));
    expect(split(g, gapOf(g), 0.2)).toThrow(/plays no recording/);
    const fast = applyEdits(p, [{ type: "replaceTau", tauId: id, newTaus: [{ ...a, speed: 2 }] }]);
    expect(split(fast, id, at(p))).toThrow(/another speed/);
  });
});

describe("where a split lands", () => {
  const p = start(), { id, audioSegment: a } = sounds(p)[0];
  const words = wordsOfRef(p, a.mediaRefId).filter((w) => w.startTime >= a.offset && w.endTime <= a.offset + a.duration);
  const spot = (t: number): number => { const s = splitSpot(p, CUT, id, asRef(t)); if (typeof s !== "number") throw new Error(s.why); return s; };
  it("never inside a word, wherever it is asked for, and never far from there", () => {
    for (let t = a.offset; t <= a.offset + a.duration; t = plus(t, 0.037)) {
      const s = spot(t);
      expect(words.find((w) => w.startTime < s - 1e-3 && w.endTime > s + 1e-3), `asked at ${t}`).toBeUndefined();
      expect(() => buildFstEdits(p, { op: "split", comp: CUT, tauId: id, toSrcTime: asRef(s) })).not.toThrow();
    }
  });
  it("in a word, at the end of it that is nearer", () => {
    const w = words.find((x) => x.endTime - x.startTime > 0.15)!, third = (w.endTime - w.startTime) / 3;
    expect(spot(w.startTime + third)).toBeLessThanOrEqual(w.startTime + 1e-9);
    expect(spot(w.endTime - third)).toBeGreaterThanOrEqual(w.endTime - 1e-9);
  });
  it("says why when there is no such place", () => {
    const short = applyEdits(p, [{ type: "replaceTau", tauId: id, newTaus: [{ mediaRefId: a.mediaRefId, offset: a.offset, duration: 0.08 }] }]);
    expect(splitSpot(short, CUT, id, a.offset)).toEqual({ why: "this clip is too short to split" });
  });
});

describe("⌘Z and ⌘⇧Z", () => {
  it("each of the four, back and on again, to the byte", () => {
    const p0 = start(), log: Parameters<typeof press>[1] = [];
    const docs = [p0];
    const make = (e: (p: ResolvedProject) => FstEdit) => {
      const pre = docs[docs.length - 1], edits = buildFstEdits(pre, e(pre)), after = applyEdits(pre, edits, { share: true });
      log.push(...rowsForWrite({ op: "split", at: "2026-01-01T00:00:00.000Z", pre, edits, after, maker: "editor" }));
      docs.push(after);
    };
    make((p) => space({ before: sounds(p)[1].id }, 0.5));
    make((p) => space({ gap: gapOf(p) }, 0.75));
    make((p) => ({ op: "split", comp: CUT, tauId: sounds(p)[0].id, toSrcTime: splitSpot(p, CUT, sounds(p)[0].id, plus(sounds(p)[0].audioSegment.offset, 1)) as ReturnType<typeof asRef> }));
    make((p) => ({ op: "split", comp: CUT, tauId: sounds(p)[2].id, space: 0.5, toSrcTime: splitSpot(p, CUT, sounds(p)[2].id, plus(sounds(p)[2].audioSegment.offset, 1)) as ReturnType<typeof asRef> }));
    make((p) => space({ gap: gapOf(p) }, 0));
    const texts = docs.map(bytes);
    let p = docs[docs.length - 1];
    for (let i = docs.length - 2; i >= 0; i--) { p = press(p, log, "undo"); expect(bytes(p) === texts[i], `undo to ${i}`).toBe(true); }
    for (let i = 1; i < docs.length; i++) { p = press(p, log, "redo"); expect(bytes(p) === texts[i], `redo to ${i}`).toBe(true); }
  });
});
