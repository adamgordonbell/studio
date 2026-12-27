/**
 * edit-shift-invariance.test.ts — the edit builders on one recording laid out three ways.
 *
 * The lint half of this is clock-shift-invariance.test.ts. Here the same two-speaker
 * recording is laid out:
 *   - plain:   every clock agrees (track time == sequence time, for both speakers);
 *   - shifted: SHIFT s of silence inserted into both tracks at CUT — what a run of spreads
 *              does — so sequence time runs SHIFT ahead of track time after CUT;
 *   - led:     shifted, AND speaker xb's file carries LEAD s of lead-in that the scene
 *              skips, so the two speakers' track times disagree with each other as well.
 * The episode sounds the same in all three. Each edit is asked for at the same MOMENT of
 * the episode, phrased on whatever clock its spec takes, and must take the same audio:
 * the audio left playing afterwards, read back in the plain layout's terms, is identical.
 * A builder that reads its spec on the wrong clock lands SHIFT or LEAD seconds off.
 */

import { tilesTo } from "./tiling-fixture.js";
import { describe, it, expect, vi, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { trackLabel } from "../lib/labels";
import { asComp, asTrack, asSeq, type RefT } from "../lib/clock-types";
import type { ResolvedProject, Tau } from "../lib/types.js";
import type { FindingRow } from "../lib/fst/routes.js";
import type { Edit, TauSpec } from "../lib/store/types.js";
import {
  buildTrackRedactEdit,
  buildTrackRedactBatchEdits,
  buildTrackRedactRangeEdits,
  buildTrackInsertSilenceEdit,
  buildTrackRestoreEdit,
  buildFillerCutEdit,
  buildCompRangeDeleteEdits,
} from "../lib/fst/edits.js";
import { asTrackName, trackByName } from "../lib/id-types";
import { runRule } from "../lib/lint/inputs.js";

// remove-continuers reads each track's level through this — stand in a synthetic one.
let ENERGY = new Map<string, { rms: Float64Array; hz: number }>();
vi.mock("../lib/audio/audio-energy.js", async (orig) => ({
  ...(await orig<typeof import("../lib/audio/audio-energy.js")>()),
  buildHighResEnergyMap: async () => ENERGY,
}));
// the lint rule behind redact-bleeds resolves the project from the document
let PROJECT: ResolvedProject | null = null;
vi.mock("../lib/doc-helpers.js", async (orig) => ({
  ...(await orig<typeof import("../lib/doc-helpers.js")>()),
  resolveProject: () => PROJECT,
}));
// …and offers a mute only where no spread fits: here none does (the spread case below runs the
// real planner through computeSpreadEdits, which this does not replace).
vi.mock("../lib/spread-edits.js", async (orig) => {
  const real = await orig<typeof import("../lib/spread-edits.js")>();
  return { ...real, spreadPlanner: () => ({ plan: () => { throw new real.SpreadRefusal("no spread in this fixture"); }, ctx: () => { throw new Error("unused"); } }) };
});
const { tauFillerRule } = await import("../lib/lint/rules/tau-filler.js");
const { rowOffer } = await import("../lib/fst/row-offer.js");
const { rowCommand } = await import("../lib/fst/row-command.js");
const { CLI } = await import("../lib/fst/row-policy.js");
const { tauCutSoundRule } = await import("../lib/lint/rules/tau-cut-sound.js");
const { selectBleedTargets } = await import("../lib/redact-bleeds-edits.js");
const { trackWords } = await import("../lib/audio/resolve-energy.js");
const { computeSpreadEdits } = await import("../lib/spread-edits.js");
const { computeRemoveFillerEdits } = await import("../lib/remove-fillers-edits.js");
const { computeContinuerEdits } = await import("../lib/remove-continuers-edits.js");
const { manualEntriesForEdits } = await import("../lib/fst/record-edit.js");
const { computeRevert } = await import("../lib/fst/revert.js");

const LEN = 40; // seconds of audio per speaker
const CUT = 8; // where the inserted silence goes
const SHIFT = 30;
const LEAD = 5;

interface Layout {
  name: string;
  shift: number;
  lead: number;
}
const PLAIN: Layout = { name: "plain", shift: 0, lead: 0 };
const LAYOUTS: Layout[] = [
  { name: "shifted", shift: SHIFT, lead: 0 },
  { name: "led", shift: SHIFT, lead: LEAD },
];

/** A moment of the episode, named by where the PLAIN layout plays it (seconds, ≥ CUT). */
type Moment = number;
const seqOf = (L: Layout, m: Moment) => asSeq(m + L.shift);
const trackOf = (L: Layout, who: "xa" | "xb", m: Moment) => asTrack(m + (who === "xb" ? L.lead : 0));
/** The composition starts at CUT in every layout. */
const compOf = (m: Moment) => asComp(m - CUT);

// What each speaker says, in moments of the episode. xa's first "um" sits under xb's
// "well"; the other two fillers have nobody talking over them.
const SAID: Record<"xa" | "xb", [string, number, number][]> = {
  xa: [["so", 9, 9.4], ["um", 11.5, 11.8], ["um", 20, 20.3], ["yes", 25, 25.4]],
  xb: [["well", 11.4, 11.9], ["um", 30, 30.3], ["ok", 33, 33.4]],
};

function build(L: Layout, clipMoments?: [number, number][]): ResolvedProject {
  const mkTrack = (ref: string, speakerId: string, lead: number): ResolvedProject["tracks"][number] => {
    const taus = L.shift
      ? [
          { id: `st-${ref}-a`, audioSegment: { mediaRefId: ref, offset: lead, duration: CUT } },
          { id: `st-${ref}-gap`, audioSegment: { offset: 0, duration: L.shift, gain: 0 } },
          { id: `st-${ref}-b`, audioSegment: { mediaRefId: ref, offset: lead + CUT, duration: LEN - CUT } },
        ]
      : [{ id: `st-${ref}`, audioSegment: { mediaRefId: ref, offset: lead, duration: LEN } }];
    return {
      scene: { id: `scene-${ref}`, name: ref, timeline: { superTau: { taus } } },
      mediaRef: { id: ref, name: ref },
      alignment: SAID[speakerId === "sA" ? "xa" : "xb"].map(([word, t, e]) => ({ word, startTime: lead + t, endTime: lead + e, speaker: { speakerId } })),
      formattedWords: SAID[speakerId === "sA" ? "xa" : "xb"].map(([bare, t, e]) => ({ bare, startTime: lead + t, endTime: lead + e, speaker: { speakerId } })),
    } as unknown as ResolvedProject["tracks"][number];
  };
  const aT = mkTrack("srcA", "sA", 0);
  const bT = mkTrack("srcB", "sB", L.lead);
  const clip = (offset: number, duration: number): Tau => ({ id: `INT@${offset - L.shift}`, text: { string: " ", attributes: [] }, audioSegment: { mediaRefId: "INT", offset, duration } }) as unknown as Tau;
  const clips = clipMoments
    ? clipMoments.map(([a, b]) => clip(a + L.shift, b - a))
    : [clip(CUT + L.shift, 7), clip(CUT + L.shift + 7, 7), clip(CUT + L.shift + 14, 7), clip(CUT + L.shift + 21, LEN - CUT - 21)];
  const composition = { id: "comp-c", name: "c", timeline: { superTau: { taus: clips } } };
  const resolvedComp = { composition, taus: clips };
  return {
    tracks: [aT, bT],
    sequences: [{ mediaRef: { id: "INT" }, tracks: [aT, bT] }],
    voiceMap: { byId: new Map([["sA", "xa"], ["sB", "xb"]]) },
    compositions: [resolvedComp],
    doc: { projectId: "test-edit-shift", compositions: [composition], sequenceScenes: [aT.scene, bT.scene] },
    mediaRefById: new Map(),
    sequenceWordsById: new Map(),
  } as unknown as ResolvedProject;
}

/** Apply replaceTau edits to plain tau lists (no document needed). */
function applyTo<C extends RefT>(taus: Tau<C>[], edits: Edit[]): Tau<C>[] {
  let out = taus;
  for (const e of edits) {
    if (e.type === "rebuildSequenceAlignment" || e.type === "adjustSequenceDuration") continue; // bookkeeping — moves no audio
    if (e.type === "stretchCompReferences") {
      // what the store does with it: clips citing the sequence at/after `at` start later,
      // a clip spanning `at` plays the longer version
      out = out.map((t) => {
        const a = t.audioSegment;
        if (!a?.mediaRefId || !e.sequenceMediaRefIds.some((id) => id === a.mediaRefId)) return t;
        if (a.offset >= e.at - 1e-6) return { ...t, audioSegment: { ...a, offset: a.offset + e.delta } } as Tau<C>;
        if (a.offset + a.duration > e.at + 1e-6) return { ...t, audioSegment: { ...a, duration: a.duration + e.delta } } as Tau<C>;
        return t;
      });
      continue;
    }
    if (e.type !== "replaceTau") throw new Error(`unexpected edit ${e.type}`);
    const i = out.findIndex((t) => t.id === e.tauId);
    if (i < 0) continue;
    const fresh = e.newTaus.map((s: TauSpec, k) => ({ id: `${e.tauId}#${k}`, audioSegment: { mediaRefId: s.mediaRefId, offset: s.offset ?? 0, duration: s.duration ?? 0, gain: s.gain, speed: s.speed } }) as unknown as Tau<C>);
    out = [...out.slice(0, i), ...fresh, ...out.slice(i + 1)];
  }
  return out;
}

type Piece = [at: number, from: number, dur: number];
/** What a tau list plays, as [position, media offset, duration] of each audible piece,
 *  adjacent pieces joined, rounded to the millisecond — with `backAt` / `backFrom` undoing
 *  the layout, so the result reads in the plain layout's terms. */
function played(taus: Tau[], backAt: (at: number) => number, backFrom: number): Piece[] {
  const out: Piece[] = [];
  let pos = 0;
  for (const t of taus) {
    const a = t.audioSegment;
    const dur = a?.duration ?? 0;
    if (a?.mediaRefId && (a.gain ?? 1) > 0 && dur > 1e-9) {
      const at = backAt(pos);
      const from = (a.offset ?? 0) - backFrom;
      const last = out[out.length - 1];
      if (last && Math.abs(last[0] + last[2] - at) < 1e-6 && Math.abs(last[1] + last[2] - from) < 1e-6) last[2] += dur;
      else out.push([at, from, dur]);
    }
    pos += dur;
  }
  return out.map((p) => p.map((v) => Math.round(v * 1000) / 1000) as Piece);
}

interface After {
  xa: Piece[];
  xb: Piece[];
  comp: Piece[];
}
/** The episode after `edits`, in the plain layout's terms. Track positions lose the inserted
 *  SHIFT (past CUT), xb's media offsets lose its LEAD, and the composition's clip offsets
 *  (sequence time) lose the SHIFT. */
function after(L: Layout, project: ResolvedProject, edits: Edit[]): After {
  const unshift = (at: number) => (at >= CUT + L.shift - 1e-6 ? at - L.shift : at);
  const [aT, bT] = project.tracks;
  return {
    xa: played(applyTo(aT.scene.timeline.superTau.taus, edits), unshift, 0),
    xb: played(applyTo(bT.scene.timeline.superTau.taus, edits), unshift, L.lead),
    comp: played(applyTo(project.compositions[0].composition.timeline.superTau.taus, edits), (at) => at, L.shift),
  };
}

/** Each case: the edits for one request, given a layout. */
const CASES: { name: string; edits: (L: Layout, p: ResolvedProject) => Edit[]; changes: keyof After }[] = [
  {
    name: "silence a track span given in TRACK time",
    edits: (L, p) => buildTrackRedactEdit(p, { op: "redact", clock: "track", track: trackByName(asTrackName("xb")), s0: trackOf(L, "xb", 11.2), s1: trackOf(L, "xb", 12.4) }),
    changes: "xb",
  },
  {
    name: "silence a track span given in SEQUENCE time (seqCoord)",
    edits: (L, p) => buildTrackRedactEdit(p, { op: "redact", clock: "seq", track: trackByName(asTrackName("xb")), s0: seqOf(L, 11.2), s1: seqOf(L, 12.4) }),
    changes: "xb",
  },
  {
    name: "batch silence, two spans on two speakers (TRACK time)",
    edits: (L, p) =>
      buildTrackRedactBatchEdits(p, [
        { track: trackByName(asTrackName("xa")), s0: trackOf(L, "xa", 20), s1: trackOf(L, "xa", 20.5) },
        { track: trackByName(asTrackName("xb")), s0: trackOf(L, "xb", 30), s1: trackOf(L, "xb", 31) },
      ]).edits,
    changes: "xb",
  },
  {
    name: "silence a dragged range (SEQUENCE time)",
    edits: (L, p) => buildTrackRedactRangeEdits(p, { track: trackByName(asTrackName("xa")), s0: seqOf(L, 15), s1: seqOf(L, 17.5) }).edits,
    changes: "xa",
  },
  {
    name: "insert silence into a track (SEQUENCE time)",
    edits: (L, p) => [buildTrackInsertSilenceEdit(p, { track: trackByName(asTrackName("xb")), atSeq: seqOf(L, 22), duration: 0.6 })],
    changes: "xb",
  },
  {
    name: "cut a span out of a composition clip (clip clock)",
    edits: (L, p) => buildFillerCutEdit(p, { op: "cut", comp: "c", s0: asTrack(seqOf(L, 17)), s1: asTrack(seqOf(L, 17.8)) }),
    changes: "comp",
  },
  {
    name: "delete a composition range (COMPOSITION time)",
    edits: (_L, p) => buildCompRangeDeleteEdits(p, { comp: "c", t0: compOf(13), t1: compOf(23.5) }),
    changes: "comp",
  },
];

describe("edit builders take the same audio however the clocks are laid out", () => {
  for (const c of CASES) {
    describe(c.name, () => {
      const plainProject = build(PLAIN);
      const untouched = after(PLAIN, plainProject, []);
      const want = after(PLAIN, plainProject, c.edits(PLAIN, plainProject));

      it("does something in the plain layout", () => {
        expect(want[c.changes]).not.toEqual(untouched[c.changes]);
      });

      for (const L of LAYOUTS) {
        it(`${L.name}: same result`, () => {
          const project = build(L);
          expect(after(L, project, [])).toEqual(untouched); // the layouts really are the same episode
          expect(after(L, project, c.edits(L, project))).toEqual(want);
        });
      }
    });
  }

  describe("restore a silenced span (SEQUENCE time)", () => {
    const run = (L: Layout) => {
      const project = build(L);
      const redact = buildTrackRedactEdit(project, { op: "redact", clock: "track", track: trackByName(asTrackName("xb")), s0: trackOf(L, "xb", 11.2), s1: trackOf(L, "xb", 12.4) });
      const bT = project.tracks[1];
      bT.scene.timeline.superTau.taus = applyTo(bT.scene.timeline.superTau.taus, redact);
      const silenced = after(L, project, []);
      const restored = after(L, project, buildTrackRestoreEdit(project, { op: "restore", track: trackByName(asTrackName("xb")), s0: seqOf(L, 11.2), s1: seqOf(L, 12.4) }));
      return { silenced, restored };
    };
    const want = run(PLAIN);
    it("puts the audio back in the plain layout", () => {
      expect(want.restored).toEqual(after(PLAIN, build(PLAIN), []));
      expect(want.silenced).not.toEqual(want.restored);
    });
    for (const L of LAYOUTS) it(`${L.name}: same result`, () => expect(run(L)).toEqual(want));
  });
});

// ─── The batch steps ─────────────────────────────────────────────────────────
// Same idea one level up: the whole detect → pick → edit pass of each batch command.
// These are where the clocks were actually mixed (fillers and continuers both compared
// the speakers at the same instant of their recordings); the `led` layout is the one
// that catches it, because there the two recordings no longer line up.

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "edit-shift-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** Labels for a layout: every word of SAID, quiet on both edges, on its own track's clock. */
function labelsDir(L: Layout): string {
  const dir = path.join(tmp, L.name);
  fs.mkdirSync(dir, { recursive: true });
  for (const who of ["xa", "xb"] as const) {
    const labels = SAID[who].map(([w, t, e]) =>
      trackLabel({ kind: "word", w, start: trackOf(L, who, t), end: trackOf(L, who, e), startKind: "silence", endKind: "silence", startDb: 0, endDb: 0, sttOk: true }),
    );
    fs.writeFileSync(path.join(dir, `${who}.labels.json`), JSON.stringify({ labels: tilesTo(0, ...labels) }));
  }
  return dir;
}

describe("batch steps take the same audio however the clocks are laid out", () => {
  const fillers = (L: Layout, p: ResolvedProject) => computeRemoveFillerEdits(p, { compositionName: "c", labelsDir: labelsDir(L) });

  describe("remove-fillers", () => {
    const plain = build(PLAIN);
    const r = fillers(PLAIN, plain);
    const want = after(PLAIN, plain, r.edits);
    it("plain: cuts the two clear fillers and leaves the one under the other speaker", () => {
      expect(r.stats.covered).toBe(2);
      expect(r.stats.underOther).toBe(1);
      expect(want.comp).not.toEqual(after(PLAIN, plain, []).comp);
    });
    for (const L of LAYOUTS) {
      it(`${L.name}: same result`, () => {
        const p = build(L);
        const got = fillers(L, p);
        expect(got.stats.underOther).toBe(1);
        expect(after(L, p, got.edits)).toEqual(want);
      });
    }
  });

  describe("a filler under the other speaker, muted (the lint row → the silence)", () => {
    const HZ = 100;
    const levelOf = (L: Layout, who: "xa" | "xb") => {
      const lead = who === "xb" ? L.lead : 0, rms = new Float64Array((LEN + lead) * HZ);
      for (const [, a, b] of SAID[who]) rms.fill(0.3, Math.round((a + lead) * HZ), Math.round((b + lead) * HZ));
      return { speakerId: who === "xa" ? "sA" : "sB", name: asTrackName(who), rms, hz: HZ, threshold: 0.01, words: trackWords(SAID[who].map(([w, t, e]) => ({ w, t: t + lead, e: e + lead }))) };
    };
    const run = (L: Layout) => {
      const p = build(L);
      PROJECT = p;
      const rows = runRule(tauFillerRule, p.doc, { tracks: [levelOf(L, "xa"), levelOf(L, "xb")], labelsDir: labelsDir(L) }).map((i) => ({ ...i.data, rule: i.rule, message: i.message }) as unknown as FindingRow);
      const under = rows.filter((r) => r.otherTalking);
      const edits = under.flatMap((r) => {
        const [mute, ...more] = rowOffer(r, true, CLI).actions;
        if (mute.kind !== "silence-filler" || more.length > 0) throw new Error("a filler under someone else has one offer, its mute");
        const c = rowCommand(r, mute, [], "c", CLI);
        if (!("write" in c) || c.write !== "redact" || !r.quiet) throw new Error("not a mute from quiet to quiet");
        return buildTrackRedactBatchEdits(p, [{ track: c.body.track, s0: asTrack(c.body.s0), s1: asTrack(c.body.s1) }]).edits;
      });
      return { fillers: rows.length, muted: under.length, after: after(L, p, edits), before: after(L, p, []) };
    };
    const want = run(PLAIN);
    it("plain: silences only the filler under the other speaker, on its own track", () => {
      expect([want.fillers, want.muted]).toEqual([3, 1]);
      expect(want.after.xa).not.toEqual(want.before.xa);
      expect(want.after.xb).toEqual(want.before.xb);
      expect(want.after.comp).toEqual(want.before.comp);
    });
    for (const L of LAYOUTS) it(`${L.name}: same result`, () => expect(run(L)).toEqual(want));
  });

  describe("remove-continuers", () => {
    const HZ = 100;
    // moments: xa holds the floor 9–16 and 25–33; xb makes a short sound at 12 (under xa —
    // a continuer) and another at 22 (nobody else talking — xb's own floor, not one)
    const LOUD: Record<"xa" | "xb", [number, number][]> = { xa: [[9, 16], [25, 33]], xb: [[12, 12.4], [22, 22.4]] };
    const energyFor = (L: Layout) => {
      const m = new Map<string, { rms: Float64Array; hz: number }>();
      for (const [who, ref] of [["xa", "srcA"], ["xb", "srcB"]] as const) {
        const lead = who === "xb" ? L.lead : 0;
        const rms = new Float64Array((LEN + lead) * HZ).fill(0.0001);
        for (const [a, b] of LOUD[who]) for (let i = Math.round((a + lead) * HZ); i < Math.round((b + lead) * HZ); i++) rms[i] = 0.3;
        m.set(ref, { rms, hz: HZ });
      }
      return m;
    };
    const run = async (L: Layout) => {
      const p = build(L);
      ENERGY = energyFor(L);
      const r = await computeContinuerEdits(p, async () => "");
      // continuer times are on the speaker's own track; read them back as moments
      const found = r.continuers.map((c) => [c.mediaRefId, Math.round((c.startTime - (c.mediaRefId === "srcB" ? L.lead : 0)) * 100) / 100]);
      return { found, after: after(L, p, r.edits) };
    };
    it("plain: finds the one sound made under the other speaker", async () => {
      const r = await run(PLAIN);
      expect(r.found.length).toBe(1);
      expect(r.found[0][0]).toBe("srcB");
      expect(r.found[0][1]).toBeGreaterThan(11.5);
      expect(r.found[0][1]).toBeLessThan(12.1);
    });
    for (const L of LAYOUTS) it(`${L.name}: same result`, async () => expect(await run(L)).toEqual(await run(PLAIN)));
  });

  describe("spread (plan from the words, then both inserts and the composition shift)", () => {
    // xa's "um" 11.5–11.8 and xb's "well" 11.4–11.9 collide; xa goes first
    const run = (L: Layout) => {
      const p = build(L);
      const r = computeSpreadEdits(p, { first: "xa", second: "xb", s0: seqOf(L, 11.4), s1: seqOf(L, 11.9) });
      return { d: Math.round(r.stats.plan.d * 1000) / 1000, after: after(L, p, r.edits), before: after(L, p, []) };
    };
    const want = run(PLAIN);
    it("plain: inserts silence into both tracks and moves the composition's later clips", () => {
      expect(want.d).toBeGreaterThan(0);
      expect(want.after.xa).not.toEqual(want.before.xa);
      expect(want.after.xb).not.toEqual(want.before.xb);
      expect(want.after.comp).not.toEqual(want.before.comp);
    });
    for (const L of LAYOUTS) it(`${L.name}: same result`, () => expect(run(L)).toEqual(want));
  });

  describe("redact-bleeds (the lint row → the silence)", () => {
    const HZ = 100;
    // the composition keeps 8–12, 14–18, 20–24, 26–30, one word of xa's each. xa is cut cleanly
    // at every face; xb says one word straight across the cut at 18.
    const CLIPS: [number, number][] = [[8, 12], [14, 18], [20, 24], [26, 30]];
    const LOUD: Record<"xa" | "xb", [number, number][]> = { xa: [[8.05, 11.95], [14.05, 17.95], [20.05, 23.95], [26.05, 29.95]], xb: [[17.5, 18.4]] };
    const energyOf = (L: Layout, who: "xa" | "xb") => {
      const lead = who === "xb" ? L.lead : 0;
      const rms = new Float64Array((LEN + lead) * HZ).fill(0.0001);
      for (const [a, b] of LOUD[who]) for (let i = Math.round((a + lead) * HZ); i < Math.round((b + lead) * HZ); i++) rms[i] = 0.3;
      return { speakerId: who, name: asTrackName(who), rms, hz: HZ, threshold: 0.01, words: trackWords(LOUD[who].map(([t, e]) => ({ t: t + lead, e: e + lead, w: who }))) };
    };
    const WORDS: Record<"xa" | "xb", string[]> = { xa: ["one", "two", "three", "four"], xb: ["well"] };
    /** The word tiles, on each track's own clock. */
    const tilesDir = (L: Layout) => {
      const dir = path.join(tmp, `bleed-${L.name}`);
      fs.mkdirSync(dir, { recursive: true });
      for (const who of ["xa", "xb"] as const) {
        const labels = LOUD[who].map(([t, e], k) =>
          trackLabel({ kind: "word", w: WORDS[who][k], start: trackOf(L, who, t), end: trackOf(L, who, e), startKind: "silence", endKind: "silence", startDb: 0, endDb: 0, sttOk: true }),
        );
        fs.writeFileSync(path.join(dir, `${who}.labels.json`), JSON.stringify({ labels: tilesTo(0, ...labels) }));
      }
      return dir;
    };
    const run = (L: Layout) => {
      const p = build(L, CLIPS);
      p.compositions[0].taus.forEach((t, k) => (t.text = { string: WORDS.xa[k] } as Tau["text"]));
      PROJECT = p;
      const issues = runRule(tauCutSoundRule, p.doc, { tracks: [energyOf(L, "xa"), energyOf(L, "xb")], labelsDir: tilesDir(L) });
      const { targets } = selectBleedTargets(issues, [], p.doc.compositions[0].id);
      const { edits } = buildTrackRedactBatchEdits(p, targets.map((t) => ({ track: trackByName(t.speaker), s0: t.s0, s1: t.s1 })));
      return { who: targets.map((t) => t.speaker), after: after(L, p, edits), before: after(L, p, []) };
    };
    const want = run(PLAIN);
    it("plain: silences xb's word over xa's clean cut", () => {
      expect(want.who).toEqual(["xb"]);
      expect(want.after.xb).not.toEqual(want.before.xb);
      expect(want.after.xa).toEqual(want.before.xa);
    });
    for (const L of LAYOUTS) it(`${L.name}: same result`, () => expect(run(L)).toEqual(want));
  });

  describe("history: an edit reverted from its recorded row", () => {
    const CASES_R: { name: string; edits: (L: Layout, p: ResolvedProject) => Edit[]; comp?: string }[] = [
      { name: "a track silence", edits: (L, p) => buildTrackRedactEdit(p, { op: "redact", clock: "track", track: trackByName(asTrackName("xb")), s0: trackOf(L, "xb", 11.2), s1: trackOf(L, "xb", 12.4) }) },
      { name: "a composition cut", edits: (L, p) => buildFillerCutEdit(p, { op: "cut", comp: "c", s0: asTrack(seqOf(L, 17)), s1: asTrack(seqOf(L, 17.8)) }), comp: "c" },
    ];
    /** Put edits into the fixture itself, so the next step sees the edited project. */
    const commit = (p: ResolvedProject, edits: Edit[]) => {
      for (const t of p.tracks) t.scene.timeline.superTau.taus = applyTo(t.scene.timeline.superTau.taus, edits);
      const rc = p.compositions[0];
      rc.composition.timeline.superTau.taus = applyTo(rc.composition.timeline.superTau.taus, edits);
      rc.taus = rc.composition.timeline.superTau.taus;
    };
    // The clocks move AFTER the row was recorded: a spread earlier in the episode pushes
    // everything behind it later in sequence time. The row must still find its audio.
    const REMOTE: typeof CASES_R = [
      { name: "a track silence", edits: (L, p) => buildTrackRedactEdit(p, { op: "redact", clock: "track", track: trackByName(asTrackName("xb")), s0: trackOf(L, "xb", 30), s1: trackOf(L, "xb", 31) }) },
      { name: "a composition cut", edits: (L, p) => buildFillerCutEdit(p, { op: "cut", comp: "c", s0: asTrack(seqOf(L, 17)), s1: asTrack(seqOf(L, 17.8)) }), comp: "c" },
    ];
    const spread = (L: Layout, p: ResolvedProject) => computeSpreadEdits(p, { first: "xa", second: "xb", s0: seqOf(L, 11.4), s1: seqOf(L, 11.9) }).edits;
    for (const c of REMOTE) {
      for (const L of [PLAIN, ...LAYOUTS]) {
        it(`${c.name} — ${L.name}: still reverts after a spread has moved the clocks`, () => {
          const only = build(L);
          commit(only, spread(L, only));
          const want = after(L, only, []); // the spread alone

          const p = build(L);
          const edits = c.edits(L, p);
          const rows = manualEntriesForEdits(p, edits, { op: "test", comp: c.comp });
          commit(p, edits);
          commit(p, spread(L, p));
          expect(after(L, p, [])).not.toEqual(want);
          for (const row of [...rows].reverse()) {
            const plan = computeRevert(p, row);
            expect(plan.ok, plan.ok ? "" : plan.reason).toBe(true);
            if (plan.ok) commit(p, plan.edits);
          }
          expect(after(L, p, [])).toEqual(want);
        });
      }
    }
    for (const c of CASES_R) {
      for (const L of [PLAIN, ...LAYOUTS]) {
        it(`${c.name} — ${L.name}: revert puts back exactly what was taken`, () => {
          const p = build(L);
          const before = after(L, p, []);
          const edits = c.edits(L, p);
          const rows = manualEntriesForEdits(p, edits, { op: "test", comp: c.comp });
          commit(p, edits);
          expect(after(L, p, [])).not.toEqual(before);
          for (const row of [...rows].reverse()) {
            const plan = computeRevert(p, row);
            expect(plan.ok, plan.ok ? "" : plan.reason).toBe(true);
            if (plan.ok) commit(p, plan.edits);
          }
          expect(after(L, p, [])).toEqual(before);
        });
      }
    }
  });
});

