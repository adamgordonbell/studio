/**
 * place-laws.test.ts — what is true of every place, on every timeline, after any edit (lib/place.ts).
 *
 * The documents are the edit table's (test/edit-table-fixtures.ts): two microphones, twenty seconds, and
 * a structure no episode has: twins, a composition of the bare recordings, struck clips. The edits are
 * made at random from a fixed seed, on the document itself, so nothing under test decides where they
 * land. What is heard is worked out here clip by clip, without the clocks.
 *
 * The same laws on whole episodes, with the findings the lint has there: place-laws-episodes.test.ts.
 */
import { describe, expect, it } from "vitest";
import { CUT, FIXTURES, GUEST, HOST, LENGTH, SEQ, clipsOf, silenceInPlace, type FixtureName } from "./edit-table-fixtures.js";
import { mulberry32 } from "./seeded-rng.js";
import { rowId } from "../cli/problem-rows.js";
import { sequencesOf } from "../lib/audio/sequence-of.js";
import { compClocks } from "../lib/audio/track-clock.js";
import { asComp, asRef, asSeq, asTrack, plus, type CompT, type SeqT } from "../lib/clock-types.js";
import { makeTau, resolveProject } from "../lib/doc-helpers.js";
import { probeOfRow, sameFinding } from "../lib/fst/finding-id.js";
import { placeOf } from "../lib/fst/finding-stamp.js";
import { buildFstEdits } from "../lib/fst/edits.js";
import { historyRows } from "../lib/fst/panel-rows.js";
import { rowNow } from "../lib/fst/row-cursor.js";
import { probKey } from "../lib/fst/row-list.js";
import type { FindingRow } from "../lib/fst/routes.js";
import { asSeqRefId, asTrackName, trackByName, type TrackName } from "../lib/id-types.js";
import { must } from "../lib/maps.js";
import { goTo, heard, placeAt, placeEntries, samePlace, type OneTimeline, type Place } from "../lib/place.js";
import { isSpacer, spacerSpec } from "../lib/spacer.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { DescriptDocument, ResolvedProject, Tau } from "../lib/types.js";

const rng = mulberry32(20261223);
/** A time with a fraction no clip edge has, so no sample sits on an edge. */
const some = (lo: number, hi: number): number => Math.round((lo + rng() * (hi - lo)) * 100) / 100 + 0.001;
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rng() * xs.length)];
const always = (law: string, check: () => void, times = 40): void =>
  it(law, () => {
    for (let i = 0; i < times; i++) check();
  });

const NAME: Record<string, TrackName> = { [HOST]: asTrackName("host"), [GUEST]: asTrackName("guest") };
const load = (doc: DescriptDocument, seq = SEQ): ResolvedProject => resolveProject(doc, { scope: { sequenceRefIds: [seq] } });
const compOf = (p: ResolvedProject, id = CUT) => must(p.compositions.find((c) => c.composition.id === id), id);
const somePlace = (ref = pick([HOST, GUEST]), lo = 0, hi = LENGTH): Place => {
  const a = some(lo, hi - 0.6);
  return { [NAME[ref]]: [asTrack(a), asTrack(a + some(0.2, 0.5))] };
};

// ─── what is heard, clip by clip ────────────────────────────────────────────

/** Which clip of a list plays at `t`, and what instant of its media. */
function playing(taus: readonly Tau[], t: number, struckTakesTime = false): { ref: string; t: number } | null {
  let at = 0;
  for (const { audioSegment: a, isBlocked } of taus) {
    const len = isBlocked && !struckTakesTime ? 0 : (a?.duration ?? 0) / (a?.speed || 1);
    if (t >= at && t < at + len) return a?.mediaRefId && !isBlocked ? { ref: a.mediaRefId, t: a.offset + (t - at) * (a.speed || 1) } : null;
    at += len;
  }
  return null;
}
/** Whether the composition plays an instant of the place at `t`. */
function playsPlace(doc: DescriptDocument, comp: string, place: Place, t: number): boolean {
  const mid = playing(clipsOf(doc, comp), t);
  if (!mid) return false;
  const seq = doc.mediaLibrary.mediaRefs.find((r) => r.id === mid.ref)?.audio?.trackSceneIds;
  const all = seq ? doc.sequenceScenes!.filter((s) => seq.includes(s.id)).map((s) => playing(s.timeline.superTau.taus, mid.t, true)) : [mid];
  return all.some((on) => on && placeEntries(place).some(([name, [a, b]]) => name === NAME[on.ref] && on.t >= a && on.t < b));
}

// ─── edits, at random, on the document ──────────────────────────────────────

/** Two pieces of a clip, cut at `at` seconds into it. */
function halves(t: Tau, at: number): Tau[] {
  const a = t.audioSegment!;
  return [{ ...t, audioSegment: { ...a, duration: at } }, { ...t, id: `${t.id}+`, audioSegment: { ...a, offset: a.offset + at, duration: a.duration - at } }] as Tau[];
}
const silence = (seconds: number): Tau => makeTau({ text: "\n", duration: seconds, gain: 0 });
/** Silence put into both tracks at `at` (a spread): everything after it is later on the sequence. The
 *  composition's clips keep what they played: one that runs over the point is that much longer. */
function spread(doc: DescriptDocument, at: number, by: number): void {
  for (const s of doc.sequenceScenes!) {
    let from = 0;
    s.timeline.superTau.taus = s.timeline.superTau.taus.flatMap((t) => {
      const len = t.audioSegment!.duration, here = at - from;
      from += len;
      if (here <= 0 || here >= len) return [t];
      if (!t.audioSegment!.mediaRefId) return [{ ...t, audioSegment: { ...t.audioSegment!, duration: len + by } }];
      const [l, r] = halves(t as Tau, here);
      return [l, silence(by), r];
    }) as typeof s.timeline.superTau.taus;
  }
  const sequences = doc.mediaLibrary.mediaRefs.filter((r) => r.audio?.trackSceneIds).map((r) => r.id as string);
  for (const c of doc.compositions) for (const { audioSegment: a } of c.timeline.superTau.taus) {
    if (!a?.mediaRefId || !sequences.includes(a.mediaRefId)) continue;
    if (a.offset >= at) Object.assign(a, { offset: a.offset + by });
    else if (a.offset + a.duration > at) a.duration += by;
  }
}
/** One to four lengths that make up `whole`. */
function pieces(whole: number): number[] {
  const at = [0, ...Array.from({ length: Math.floor(rng() * 4) }, () => rng() * whole).sort((a, b) => a - b), whole];
  return at.slice(1).map((b, i) => b - at[i]);
}
/** The clip at `i`, taken out between `from` and `to` seconds of its media. */
function cutOut(doc: DescriptDocument, i: number, from: number, to: number): void {
  const taus = clipsOf(doc), a = taus[i].audioSegment!;
  const [l, rest] = halves(taus[i], from - a.offset);
  taus.splice(i, 1, l, halves(rest, to - from)[1]);
}

/** The place, taken from the first half of the episode, and an edit that touches none of it. */
const ELSEWHERE: Record<string, (doc: DescriptDocument, place: Place) => void> = {
  "a spread before it": (d, p) => spread(d, some(0, placeEntries(p)[0][1][0] - 0.5), some(0.5, 2)),
  "a spread after it": (d) => spread(d, some(11, 12), 1),
  "a spread before it, its silence in several clips": (d, p) => {
    spread(d, some(0, placeEntries(p)[0][1][0] - 0.5), some(0.5, 2));
    for (const { timeline: { superTau } } of d.sequenceScenes!) superTau.taus = superTau.taus.flatMap((t) => (t.audioSegment!.mediaRefId ? [t] : (pieces(t.audioSegment!.duration).map(silence) as typeof superTau.taus)));
  },
  "a cut before it": (d) => cutOut(d, 0, 1.003, some(1.1, 2)),
  "a clip after it struck": (d) => void (clipsOf(d)[2].isBlocked = true),
  "a clip after it moved to the front": (d) => void clipsOf(d).unshift(...clipsOf(d).splice(3, 1)),
  "its own clip split": (d) => void clipsOf(d).splice(1, 1, ...halves(clipsOf(d)[1], 2.5)),
};

describe("a place on a timeline", () => {
  always("PROJECT: it is heard at an instant when a clip there plays an instant of it, and at no other", () => {
    const fixture = pick(["plain", "trackRef", "struck", "twins"] as const satisfies FixtureName[]);
    const doc = FIXTURES[fixture]();
    if (rng() < 0.5) spread(doc, some(1, 19), 1);
    if (rng() < 0.5) cutOut(doc, 2, 11.003, some(11.1, 12));
    const p = load(doc), clocks = compClocks(p, compOf(p)), place = somePlace();
    const on = heard(clocks, place);
    const wrong: number[] = [];
    for (let t = 0.0005; t < LENGTH + 2; t += 0.0501) if (on.some((s) => t >= s.start && t < s.end) !== playsPlace(doc, CUT, place, t)) wrong.push(t);
    expect(wrong, `${fixture}: ${JSON.stringify(place)}`).toEqual([]);
  });

  always("LOCATE undoes PROJECT: what is played where a place is heard is that place, or the part of it left", () => {
    const doc = FIXTURES[pick(["plain", "trackRef", "struck"] as const)]();
    if (rng() < 0.5) spread(doc, some(1, 19), 1);
    const p = load(doc);
    const check = <Out extends SeqT | CompT>(clocks: OneTimeline<Out>): void => {
      const place = somePlace(), [[name, [a, b]]] = placeEntries(place);
      const on = heard(clocks, place), back = on.map((s) => placeAt(clocks, s.start, s.end)?.[name]);
      for (const at of back) expect(at && at[0] >= a - 1e-6 && at[1] <= b + 1e-6, `${JSON.stringify(place)} came back ${JSON.stringify(back)}`).toBe(true);
      if (on.length === 1 && on[0].end - on[0].start > b - a - 1e-6) expect(samePlace({ [name]: must(back[0], "back") }, place)).toBe(true);
    };
    check(sequencesOf(p).clocks(asSeqRefId(SEQ)));
    check(compClocks(p, compOf(p)));
  });

  always("SAME is not moved by an edit elsewhere: a place found again on the new timeline is the one it was", () => {
    const [edit, change] = pick(Object.entries(ELSEWHERE));
    const doc = FIXTURES.plain(), before = load(structuredClone(doc)), place = somePlace(GUEST, 5.3, 9.5);
    change(doc, place);
    const after = load(doc), was = goTo(compClocks(before, compOf(before)), place), clocks = compClocks(after, compOf(after));
    const on = heard(clocks, place);
    expect([edit, was !== null, on.length]).toEqual([edit, true, 1]);
    expect(samePlace(placeAt(clocks, on[0].start, on[0].end), place), edit).toBe(true);
  });

  it("STRUCK or CUT, a place is not heard; un-struck, it is heard where it was", () => {
    const place: Place = { [NAME[GUEST]]: [asTrack(6), asTrack(6.5)] };
    const on = (change: (d: DescriptDocument) => void) => {
      const doc = FIXTURES.plain();
      change(doc);
      const p = load(doc);
      return heard(compClocks(p, compOf(p)), place);
    };
    const whole = on(() => {});
    expect(whole).toEqual([{ start: 6, end: 6.5 }]);
    expect(on((d) => void (clipsOf(d)[1].isBlocked = true))).toEqual([]);
    expect(on((d) => cutOut(d, 1, 5.5, 7))).toEqual([]);
    expect(on((d) => silenceInPlace(d, `${SEQ}-guest`, 5.5, 7))).toEqual([]);
    expect(on((d) => { clipsOf(d)[1].isBlocked = true; clipsOf(d)[1].isBlocked = false; })).toEqual(whole);
  });

  always("SILENCED on its track and restored, all of it or a part from either edge, it is heard where it was, however many clips the silence is", () => {
    const start = load(FIXTURES.plain()), place = somePlace(GUEST, 5.3, 9.5), [a, b] = placeEntries(place)[0][1];
    const track = trackByName(NAME[GUEST]), on = (p: ResolvedProject) => heard(compClocks(p, compOf(p)), place);
    const gone = applyEdits(start, buildFstEdits(start, { op: "redact", clock: "track", track, s0: a, s1: b }));
    expect(on(gone)).toEqual([]);
    const { taus } = must(gone.tracks.find((t) => t.mediaRef.id === GUEST), "the guest").scene.timeline.superTau;
    const gap = must(taus.find((t) => isSpacer(t.audioSegment)), "the silence");
    const run = applyEdits(gone, [{ type: "replaceTau", tauId: gap.id, newTaus: pieces(b - a).map((d) => spacerSpec(d)) }]);
    expect(on(run)).toEqual([]);
    // sound for it, or a shorter silence, changes the sequence's words or where they are: a rebuild is owed
    for (const newTaus of [[{ mediaRefId: GUEST, offset: asRef(a), duration: b - a }], [spacerSpec((b - a) / 2)], []]) {
      expect(() => applyEdits(gone, [{ type: "replaceTau", tauId: gap.id, newTaus }])).toThrow(/no rebuildSequenceAlignment/);
    }
    // the fixture's track plays its recording second for second, so the span is the same on the sequence
    const from = asSeq(a), to = asSeq(b), part = (b - a) * (0.2 + 0.6 * rng());
    const [s0, s1] = pick([[from, to], [from, plus(from, part)], [plus(to, -part), to]] as const);
    const [back, ...more] = on(applyEdits(run, buildFstEdits(run, { op: "restore", track, s0, s1 })));
    expect(more).toEqual([]);
    expect([back.start, back.end].map((t) => t.toFixed(4))).toEqual([s0, s1].map((t) => t.toFixed(4)));
  });

  it("not heard, it is shown at what is left next to it; nothing near it left, nowhere", () => {
    const at = (from: number, to: number) => {
      const doc = FIXTURES.plain();
      cutOut(doc, 1, from, to);
      const p = load(doc);
      return goTo(compClocks(p, compOf(p)), { [NAME[GUEST]]: [asTrack(7), asTrack(7.5)] });
    };
    expect(at(6.5, 8)).toEqual({ start: 6.5, end: 6.5 });
    const doc = FIXTURES.plain();
    clipsOf(doc).splice(0, 3);
    const p = load(doc); // plays 15–20 s only
    expect(goTo(compClocks(p, compOf(p)), { [NAME[GUEST]]: [asTrack(7), asTrack(7.5)] })).toBeNull();
  });

  it("played twice it is heard twice, and in each twin's composition where that one plays it", () => {
    const doc = FIXTURES.plain(), place: Place = { [NAME[GUEST]]: [asTrack(6), asTrack(6.5)] };
    clipsOf(doc).push({ ...structuredClone(clipsOf(doc)[1]), id: "again" });
    const p = load(doc);
    expect(heard(compClocks(p, compOf(p)), place)).toEqual([{ start: 6, end: 6.5 }, { start: 19, end: 19.5 }]);
    const both = FIXTURES.twins();
    clipsOf(both, "twin-cut").shift();
    const unscoped = resolveProject(both); // `sceneClocks` refuses this; a composition says which twin it plays
    expect([CUT, "twin-cut"].map((c) => heard(compClocks(unscoped, compOf(unscoped, c)), place))).toEqual([[{ start: 6, end: 6.5 }], [{ start: 1, end: 1.5 }]]);
  });
});

describe("a finding's row", () => {
  it("History has a time for one in a composition of the bare recordings, though no clip there cites a sequence", () => {
    const p = load(FIXTURES.trackRef()), comp = compOf(p);
    const ignores = [{ rule: "tau-filler" as const, speaker: "guest", s0: asRef(6), s1: asRef(6.4), comp: CUT }];
    expect(historyRows({ project: p, comp, compName: CUT, log: [], ignores, revertPlan: () => ({ ok: true, edits: [] }) })[0].compTime).toBe(6);
  });

  /** A row about the mix from `s0` to `s1`, as `/lint` sends it. */
  const row = (p: ResolvedProject, s0: number, s1: number, more: object = {}): FindingRow =>
    ({ rule: "tau-suspect-seam", message: "seam", speaker: "both", spanClock: "seq", srcStart: s0, srcEnd: s1, compTime: asComp(s0), raw: placeOf(sequencesOf(p), "tau-suspect-seam", { srcStart: s0, srcEnd: s1 }), ...more }) as FindingRow;

  always("is the same row after a spread upstream: to the cursor, the hidden set, a dismissal, and `descript problems`", () => {
    const doc = FIXTURES.plain(), before = load(structuredClone(doc)), at = some(6, 18), len = some(0.2, 0.5), by = some(0.5, 2);
    spread(doc, some(1, 5), by);
    const was = row(before, at, at + len), now = row(load(doc), at + by, at + by + len), other = row(load(doc), at, at + len);
    expect(rowNow([other, now], was)).toBe(now);
    expect([rowId(now), rowId(other) === rowId(was)]).toEqual([rowId(was), false]);
    const [n, w, o] = [now, was, other].map((r) => must(probeOfRow({ ...r, raw: r.raw }), "a finding"));
    expect([sameFinding(n, w), sameFinding(o, w)]).toEqual([true, false]);
    expect([probKey(now), probKey(other) === probKey(was)]).toEqual([probKey(was), false]);
  });

  it("is the same row in the resolved log as it was open", () => {
    const p = load(FIXTURES.plain()), open = row(p, 6, 6.4), done = { ...open, resolved: true, compTime: null } as FindingRow;
    expect(rowId(done)).toBe(rowId(open));
  });
});

