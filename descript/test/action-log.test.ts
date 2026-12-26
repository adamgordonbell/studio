/**
 * action-log.test.ts — slice 0 of edit-history-design.md: the applied-lane capture
 * (lib/fst/action-log.ts) + the generalized action-log store (lib/fst/resolved.ts).
 *
 * The capture derives per-lane bands from the exact Edit[] the builders produced, so
 * these tests drive the REAL builders (buildFillerCutEdit / buildCompTrimEdit /
 * buildTrackRedactEdit) and assert what gets recorded:
 *   - a cut entry records the APPLIED band, which can differ from the finding span
 *     (the two-signal seam upgrade shifts cutStart) — lanesForFinding still attaches it
 *   - a trim entry records the before-edge (both directions)
 *   - a manual redact entry records its span as a length-preserving "silence" lane
 *   - manual rows append without disturbing resolved-entry identity replacement;
 *     removeActions drops rows by id (the persist-failure rollback)
 */

import { asRef, asTrack, type TrackT } from "../lib/clock-types";
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TrackEnds } from "../lib/fst/track-ends.js";
import { computeAppliedLanes, lanesForFinding, lanesOfFinding, type Band, type TrackBand } from "../lib/fst/action-log.js";
import { buildFillerCutEdit, buildCompTrimEdit, buildTrackRedactEdit } from "../lib/fst/edits.js";
import {
  addResolved,
  readResolved,
  removeActions,
  isResolvedEntry,
  type ResolvedEntry,
  type ManualEntry,
} from "../lib/fst/resolved.js";
import type { ResolvedProject, Tau } from "../lib/types.js";
import { asTrackName, trackByName } from "../lib/id-types";

function tau(id: string, mediaRefId: string | undefined, offset: number, duration: number, gain = 1): Tau {
  return { id, text: { string: "x\n", attributes: [] }, audioSegment: { mediaRefId, offset, duration, gain } } as unknown as Tau;
}

/** Minimal fake project: one track ("adam"), one sequence, one composition ("main"). */
function fakeProject(opts: { compTaus?: Tau[]; trackTaus?: Tau[] } = {}): ResolvedProject {
  const track = {
    mediaRef: { id: "trk-1" },
    scene: { id: "scene-1", timeline: { superTau: { taus: opts.trackTaus ?? [] } } },
    formattedWords: [{ speaker: { speakerId: "sp1" } }],
  };
  const composition = { id: "comp-1", name: "main", timeline: { superTau: { taus: opts.compTaus ?? [] } } };
  return {
    doc: { compositions: [composition], sequenceScenes: [track.scene] },
    tracks: [track],
    sequences: [{ mediaRef: { id: "seq-1" }, tracks: [track] }],
    compositions: [{ composition, taus: opts.compTaus ?? [] }],
    voiceMap: { byId: new Map([["sp1", "adam"]]) },
  } as unknown as ResolvedProject;
}

describe("computeAppliedLanes", () => {
  it("cut entry records the APPLIED band, not the finding span (seam-upgrade shift)", () => {
    const p = fakeProject({ compTaus: [tau("c1", "seq-1", 0, 100)] });
    // Finding span (raw label clock) says [10.24, 10.60]; the seam upgrade moved the
    // applied cutStart earlier to 10.12 — the edit is what must be recorded.
    const applied = { s0: asRef(10.12), s1: asRef(10.6) };
    const edits = buildFillerCutEdit(p, { op: "cut", comp: "main", ...applied });
    const lanes = computeAppliedLanes(p, edits);
    expect(lanes).toHaveLength(1);
    expect(lanes[0].comp).toBe("main");
    expect(lanes[0].refId).toBe("seq-1");
    expect(lanes[0].kind).toBe("cut");
    expect(lanes[0].bands).toHaveLength(1);
    expect(lanes[0].bands[0][0]).toBeCloseTo(10.12, 6);
    expect(lanes[0].bands[0][1]).toBeCloseTo(10.6, 6);
    // the finding (span ≠ applied band) still claims the lane
    const sub = lanesForFinding(lanes, { rule: "tau-filler", s0: 10.24, s1: 10.6, seq: [10.24, 10.6] });
    expect(sub).toHaveLength(1);
    expect(sub[0].bands[0][0]).toBeCloseTo(10.12, 6);
  });

  it("trim-in records the removed band", () => {
    const p = fakeProject({ compTaus: [tau("c1", "seq-1", 0, 100)] });
    const edits = buildCompTrimEdit(p, { op: "trim", comp: "main", tauId: "c1", edge: "end", toSrcTime: asRef(95) });
    const lanes = computeAppliedLanes(p, edits);
    expect(lanes).toHaveLength(1);
    expect(lanes[0].kind).toBe("cut");
    expect(lanes[0].bands[0][0]).toBeCloseTo(95, 6);
    expect(lanes[0].bands[0][1]).toBeCloseTo(100, 6);
  });

  it("trim-out (extend / restore removed material) records the restored band", () => {
    const p = fakeProject({ compTaus: [tau("c1", "seq-1", 0, 90)] });
    const edits = buildCompTrimEdit(p, { op: "trim", comp: "main", tauId: "c1", edge: "end", toSrcTime: asRef(96) });
    const lanes = computeAppliedLanes(p, edits);
    expect(lanes).toHaveLength(1);
    expect(lanes[0].kind).toBe("restore");
    expect(lanes[0].bands[0][0]).toBeCloseTo(90, 6);
    expect(lanes[0].bands[0][1]).toBeCloseTo(96, 6);
  });

  it("manual redact records a length-preserving silence lane with its span", () => {
    const p = fakeProject({ trackTaus: [tau("t1", "A", 0, 100)] });
    const edits = buildTrackRedactEdit(p, { op: "redact", clock: "track", track: trackByName(asTrackName("adam")), s0: asTrack(40), s1: asTrack(41.5) });
    const lanes = computeAppliedLanes(p, edits);
    expect(lanes).toHaveLength(1);
    expect(lanes[0].track).toBe("adam");
    expect(lanes[0].refId).toBe("A");
    expect(lanes[0].kind).toBe("silence"); // gain:0 spacer holds the length — silenced, not cut
    expect(lanes[0].bands).toHaveLength(1);
    expect(lanes[0].bands[0][0]).toBeCloseTo(40, 6);
    expect(lanes[0].bands[0][1]).toBeCloseTo(41.5, 6);
  });

  it("lanesForFinding keeps only bands overlapping the finding (remove-pool batches)", () => {
    const p = fakeProject({ compTaus: [tau("c1", "seq-1", 0, 100)] });
    // two independent cuts in one clip — a remove-pool shape
    const e1 = buildFillerCutEdit(p, { op: "cut", comp: "main", s0: asRef(10), s1: asRef(10.5) });
    const p2 = fakeProject({ compTaus: [tau("c1", "seq-1", 0, 100)] });
    const e2 = buildFillerCutEdit(p2, { op: "cut", comp: "main", s0: asRef(60), s1: asRef(60.4) });
    const lanes = [...computeAppliedLanes(p, e1), ...computeAppliedLanes(p2, e2)];
    const sub = lanesForFinding(lanes, { rule: "tau-filler", s0: 60, s1: 60.4, seq: [60, 60.4] });
    expect(sub).toHaveLength(1);
    expect(sub[0].bands[0][0]).toBeCloseTo(60, 6);
  });

  it("does NOT attach a neighbouring batch cut 20–250ms away (over-restoration guard)", () => {
    // A remove-pool batch cut two fillers 100ms apart in one clip: one lane, two bands.
    // keptPiecesAfterCuts only merges cuts within 20ms, so they stay separate — and the
    // old pad-filter attached BOTH to each finding, so one revert restored two spans.
    const lane = { refId: "seq-1", comp: "main", kind: "cut" as const, bands: [[10, 10.5], [10.6, 11.0]] as Band[] };
    const subA = lanesForFinding([lane], { rule: "tau-filler", s0: 10, s1: 10.5, seq: [10, 10.5] });
    expect(subA).toHaveLength(1);
    expect(subA[0].bands).toEqual([[10, 10.5]]);
    const subB = lanesForFinding([lane], { rule: "tau-filler", s0: 10.6, s1: 11.0, seq: [10.6, 11.0] });
    expect(subB[0].bands).toEqual([[10.6, 11.0]]);
  });

  it("keeps every TRULY overlapping band (one finding spanning several applied bands)", () => {
    const lane = { refId: "seq-1", comp: "main", kind: "cut" as const, bands: [[10, 10.5], [10.6, 11.0]] as Band[] };
    const sub = lanesForFinding([lane], { rule: "tau-filler", s0: 9.9, s1: 11.1, seq: [9.9, 11.1] });
    expect(sub[0].bands).toEqual([[10, 10.5], [10.6, 11.0]]);
  });

  it("a span just beside the bands (no true overlap) attaches only the single NEAREST band", () => {
    // Finding span sits between the two bands (detector jitter) — nearest wins, not both.
    const lane = { refId: "seq-1", comp: "main", kind: "cut" as const, bands: [[10, 10.5], [10.6, 11.0]] as Band[] };
    const sub = lanesForFinding([lane], { rule: "tau-crosstalk", s0: 10.51, s1: 10.55 });
    expect(sub[0].bands).toEqual([[10, 10.5]]);
  });

  it("falls back to all lanes when no span overlaps (record generously)", () => {
    const p = fakeProject({ compTaus: [tau("c1", "seq-1", 0, 100)] });
    const edits = buildFillerCutEdit(p, { op: "cut", comp: "main", s0: asRef(10), s1: asRef(10.5) });
    const lanes = computeAppliedLanes(p, edits);
    const sub = lanesForFinding(lanes, { rule: "tau-crosstalk", s0: 900, s1: 900.5 });
    expect(sub).toEqual(lanes);
  });
});

describe("action-log store (manual rows + removeActions)", () => {
  const resolved = (over: Partial<ResolvedEntry> = {}): ResolvedEntry => ({
    rule: "tau-filler",
    speaker: "adam",
    s0: asRef(10),
    s1: asRef(10.5),
    message: "free filler",
    op: "cut",
    at: "2026-07-18T00:00:00.000Z",
    id: "r-1",
    ...over,
  });
  const manual = (id: string, op = "trim"): ManualEntry => ({
    manual: true,
    id,
    op,
    at: "2026-07-18T00:00:00.000Z",
  });

  it("manual rows append without identity-replacing each other or resolved rows", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fst-action-"));
    try {
      addResolved("proj-x", [resolved()], dir);
      addResolved("proj-x", [manual("m-1"), manual("m-2")], dir);
      addResolved("proj-x", [manual("m-3", "silence-range")], dir);
      const list = readResolved("proj-x", dir);
      expect(list).toHaveLength(4);
      expect(list.filter(isResolvedEntry)).toHaveLength(1);
      // re-resolving the same finding APPENDS — the log deletes nothing (see the append-only
      // note in lib/fst/resolved.ts; the old "latest wins" replacement ate revert rows)
      addResolved("proj-x", [resolved({ id: "r-2", op: "redact" })], dir);
      const after = readResolved("proj-x", dir);
      expect(after).toHaveLength(5);
      expect(after.filter(isResolvedEntry).map((e) => e.id)).toEqual(["r-1", "r-2"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("removeActions drops rows by id (persist-failure rollback), keeps the rest", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fst-action-"));
    try {
      addResolved("proj-x", [resolved(), manual("m-1"), manual("m-2")], dir);
      removeActions("proj-x", ["m-1", "r-1", "missing-id"], dir);
      const list = readResolved("proj-x", dir);
      expect(list.map((e) => e.id)).toEqual(["m-2"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// A finding's span is only ever held against a lane's bands on the lane's own clock. Here the
// speakers are 185 s apart (ep122 after its spreads): don's track 1000 s plays at sequence 1185 s.
describe("lanesForFinding — each lane on its own clock", () => {
  const trackLane = { refId: "srcDon", track: asTrackName("don"), kind: "silence" as const, bands: [[1000, 1000.4], [1185, 1185.4]] as TrackBand[] };
  const compLane = { refId: "seq-1", comp: "main", kind: "cut" as const, bands: [[1000, 1000.4], [1185, 1185.4]] as Band[], src: { track: asTrackName("don"), bands: [[815, 815.4], [1000, 1000.4]] as TrackBand[] } };
  // a crosstalk finding at sequence 1185–1185.4, which is don's track 1000–1000.4
  const f = { rule: "tau-crosstalk" as const, speaker: "both", s0: 1185, s1: 1185.4, raw: { don: [1000, 1000.4] as [number, number] } };

  it("a track lane takes the finding's TRACK span, not its sequence span", () => {
    const [sub] = lanesForFinding([trackLane], f);
    expect(sub.bands).toEqual([[1000, 1000.4]]); // not the band that merely shares the sequence number
  });

  it("a composition lane takes the finding's SEQUENCE span, not its track span", () => {
    const [sub] = lanesForFinding([{ ...compLane, src: undefined }], f);
    expect(sub.bands).toEqual([[1185, 1185.4]]);
  });

  it("a composition lane also matches through its track anchor, and narrows the anchor with it", () => {
    // a track-clock finding (tau-cut-sound on don): no sequence span at all
    const [sub] = lanesForFinding([compLane], { rule: "tau-cut-sound", speaker: "don", s0: 1000, s1: 1000.4, raw: { [asTrackName("don")]: [asTrack(1000), asTrack(1000.4)] } });
    expect(sub.bands).toEqual([[1185, 1185.4]]);
    expect(sub.src?.bands).toEqual([[1000, 1000.4]]);
  });

  it("a track-clock finding's own span is on its speaker's track, by the anchor or by the audio at the band's ends on any track", () => {
    // as a filler's row is stored: no `raw`. Read by its sequence time it was at neither band, and the cut had no undo
    const filler = { rule: "tau-filler" as const, speaker: "don", s0: 1000.05, s1: 1000.3 };
    expect(lanesOfFinding([compLane], filler).map((l) => l.bands)).toEqual([[[1185, 1185.4]]]);
    const at = (t: number) => ({ before: [asTrack(t), 0] as [TrackT, number], after: [asTrack(t), 0] as [TrackT, number] });
    const ends = [{ track: asTrackName("adam"), bands: [[at(900), at(900.4)], [at(1090), at(1090.4)]] as TrackEnds[] }, { track: asTrackName("don"), bands: [[at(815), at(815.4)], [at(1000), at(1000.4)]] as TrackEnds[] }];
    const lane = { ...compLane, src: { track: asTrackName("adam"), bands: [[900, 900.4], [1090, 1090.4]] as TrackBand[] }, ends };
    expect(lanesOfFinding([lane], filler).map((l) => l.bands)).toEqual([[[1185, 1185.4]]]);
    expect(lanesOfFinding([lane], { ...filler, s0: 3000, s1: 3000.2 })).toEqual([]); // cleared by an edit made elsewhere
  });

  it("a track-clock finding on ANOTHER speaker's track lane does not attach by its plain span", () => {
    const sub = lanesForFinding([trackLane], { rule: "tau-filler", speaker: "adam", s0: 1000, s1: 1000.4, raw: { [asTrackName("don")]: [asTrack(300), asTrack(300.4)] } });
    expect(sub).toEqual([trackLane]); // nothing matched → the generous fallback, not a narrowed lane
  });

  it("a row from before track spans were recorded still matches the old way", () => {
    const [sub] = lanesForFinding([trackLane], { rule: "tau-crosstalk", s0: 1185, s1: 1185.4 });
    expect(sub.bands).toEqual([[1185, 1185.4]]);
  });
});

