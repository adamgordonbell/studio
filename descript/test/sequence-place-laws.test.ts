/**
 * sequence-place-laws.test.ts — what is true of a place in a document of two sequences (audio/sequence-of.ts):
 * the interview, and the narration, each with a clock of its own. The laws of one sequence are in
 * place-laws.test.ts.
 *
 * The composition is made at random from the same seconds of both, and either sequence gets silence put into
 * its tracks, so its clock is neither the other's nor its recordings'.
 */
import { describe, expect, it } from "vitest";
import { episode } from "./exact-fixtures.js";
import { CUT, LENGTH, NARRATION, SEQ, clipsOf, narrated } from "./edit-table-fixtures.js";
import { mulberry32 } from "./seeded-rng.js";
import { sequencesOf, type TimeHint } from "../lib/audio/sequence-of.js";
import { compClocks } from "../lib/audio/track-clock.js";
import { asComp, asRef, asSeq, plus, type SeqT } from "../lib/clock-types.js";
import { compSegs } from "../lib/coordinate-clock.js";
import { makeTau, resolveProject, sequenceLabel } from "../lib/doc-helpers.js";
import { asSeqRefId } from "../lib/id-types.js";
import { atComp, atSeq, findingText, rowKey, type FindingTime } from "../lib/lint/finding-time.js";
import { compClip, compositionSubject, type Subject } from "../lib/lint/subject.js";
import type { Issue } from "../lib/lint/types.js";
import { sameFinding, stamped } from "../lib/fst/finding-id.js";
import { placeOf, probeOf, stampFindings } from "../lib/fst/finding-stamp.js";
import { dismissalsOf, ignoredIn } from "../lib/fst/ignores.js";
import { historyRows } from "../lib/fst/panel-rows.js";
import { plannedGapOf } from "../lib/fst/silence-row.js";
import type { SilenceItem } from "../lib/audio/silence-plan.js";
import { goTo, MATCH_EPS } from "../lib/place.js";
import type { ResolvedProject, Tau } from "../lib/types.js";

const rng = mulberry32(20261224);
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rng() * xs.length)];
const TRACKS: Record<string, string[]> = { [SEQ]: ["host", "guest"], [NARRATION]: ["narrator"] };
const RULE = "tau-suspect-sliver";

/** Two sequences and a composition of 3 to 8 clips from either, each of one stretch no other clip plays. */
function some(): ResolvedProject {
  const doc = narrated();
  const [model] = clipsOf(doc);
  const at: Record<string, number> = { [SEQ]: rng(), [NARRATION]: rng() };
  const clips: Tau[] = [];
  for (let i = 0, n = 3 + Math.floor(rng() * 6); i < n; i++) {
    const ref = pick([SEQ, NARRATION]), duration = 0.5 + rng() * 1.5;
    clips.push({ ...structuredClone(model), id: `c${i}`, audioSegment: { ...model.audioSegment!, mediaRefId: ref, offset: asRef(at[ref]), duration } } as Tau);
    if (rng() < 0.3) clips.push({ ...makeTau({ text: "\n", duration: rng(), gain: 0 }), id: `s${i}` });
    at[ref] += duration + rng() * 0.3;
  }
  clips.sort(() => rng() - 0.5);
  clipsOf(doc).splice(0, Infinity, ...clips);
  // silence at the front of one of them: its times are later than its recordings', and than the other's
  const late = pick(Object.keys(TRACKS)), by = rng() * 3;
  for (const s of doc.sequenceScenes!) if (s.id.startsWith(`${late}-`) && (late !== SEQ || !s.id.startsWith(NARRATION))) {
    const [t] = s.timeline.superTau.taus;
    s.timeline.superTau.taus = [{ ...makeTau({ text: "\n", duration: by, gain: 0 }), id: `${s.id}-lead` }, { ...t, audioSegment: { ...t.audioSegment!, duration: LENGTH - by } }] as typeof s.timeline.superTau.taus;
  }
  return resolveProject(doc);
}
/** The middle of each clip that plays a sequence, as a finding about it has it: `ref` for the test to compare. */
const findings = (p: ResolvedProject, comp = p.compositions[0]): { ref: string; hint: TimeHint; srcStart: SeqT; srcEnd: SeqT; at: number; until: number }[] =>
  compSegs(comp.taus).flatMap((s) => {
    const len = s.srcEnd - s.srcStart;
    if (len < 0.3 || !p.sequences.some((q) => q.mediaRef.id === s.refId)) return [];
    const at = s.outStart + (len * 0.3) / s.speed;
    return [{ ref: s.refId, hint: { compositionId: comp.composition.id, compTime: at }, srcStart: asSeq(s.srcStart + len * 0.3), srcEnd: asSeq(s.srcStart + len * 0.7), at, until: at + (len * 0.4) / s.speed }];
  });
const always = (law: string, check: () => void, times = 60): void =>
  it(law, () => {
    for (let i = 0; i < times; i++) check();
  });

describe("a time on one of two sequences", () => {
  always("has a place on that sequence's tracks and no other's, by whichever hint", () => {
    const p = some(), on = sequencesOf(p);
    for (const { ref, hint, ...span } of findings(p)) {
      for (const h of [hint, { refId: ref }, { speaker: TRACKS[ref][0] }]) {
        const names = Object.keys(placeOf(on, RULE, { ...h, ...span }) ?? {});
        expect(names.filter((n) => !TRACKS[ref].includes(n)), JSON.stringify(h)).toEqual([]);
      }
    }
  });

  always("is gone to where its own clip plays it", () => {
    const p = some(), on = sequencesOf(p), clocks = compClocks(p, p.compositions[0]);
    for (const { hint, at, until, ...span } of findings(p)) {
      const place = placeOf(on, RULE, { ...hint, ...span }), start = place && goTo(clocks, place)?.start;
      if (place) expect([at, start, until], "it can start in the silence at the front").toEqual([at, start, until].map(Number).sort((a, b) => a - b).map((t) => expect.closeTo(t, 2)));
    }
  });

  always("is never the same finding as one at those seconds on the other", () => {
    const p = some(), on = sequencesOf(p), srcStart = 4 + rng() * 10, srcEnd = srcStart + 0.3;
    const run: [number, number] = [srcStart - 0.1, srcEnd + 0.1];
    for (const words of [{}, { run }]) {
      const [a, b] = [SEQ, NARRATION].map((refId) => probeOf(on, "tau-silence", { refId, srcStart, srcEnd, ...words }));
      expect([sameFinding(a, b), sameFinding(b, a), sameFinding(a, a), sameFinding(b, b)]).toEqual([false, false, true, true]);
      expect(sameFinding({ ...a, rule: "tau-suspect-gap" }, { ...a, rule: "tau-suspect-gap" })).toBe(true);
    }
  });
});

describe("the interview and the narration, at the same seconds", () => {
  const p = resolveProject(narrated());
  const gap = (refId: string, srcStart = 6, srcEnd = 6.5) => ({ refId, srcStart, srcEnd }) as SilenceItem;

  it("a gap dismissed on one is still trimmed on the other", () => {
    const [mine, other] = [gap(NARRATION), gap(SEQ)];
    const stored = [{ rule: "tau-silence" as const, s0: asRef(6), s1: asRef(6.5), raw: placeOf(sequencesOf(p), "tau-silence", mine) }];
    const ignored = ignoredIn(p, "tau-silence", stored);
    expect([ignored(mine), ignored(other)]).toEqual([true, false]);
  });

  it("the Trim button on the narration's gap does not cut the interview's", () => {
    const items = [gap(SEQ), gap(NARRATION)];
    for (const it of items) expect(plannedGapOf(p, items, { s0: 6, s1: 6.5, raw: placeOf(sequencesOf(p), "tau-silence", it) })).toBe(it);
  });

  it("a sliver dismissed on the narration is stored on the narrator's track alone, without the hint", () => {
    const [d] = dismissalsOf(p, [{ rule: RULE, s0: asRef(6), s1: asRef(6.2), refId: NARRATION, text: "t" }], CUT);
    expect(d).toEqual({ rule: RULE, s0: 6, s1: 6.2, text: "t", comp: CUT, raw: { narrator: [expect.closeTo(6, 1), expect.closeTo(6.2, 1)] } });
    // History goes to the narration's clip, not to the interview's words at those seconds, which play first
    const comp = p.compositions[0], play = historyRows({ project: p, comp, compName: CUT, log: [], ignores: [d], revertPlan: () => ({ ok: true, edits: [] }) })[0].compTime;
    expect(compSegs(comp.taus).filter((s) => play !== null && play >= s.outStart && play < s.outStart + 5).map((s) => s.refId)).toEqual([NARRATION]);
  });

  it("a finding is stamped on the sequence it is about, and says which one its time is on", () => {
    const at = (subject: Subject, at: FindingTime): Issue => ({ rule: "tau-suspect-seam", severity: "warn", message: "m", fixable: false, subject, at, data: { srcStart: 6, srcEnd: 6.5, spanClock: "seq" } }) as unknown as Issue;
    const comp = p.compositions[0], plays = (ref: string) => compSegs(comp.taus).find((s) => s.refId === ref)!, clip = (ref: string) => comp.taus.find((t) => t.audioSegment?.mediaRefId === ref)!.id;
    for (const [ref, name] of [[SEQ, "host"], [NARRATION, "narrator"]] as const) {
      const all = [at({ is: "sequence", id: asSeqRefId(ref) }, atSeq(asSeq(6))), at(compClip(clip(ref), comp.composition.id), atComp(asComp(0))), at(compositionSubject(comp.composition.id), atComp(plus(plays(ref).outStart, 0.1)))];
      stampFindings(all, p);
      for (const i of all) expect(Object.keys(stamped(i).raw ?? {}), JSON.stringify(i.subject)).toContain(name);
      for (const i of all) expect(Object.keys(stamped(i).raw ?? {}).every((n) => TRACKS[ref].includes(n))).toBe(true);
      const label = sequenceLabel(p.sequences.find((q) => q.mediaRef.id === ref)!);
      expect(label).not.toBe("");
      expect(findingText(all[0])).toBe(`seq 0:06 in "${label}": m`);
      expect(rowKey({ rule: "tau-suspect-seam", message: "", said: "m", at: all[0].at }), "a row remembered before is still found").toBe("tau-suspect-seam|0:06: m");
    }
  });

  it("an overdub's time has no place on anybody's track", () => {
    expect(placeOf(sequencesOf(p), RULE, { refId: "music", srcStart: 1, srcEnd: 2 })).toBeUndefined();
  });
});

it("the narration of an episode is gone to in the narration (112's draft2)", async () => {
  const p = await episode("112"), on = sequencesOf(p), comp = p.compositions.find((c) => c.composition.name === "draft2")!;
  const clocks = compClocks(p, comp), wrong: string[] = [];
  const all = findings(p, comp);
  expect(new Set(all.map((f) => f.ref)).size).toBe(2);
  for (const { hint, ref, srcStart, srcEnd } of all) {
    const start = goTo(clocks, placeOf(on, RULE, { ...hint, srcStart, srcEnd }))?.start;
    // tape the draft plays twice is gone to where it plays first: the same tape, of the same sequence
    const seg = compSegs(comp.taus).find((s) => start !== undefined && start >= s.outStart - MATCH_EPS && start < s.outStart + (s.srcEnd - s.srcStart) / s.speed);
    if (seg?.refId !== ref) wrong.push(`${ref} ${srcStart}`);
  }
  expect(wrong).toEqual([]);
});
