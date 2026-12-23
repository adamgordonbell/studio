/**
 * crosstalk-turn-shape.test.ts — the turn-based crosstalk/continuer split and the spread
 * batch's turn-consistent direction (2026-12-03).
 *
 *   - classifyTurn: the four features → floor-switch (takeover / both-continue /
 *     finishing-speaker) | yield | interjection, at the analysis thresholds.
 *   - the rule on synthetic tracks: a one-word turn start ("Now okay so the paper…") is
 *     crosstalk, not a continuer; a two-word interjection the holder talks over is a
 *     continuer; a yield is crosstalk; a finishing speaker is a floor switch.
 *   - selectSpread: the turn-consistent direction goes first even when dearer; the
 *     other direction only as a recorded fallback; interjections never spread; the cost
 *     cap is opt-in and never swaps to the cheaper wrong-speaker direction.
 *   - remove-continuers' isTurnBurst: a burst that starts or ends a real turn is kept.
 *
 * Synthetic project as in crosstalk-tight-seam-sequences.test.ts: resolveProject mocked,
 * identity track clocks, no .labels (the spread planner runs label-free).
 */

import { describe, it, expect, vi } from "vitest";
import type { ResolvedProject, Tau, DescriptDocument } from "../lib/types.js";
import type { TrackEnergy } from "../lib/audio/resolve-energy.js";
import { trackWords } from "../lib/audio/resolve-energy.js";
import { isIgnored } from "../lib/fst/ignores.js";
import type { RawSpans } from "../lib/fst/finding-id.js";
import { asSeq, asTrack } from "../lib/clock-types.js";
import { classifyTurn, turnRowClass } from "../lib/lint/rules/tau-crosstalk.js";
import { turnDirection } from "../lib/turn-direction.js";
import { selectSpread, type CrosstalkData } from "../lib/spread-crosstalk-edits.js";
import { isTurnBurst } from "../lib/remove-continuers.js";
import { asTrackName } from "../lib/id-types";
import { runRule } from "../lib/lint/inputs.js";
import { onlyAsked, runLint } from "../lib/lint/index.js";

describe("classifyTurn — thresholds", () => {
  const f = (o: Partial<Parameters<typeof classifyTurn>[0]>) =>
    classifyTurn({ lead: 0, iExt: 0, holderPause: null, holderVoicedDuringExt: 0, ...o });

  it("interloper keeps talking ≥0.7s past the overlap and the holder gives way ⇒ takeover", () => {
    expect(f({ iExt: 5.6, holderPause: 0 })).toEqual({ turn: "floor-switch", sub: "takeover" });
    // holder never pauses but is barely voiced during the extension: still gave way
    expect(f({ iExt: 2, holderPause: null, holderVoicedDuringExt: 0.2 })).toEqual({ turn: "floor-switch", sub: "takeover" });
  });

  it("both keep talking ⇒ both-continue", () => {
    expect(f({ iExt: 2, holderPause: 3, holderVoicedDuringExt: 1.5 })).toEqual({ turn: "floor-switch", sub: "both-continue" });
  });

  it("0.7s is the takeover boundary", () => {
    expect(f({ iExt: 0.69, holderPause: null }).turn).toBe("interjection");
    expect(f({ iExt: 0.7, holderPause: 0 }).turn).toBe("floor-switch");
  });

  it("run started ≥1s before the overlap ⇒ finishing-speaker (outgoing speaker)", () => {
    expect(f({ lead: 1.2, iExt: 0.3, holderPause: 1.3 })).toEqual({ turn: "floor-switch", sub: "finishing-speaker" });
    expect(f({ lead: 0.99, iExt: 0.3, holderPause: 1.3 }).turn).toBe("interjection");
  });

  it("holder pauses ≥0.4s within 0.6s of the overlap end ⇒ yield", () => {
    expect(f({ holderPause: 0.0 })).toEqual({ turn: "yield" });
    expect(f({ holderPause: 0.59 })).toEqual({ turn: "yield" });
    expect(f({ holderPause: 0.6 }).turn).toBe("interjection");
  });

  it("holder talks straight on ⇒ interjection ⇒ continuer row; everything else ⇒ crosstalk row", () => {
    expect(f({ holderPause: 3.4 })).toEqual({ turn: "interjection" });
    expect(turnRowClass("interjection")).toBe("continuer");
    expect(turnRowClass("yield")).toBe("crosstalk");
    expect(turnRowClass("floor-switch")).toBe("crosstalk");
  });

  it("direction: holder first, interloper moved — reversed for finishing-speaker", () => {
    expect(turnDirection("takeover", "don", "adam")).toEqual({ first: "don", second: "adam" });
    expect(turnDirection(undefined, "don", "adam")).toEqual({ first: "don", second: "adam" }); // yield
    expect(turnDirection("both-continue", "don", "adam")).toEqual({ first: "don", second: "adam" });
    expect(turnDirection("finishing-speaker", "don", "adam")).toEqual({ first: "adam", second: "don" });
  });
});

// ─── the rule on synthetic tracks ─────────────────────────────────────────────

const HZ = 100;
const LEN = 50;
const QUIET = 0.0001; // −80 dB
const LOUD = 0.3;

// hh = the holder in A–C; ii = the one coming in. One word per 0.5s inside each span.
const SPANS: Record<string, [number, number][]> = {
  hh: [
    [2, 5.6], // A: holder stops right after ii starts
    [12, 18], // B: holder talks straight through ii's "w w"
    [22, 25.0], // C: holder stops as ii's one word lands
    [32.6, 37], // D: hh comes in early on ii's finishing sentence
    [41, 43], // E: "pick it up now" — ii says the same words at the same time
    [45.2, 49.5], // F: hh talks straight through ii's "yeah"
  ],
  ii: [
    [5.2, 5.6], // A: "Now" …
    [6.0, 9], //    … "okay so the paper has" (0.4s later — same turn)
    [14.0, 14.9], // B: a two-word interjection
    [24.6, 25.0], // C: one word in the holder's pause
    [30, 31.8], // D: ii's sentence (0.2s hiccup keeps it one run) …
    [32.0, 33.0], //  … still finishing as hh comes in
    [41.05, 42.6], // E: the doubled words
    [43.6, 45.0], // F: ii "…so that's right." ends 45.0 …
    [45.6, 45.9], //    … then "yeah" 0.6s later, under hh
  ],
};
const wordsOf = (spans: [number, number][]) => {
  const out: { t: number; e: number }[] = [];
  for (const [a, b] of spans) for (let t = a; t < b - 1e-9; t += 0.5) out.push({ t, e: Math.min(b, t + 0.45) });
  return out.sort((x, y) => x.t - y.t);
};
const SPK: Record<string, string> = { sH: "hh", sI: "ii" };
const mkTrack = (ref: string, speakerId: string): ResolvedProject["tracks"][number] =>
  ({
    scene: { id: `scene-${ref}`, name: ref, timeline: { superTau: { taus: [{ id: `st-${ref}`, audioSegment: { mediaRefId: ref, offset: 0, duration: LEN } }] } } },
    mediaRef: { id: ref, name: ref },
    formattedWords: wordsOf(SPANS[SPK[speakerId]]).map((w) => ({ bare: "w", startTime: w.t, endTime: w.e, speaker: { speakerId } })),
  }) as unknown as ResolvedProject["tracks"][number];
const hT = mkTrack("srcH", "sH");
const iT = mkTrack("srcI", "sI");
const PROJECT = {
  tracks: [hT, iT],
  sequences: [{ mediaRef: { id: "SEQ" }, tracks: [hT, iT] }],
  voiceMap: { byId: new Map([["sH", "hh"], ["sI", "ii"]]) },
  compositions: [],
  mediaRefById: new Map(),
  sequenceWordsById: new Map(),
} as unknown as ResolvedProject;

vi.mock("../lib/doc-helpers.js", async (orig) => ({
  ...(await orig<typeof import("../lib/doc-helpers.js")>()),
  resolveProject: () => PROJECT,
}));
const { tauCrosstalkRule } = await import("../lib/lint/rules/tau-crosstalk.js");

function energy(name: string, SPANS_: Record<string, [number, number][]> = SPANS): TrackEnergy {
  const rms = new Float64Array(LEN * HZ).fill(QUIET);
  for (const [a, b] of SPANS_[name]) for (let i = Math.round(a * HZ); i < Math.round(b * HZ); i++) rms[i] = LOUD;
  // each track says its own words, except E where both say "pick it up now"
  const E = ["pick", "it", "up", "now"];
  const words = wordsOf(SPANS_[name]).map((w, k) => ({ ...w, w: w.t >= 41 && w.t < 43 ? E[Math.floor((w.t - 41) / 0.5 + 1e-6)] : `${name}${k}` }));
  return { speakerId: name, name: asTrackName(name), rms, hz: HZ, threshold: 0.01, words: trackWords(words) };
}
const clip = (offset: number, duration: number): Tau =>
  ({ id: `SEQ@${offset}`, audioSegment: { mediaRefId: "SEQ", offset, duration } }) as unknown as Tau;
const DOC = { compositions: [{ name: "c", timeline: { superTau: { taus: [clip(0, 10), clip(10, 10), clip(20, 10), clip(30, 10), clip(40, 10)] } } }] } as unknown as DescriptDocument;
const tracks = [energy("hh"), energy("ii")];

type Row = { rule: string; t: number; data: CrosstalkData & { category: string; turn: string; turnSub?: string; runWords: number } };
const rows = (): Row[] =>
  runRule(tauCrosstalkRule, DOC, { tracks })
    .map((i) => ({ rule: i.rule, t: (i.data as { srcStart: number }).srcStart, data: i.data as Row["data"] }))
    .sort((a, b) => a.t - b.t);
const at = (t: number) => rows().find((r) => Math.abs(r.t - t) < 0.3)!;

describe("tau-crosstalk — turn-based classes on synthetic tracks", () => {
  it("A: a one-word turn start ('Now' + the rest of the turn) is crosstalk/takeover, not a continuer", () => {
    const r = at(5.2);
    expect(r.data.runWords).toBe(1); // the old word-count rule made this a continuer
    expect(r.data.category).toBe("crosstalk");
    expect(r.data.turn).toBe("floor-switch");
    expect(r.data.turnSub).toBe("takeover");
    expect(r.data.holder).toBe("hh");
    expect(r.data.interloper).toBe("ii");
  });

  it("B: a two-word interjection the holder talks straight over is a continuer", () => {
    const r = at(14.0);
    expect(r.data.runWords).toBe(2); // the old rule made this crosstalk (≥2 words)
    expect(r.data.category).toBe("continuer");
    expect(r.data.turn).toBe("interjection");
  });

  it("C: a word landing as the holder stops is a yield ⇒ crosstalk", () => {
    const r = at(24.6);
    expect(r.data.category).toBe("crosstalk");
    expect(r.data.turn).toBe("yield");
  });

  it("D: the outgoing speaker finishing while the other came in early is finishing-speaker; its spread direction reverses", () => {
    const r = at(32.6);
    expect(r.data.category).toBe("crosstalk");
    expect(r.data.turn).toBe("floor-switch");
    expect(r.data.turnSub).toBe("finishing-speaker");
    // rule labels: the incoming hh has more word-mass, so it's the "holder"
    expect(r.data.holder).toBe("hh");
    const sel = selectSpread(r.data);
    expect(sel.logical).toEqual({ first: "ii", second: "hh" }); // ii finishes first; hh waits
  });

  it("E: the same words on both tracks at once are flagged doubled, and the batch won't spread them", () => {
    const r = at(41.05);
    expect(r.data.doubled).toBe(true);
    expect(selectSpread(r.data).skipKind).toBe("doubled");
    // the others are not doubled (each track's own words)
    for (const t of [5.2, 24.6, 32.6]) expect(at(t).data.doubled).toBeUndefined();
  });

  it("F: a 'yeah' 0.6s after the interloper's own sentence ended is an interjection, not its finish (run gap 0.3s, not the 0.7s chain gap)", () => {
    const r = at(45.6);
    expect(r.data.category).toBe("continuer");
    expect(r.data.turn).toBe("interjection");
    expect(r.data.runWords).toBe(1);
  });

  it("the message names the turn", () => {
    const msgs = runRule(tauCrosstalkRule, DOC, { tracks }).map((i) => i.message);
    expect(msgs.some((m) => m.includes("[floor-switch: takeover]"))).toBe(true);
    expect(msgs.some((m) => m.includes("[interjection]"))).toBe(true);
    expect(msgs.some((m) => m.includes("[yield]"))).toBe(true);
  });
});

/** The overlap at `t` as the ignore an editor stores for it, and as the relint asks after it. */
const overlapAt = (t: number, on: TrackEnergy[], shift = 0) => {
  const i = runRule(tauCrosstalkRule, DOC, { tracks: on }).find((x) => Math.abs(x.data.srcStart - t) < 0.3)!;
  const { srcStart: s0, srcEnd: s1, speaker } = i.data;
  const raw = { hh: [s0, s1], ii: [s0, s1] } as unknown as RawSpans;
  return { turn: i.data.turn, id: { rule: i.rule, speaker, s0: asSeq(s0 + shift), s1: asSeq(s1 + shift), raw } };
};

describe("--rule names for an overlap", () => {
  const all = runLint(DOC, [tauCrosstalkRule], { tracks });
  const kinds = (...names: string[]) => [...new Set((onlyAsked(all, names).issuesByRule.get("tau-crosstalk") ?? []).map((i) => (i.data as { category: string }).category))].sort();
  it("the rule's name lists both kinds, the retired one only continuers, both names both", () => {
    expect(kinds("tau-crosstalk")).toEqual(["continuer", "crosstalk"]);
    expect(kinds("tau-continuer")).toEqual(["continuer"]);
    expect(kinds("tau-continuer", "tau-crosstalk")).toEqual(["continuer", "crosstalk"]);
    expect(onlyAsked(all, ["tau-continuer"]).total).toBeLessThan(all.total);
  });
});

describe("an ignored overlap stays ignored when an edit beside it changes its turn", () => {
  // the holder's words right after ii's interjection at 14.0 are cut: what was talked over is now a yield
  const cut = { ...SPANS, hh: SPANS.hh.map(([a, b]) => (a === 12 ? [12, 15.1] : [a, b]) as [number, number]) };
  const before = overlapAt(14, tracks);
  const after = overlapAt(14, [energy("hh", cut), energy("ii", cut)], 3); // …and a spread upstream moved it 3 s

  it("the edit turns the interjection into a yield, over the same stretch of both recordings", () => {
    expect([before.turn, after.turn]).toEqual(["interjection", "yield"]);
    expect(after.id.raw).toEqual(before.id.raw);
  });
  it("ignored as a continuer, not back as crosstalk; and the reverse", () => {
    expect(isIgnored([before.id], after.id)).toBe(true);
    expect(isIgnored([after.id], before.id)).toBe(true);
  });
  it("so does one stored when the two were separate rules", () => {
    for (const stored of [{ ...before.id, rule: "tau-continuer" as const, speaker: "ii" }, { ...before.id, rule: "tau-crosstalk" as const, speaker: "both" }]) {
      expect(isIgnored([stored], before.id)).toBe(true);
      expect(isIgnored([stored], after.id)).toBe(true);
    }
  });
  it("another overlap is still another finding", () => {
    expect(isIgnored([before.id], overlapAt(24.6, tracks).id)).toBe(false);
  });
});

// ─── selectSpread: direction policy ───────────────────────────────────────────

describe("selectSpread — turn-consistent direction", () => {
  const base: CrosstalkData = { srcStart: 10, srcEnd: 11, text: "okay so the paper", runWords: 4, holder: "don", interloper: "adam", turn: "floor-switch", turnSub: "takeover" };
  const both = [
    { first: "don", second: "adam", d: 2.5 }, // logical: holder first, interloper moved
    { first: "adam", second: "don", d: 0.6 }, // cheaper, but moves the holder's sentence
  ];

  it("takes the logical direction first even when the other is cheaper", () => {
    const s = selectSpread({ ...base, spreads: both });
    expect(s.skip).toBeUndefined();
    expect(s.fallback).toBeUndefined();
    expect(s.offers.map((o) => `${o.first}→${o.second}`)).toEqual(["don→adam", "adam→don"]);
  });

  it("finishing-speaker reverses the logical direction", () => {
    const s = selectSpread({ ...base, turnSub: "finishing-speaker", spreads: both });
    expect(s.offers[0]).toMatchObject({ first: "adam", second: "don" });
  });

  it("falls back to the other direction only when the logical one has no offer (the planner threw) — and says so", () => {
    // the rule omits a direction whose plan throws, so the payload carries only the other
    const missing = selectSpread({ ...base, spreads: [both[1]] });
    expect(missing.offers[0]).toMatchObject({ first: "adam", second: "don" });
    expect(missing.fallback).toMatch(/turn says don→adam/);
  });

  it("guard: a degenerate offer (d ≈ 0) is dropped like a missing one", () => {
    // not reachable from the crosstalk planner (minimalShift seeds d ≥ overlap + gap);
    // this pins the DEGENERATE_D guard for any other payload
    const degenerate = selectSpread({ ...base, spreads: [{ ...both[0], d: 0 }, both[1]] });
    expect(degenerate.offers).toHaveLength(1);
    expect(degenerate.fallback).toBeTruthy();
  });

  it("doubled words are never auto-spread", () => {
    expect(selectSpread({ ...base, doubled: true, spreads: both }).skipKind).toBe("doubled");
  });

  it("an interjection is never spread", () => {
    const s = selectSpread({ ...base, turn: "interjection", turnSub: undefined, spreads: both });
    expect(s.skipKind).toBe("interjection");
    expect(s.offers).toEqual([]);
  });

  it("the cost cap is opt-in, and caps the logical direction instead of swapping to the cheap one", () => {
    expect(selectSpread({ ...base, spreads: both }).skip).toBeUndefined(); // no cap by default
    const capped = selectSpread({ ...base, spreads: both }, { maxCost: 2 });
    expect(capped.skipKind).toBe("capped");
    expect(capped.skip).toMatch(/don→adam would inject 2\.5s/);
    expect(selectSpread({ ...base, spreads: both }, { maxCost: 3 }).skip).toBeUndefined();
  });

  it("payloads without turn info keep the old cheapest-first order", () => {
    const s = selectSpread({ srcStart: 10, srcEnd: 11, text: "x y", runWords: 2, spreads: both });
    expect(s.offers[0].d).toBe(0.6);
  });
});

// ─── remove-continuers: never cut a word off a real turn ──────────────────────

describe("remove-continuers isTurnBurst", () => {
  const w = (startTime: number, endTime: number) => ({ startTime: asTrack(startTime), endTime: asTrack(endTime), text: "w" });

  it("a lone backchannel is not a turn", () => {
    expect(isTurnBurst([w(0, 2), w(5.0, 5.3), w(9, 10)], { startTime: asTrack(4.95), endTime: asTrack(5.35) })).toBe(false);
  });

  it("a burst whose speaker keeps going (gaps ≤0.7s, ≥0.7s past it) is a turn start", () => {
    expect(isTurnBurst([w(5.0, 5.3), w(5.8, 6.2), w(6.4, 7.0)], { startTime: asTrack(4.95), endTime: asTrack(5.35) })).toBe(true);
  });

  it("a burst that ends a run started ≥1s earlier is a finishing speaker", () => {
    expect(isTurnBurst([w(3.5, 4.0), w(4.3, 4.8), w(5.0, 5.3)], { startTime: asTrack(4.95), endTime: asTrack(5.35) })).toBe(true);
  });

  it("the lead walk stops at the lint's 0.3s run gap: '…right.' ending 10.0 then 'yeah' at 10.6 is an interjection (same as the lint's F row)", () => {
    // the old 0.7s backward chain read this as the tail of a turn started at 8.5 and kept it
    expect(isTurnBurst([w(8.5, 9.0), w(9.1, 9.5), w(9.6, 10.0), w(10.6, 10.9)], { startTime: asTrack(10.55), endTime: asTrack(10.95) })).toBe(false);
  });
});
