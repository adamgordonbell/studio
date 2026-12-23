/**
 * place-laws-episodes.test.ts — the laws of test/place-laws.test.ts on whole episodes: the findings the
 * lint has there without audio, and a stretch of every clip of every composition (which is what any
 * finding, log row or dismissal about that clip holds).
 */
import { describe, expect, it } from "vitest";
import { episode } from "./exact-fixtures.js";
import { rowId } from "../cli/problem-rows.js";
import { compClocks, sceneClocks } from "../lib/audio/track-clock.js";
import { asSeq, plus, type SeqT } from "../lib/clock-types.js";
import { compSegs, outEnd, srcOf, type TrackSeg } from "../lib/coordinate-clock.js";
import { probeOfRow, sameFinding, stamped } from "../lib/fst/finding-id.js";
import { stampRaw } from "../lib/fst/finding-stamp.js";
import type { FindingRow } from "../lib/fst/routes.js";
import type { TrackName } from "../lib/id-types.js";
import { runLint } from "../lib/lint/index.js";
import { goTo, heard, MATCH_EPS, placeAt, placeEntries, type Clocks, type Place } from "../lib/place.js";
import type { ResolvedProject } from "../lib/types.js";

/** The clocks as they are after `by` seconds of silence are put into every track at `at`. */
const spreadClocks = (clocks: Map<TrackName, TrackSeg[]>, at: SeqT, by: number): Map<TrackName, TrackSeg[]> =>
  new Map([...clocks].map(([name, segs]) => [name, segs.flatMap((s) => {
    if (s.outStart >= at) return [{ ...s, outStart: plus(s.outStart, by) }];
    return outEnd(s) <= at ? [s] : [{ ...s, srcEnd: srcOf(s, at) }, { ...s, outStart: plus(at, by), srcStart: srcOf(s, at) }];
  })]));

/** A stretch in the middle of each clip that plays a sequence, on the sequence's clock. */
const stretches = (p: ResolvedProject): { comp: ResolvedProject["compositions"][number]; seq: string; s0: SeqT; s1: SeqT; at: number }[] =>
  p.compositions.flatMap((comp) =>
    compSegs(comp.taus).flatMap((s) => {
      const len = s.srcEnd - s.srcStart, s0 = asSeq(s.srcStart + len * 0.3), s1 = asSeq(s.srcStart + len * 0.7);
      return p.sequences.some((q) => q.mediaRef.id === s.refId) && len > 0.3 ? [{ comp, seq: s.refId, s0, s1, at: s.outStart + (len * 0.3) / s.speed }] : [];
    }));

/** What of a place comes back from where a timeline plays it is inside it. */
const strayed = (place: Place, back: Place | undefined): string[] =>
  placeEntries(back ?? {}).flatMap(([name, [a, b]]) => (place[name] && (a < place[name][0] - MATCH_EPS || b > place[name][1] + MATCH_EPS) ? [`${name} ${a}-${b} is not in ${place[name]}`] : []));

describe.each(["ui-edit", "112", "116", "120-full"])("episode %s", (name) => {
  it("a stretch of any clip is heard at that clip, and what is played there is that stretch", async () => {
    const p = await episode(name), all = sceneClocks(p), wrong: string[] = [];
    const on = new Map(p.compositions.map((c) => [c, compClocks(p, c)]));
    let placed = 0;
    for (const { comp, seq, s0, s1, at } of stretches(p)) {
      // the tracks of the sequence this clip plays: a second sequence plays other tape at the same seconds
      const tracks = new Set(p.sequences.find((q) => q.mediaRef.id === seq)?.tracks.map((t) => p.tracks.indexOf(t)));
      const mine: Clocks<SeqT> = new Map([...all].filter((_, i) => tracks.has(i)));
      const place = placeAt(mine, s0, s1), clocks = on.get(comp);
      if (!place || !clocks) continue; // nobody is on a microphone there
      placed++;
      const spans = heard(clocks, place);
      if (!spans.some((s) => s.start >= at - MATCH_EPS && s.start <= at + (s1 - s0) + MATCH_EPS)) wrong.push(`${comp.composition.name} ${s0}-${s1}: not heard at ${at}`);
      for (const [track, stretch] of placeEntries(place)) {
        const only = { [track]: stretch };
        for (const s of heard(clocks, only)) wrong.push(...strayed(only, placeAt(clocks, s.start, s.end)).map((w) => `${comp.composition.name}: ${w}`));
      }
    }
    expect(placed).toBeGreaterThan(5);
    expect(wrong.slice(0, 5)).toEqual([]);
  });

  it("each of the lint's findings is itself after a spread upstream of it, and goes to one spot", async () => {
    const p = await episode(name), clocks = sceneClocks(p), issues = [...runLint(p.doc, undefined, { project: p }).issuesByRule.values()].flat();
    const wrong: string[] = [];
    let n = 0;
    for (const i of issues) {
      const d = stamped(i);
      if (d.spanClock !== "seq" || d.srcStart == null || d.srcEnd == null) continue;
      const rowOn = (on: Map<TrackName, TrackSeg[]>, by: number): FindingRow => {
        const data = { ...d, srcStart: plus(asSeq(d.srcStart ?? 0), by), srcEnd: plus(asSeq(d.srcEnd ?? 0), by) };
        stampRaw(data, on);
        return { ...data, rule: i.rule, message: i.message } as unknown as FindingRow;
      };
      const cut = plus(asSeq(d.srcStart), -1);
      const was = rowOn(clocks, 0), now = rowOn(spreadClocks(clocks, cut, 7), 7);
      if (!was.raw) continue;
      n++;
      const [a, b] = [was, now].map((r) => probeOfRow({ ...r, raw: r.raw }));
      if (!a || !b || !sameFinding(a, b)) wrong.push(`${i.rule} at ${d.srcStart}: another finding`);
      if (rowId(was) !== rowId(now)) wrong.push(`${i.rule} at ${d.srcStart}: another id`);
      if (!goTo(clocks, was.raw)) wrong.push(`${i.rule} at ${d.srcStart}: nowhere`);
    }
    if (name === "112" || name === "116") expect(n).toBeGreaterThan(5);
    expect(wrong.slice(0, 5)).toEqual([]);
  });
});
