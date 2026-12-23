/**
 * revert.test.ts — slice 3 of edit-history-design.md: computeRevert, the one
 * guard+builder for per-entry unresolve (lib/fst/revert.ts).
 *
 * Redact-family (silence lanes) cases from the design's definition of done:
 *   - revert-restores: the compensating batch replaces the recorded slice of the
 *     gain:0 spacer with the audio it displaced, length-preserved, + one alignment
 *     rebuild per affected sequence
 *   - guard-greys-on-consumed-span: part of the recorded span audible again → reason
 *   - multi-lane-atomic: EVERY recorded lane must pass or the whole plan fails
 *   - containment: a recorded span inside a MERGED silenced gap (adjacent redacts)
 *     stays revertible and re-opens exactly the recorded span (spacer splits)
 *   - attribution: a resolved entry whose lanes came from the generous whole-batch
 *     fallback must not revert the batch — plan fails with a reason
 */

import { asTrack, asRef } from "../lib/clock-types";
import { describe, it, expect } from "vitest";
import { computeRevert } from "../lib/fst/revert.js";
import { buildTrackRedactEdit } from "../lib/fst/edits.js";
import { computeAppliedLanes } from "../lib/fst/action-log.js";
import type { ResolvedEntry, ManualEntry } from "../lib/fst/resolved.js";
import type { AppliedLane, Band, CompCutLane, TrackBand, TrackSilenceLane } from "../lib/fst/action-log.js";
import type { ResolvedProject, Tau } from "../lib/types.js";
import { asTrackName, trackByName } from "../lib/id-types";

function tau(id: string, mediaRefId: string | undefined, offset: number, duration: number, gain = 1): Tau {
  return { id, text: { string: "x\n", attributes: [] }, audioSegment: { mediaRefId, offset, duration, gain } } as unknown as Tau;
}

/** Comp-only fake: one composition ("main") whose clips reference the combined seq ref.
 *  `words` (optional) become the sequence's formattedWords — the explicit-text source. */
function fakeCompProject(compTaus: Tau[], words: { bare: string; t: number; e: number }[] = []): ResolvedProject {
  const composition = { name: "main", timeline: { superTau: { taus: compTaus } } };
  const fw = words.map((w) => ({ bare: w.bare, formatted: w.bare, startTime: w.t, endTime: w.e, trailing: " " }));
  return {
    tracks: [],
    sequences: [{ mediaRef: { id: "seq-1" }, tracks: [] }],
    compositions: [{ composition, taus: compTaus }],
    voiceMap: { byId: new Map() },
    mediaRefById: new Map(),
    sequenceWordsById: new Map([["seq-1", fw]]),
  } as unknown as ResolvedProject;
}

function fakeProject(trackTaus: Tau[], second?: Tau[]): ResolvedProject {
  const track = {
    mediaRef: { id: "trk-1" },
    scene: { id: "scene-1", timeline: { superTau: { taus: trackTaus } } },
    formattedWords: [{ speaker: { speakerId: "sp1" } }],
  };
  const tracks = [track];
  if (second) {
    tracks.push({
      mediaRef: { id: "trk-2" },
      scene: { id: "scene-2", timeline: { superTau: { taus: second } } },
      formattedWords: [{ speaker: { speakerId: "sp2" } }],
    });
  }
  return {
    doc: { compositions: [], sequenceScenes: tracks.map((t) => t.scene) },
    tracks,
    sequences: [{ mediaRef: { id: "seq-1" }, tracks }],
    compositions: [],
    voiceMap: {
      byId: new Map([
        ["sp1", "adam"],
        ["sp2", "don"],
      ]),
    },
    // Raw alignment for ref "A": one word inside the canonical silenced band [40, 41.5].
    // The revert derives the restored piece's TEXT from this (the pre-edit doc's
    // formattedWords can't supply it — the redact dropped the word).
    mediaRefById: new Map([
      ["A", { id: "A", voiceover: { metadata: { alignment: [{ word: "um", startTime: 40.2, endTime: 41.3 }] } } }],
    ]),
  } as unknown as ResolvedProject;
}

const silenceLane = (over: Partial<TrackSilenceLane> = {}): TrackSilenceLane => ({
  refId: "A",
  track: asTrackName("adam"),
  kind: "silence",
  bands: [[40, 41.5]] as TrackBand[],
  ...over,
});

const entry = (over: Partial<ResolvedEntry> = {}): ResolvedEntry => ({
  rule: "tau-cut-sound",
  speaker: "adam",
  s0: asRef(40),
  s1: asRef(41.5),
  message: "adam bleeds over the cut",
  op: "redact",
  at: "2026-07-18T00:00:00.000Z",
  id: "e-1",
  applied: [silenceLane()],
  ...over,
});

type NT = { mediaRefId?: string; offset?: number; duration?: number; gain?: number; speed?: number; suppressAutoMerge?: boolean; text?: string };
type RT = { type: string; tauId: string; newTaus: NT[] };

describe("computeRevert — redact (silence lanes)", () => {
  it("revert-restores: spacer slice → audio, length preserved, one rebuild", () => {
    // post-redact scene: [audio 0–40][spacer 1.5s][audio 41.5–100]
    const p = fakeProject([tau("t1", "A", 0, 40), tau("sp", undefined, 0, 1.5, 0), tau("t2", "A", 41.5, 58.5)]);
    const plan = computeRevert(p, entry());
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    const rts = plan.edits.filter((e) => e.type === "replaceTau") as RT[];
    expect(rts).toHaveLength(1);
    expect(rts[0].tauId).toBe("sp");
    // full-gap revert: the whole spacer becomes the displaced audio
    expect(rts[0].newTaus.map((n) => [n.mediaRefId ?? "spacer", n.offset, n.duration])).toEqual([["A", 40, 1.5]]);
    // ...carrying the redacted word's text from the RAW alignment (explicit — the
    // pre-edit formattedWords can't carve it back). The recording carries on flush after it
    // (t2 starts at 41.5), so the piece is mid-clip and does not end the paragraph: the undo's
    // re-join keeps whatever it ends with.
    expect((rts[0].newTaus[0] as { text?: string }).text).toBe("um ");
    expect(plan.edits.filter((e) => e.type === "rebuildSequenceAlignment")).toHaveLength(1);
  });

  it("a restored piece where its clip ended ends the paragraph, as a split carves it", () => {
    // post-redact scene: [audio 0–40][spacer 1.5s], nothing of the recording after it
    const p = fakeProject([tau("t1", "A", 0, 40), tau("sp", undefined, 0, 1.5, 0)]);
    const plan = computeRevert(p, entry());
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    const rts = plan.edits.filter((e) => e.type === "replaceTau") as RT[];
    expect((rts[0].newTaus[0] as { text?: string }).text).toBe("um\n");
  });

  it("round-trips: revert of a real redact batch restores the original taus", () => {
    const before = [tau("t1", "A", 0, 100)];
    const p = fakeProject(before);
    const redact = buildTrackRedactEdit(p, { op: "redact", clock: "track", track: trackByName(asTrackName("adam")), s0: asTrack(40), s1: asTrack(41.5) });
    const lanes = computeAppliedLanes(p, redact);
    // simulate the post-redact scene the live doc would hold
    const post = fakeProject([tau("t1", "A", 0, 40), tau("sp", undefined, 0, 1.5, 0), tau("t2", "A", 41.5, 58.5)]);
    const plan = computeRevert(post, entry({ applied: lanes }));
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    const rt = plan.edits.find((e) => e.type === "replaceTau") as RT;
    const total = (post.tracks[0].scene.timeline.superTau.taus as Tau[])
      .map((t) => (t.id === "sp" ? rt.newTaus.reduce((s, n) => s + (n.duration ?? 0), 0) : t.audioSegment!.duration!))
      .reduce((a, b) => a + b, 0);
    expect(total).toBeCloseTo(100, 6); // length-preserving, like the redact it reverts
  });

  it("containment: a span inside a MERGED gap re-opens exactly the span (spacer splits)", () => {
    // two adjacent redacts merged into one 3s silenced gap [40,43]; revert entry covers [41,42]
    const p = fakeProject([tau("t1", "A", 0, 40), tau("sp", undefined, 0, 3, 0), tau("t2", "A", 43, 57)]);
    const plan = computeRevert(p, entry({ s0: asRef(41), s1: asRef(42), applied: [silenceLane({ bands: [[41, 42]] as TrackBand[] })] }));
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    const rt = plan.edits.find((e) => e.type === "replaceTau") as RT;
    expect(rt.newTaus.map((n) => [n.mediaRefId ?? "spacer", n.duration])).toEqual([
      ["spacer", 1],
      ["A", 1],
      ["spacer", 1],
    ]);
    expect((rt.newTaus[1] as { offset?: number }).offset).toBe(41);
  });

  it("guard-greys-on-consumed-span: audible material inside the band → reason", () => {
    // a later edit restored [40,41.5] partially: audio now covers 40.5–41
    const p = fakeProject([
      tau("t1", "A", 0, 40),
      tau("s1", undefined, 0, 0.5, 0),
      tau("mid", "A", 40.5, 0.5),
      tau("s2", undefined, 0, 0.5, 0),
      tau("t2", "A", 41.5, 58.5),
    ]);
    const plan = computeRevert(p, entry());
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.reason).toMatch(/audible/);
  });

  it("multi-lane-atomic: one failing lane fails the whole plan", () => {
    // lane 1 (adam/trk-1) is fine; lane 2 (don/trk-2) has no spacer left (consumed)
    const p = fakeProject(
      [tau("t1", "A", 0, 40), tau("sp", undefined, 0, 1.5, 0), tau("t2", "A", 41.5, 58.5)],
      [tau("d1", "B", 0, 100)],
    );
    const plan = computeRevert(
      p,
      entry({
        applied: [silenceLane(), silenceLane({ refId: "B", track: asTrackName("don") })],
      }),
    );
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.reason).toMatch(/audible|changed/);
    // ...and the passing single lane alone still plans fine (the failure came from lane 2)
    const solo = computeRevert(p, entry());
    expect(solo.ok).toBe(true);
  });

  it("attribution: whole-batch fallback lanes must not revert from one row", () => {
    const p = fakeProject([tau("t1", "A", 0, 40), tau("sp", undefined, 0, 1.5, 0), tau("t2", "A", 41.5, 58.5)]);
    // entry's own span is nowhere near the lane bands → fallback-shaped applied data
    const plan = computeRevert(p, entry({ s0: asRef(900), s1: asRef(901), raw: undefined }));
    expect(plan.ok).toBe(false);
  });

  it("manual entries revert their whole recorded action", () => {
    const p = fakeProject([tau("t1", "A", 0, 40), tau("sp", undefined, 0, 1.5, 0), tau("t2", "A", 41.5, 58.5)]);
    const m: ManualEntry = { manual: true, id: "m-1", op: "silence-range", at: "2026-07-18T00:00:00.000Z", applied: [silenceLane()] };
    const plan = computeRevert(p, m);
    expect(plan.ok).toBe(true);
  });

  it("entries with no applied data (pre-slice-0) are unrevertible with a clear reason", () => {
    const p = fakeProject([tau("t1", "A", 0, 100)]);
    const plan = computeRevert(p, entry({ applied: undefined }));
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.reason).toMatch(/undo/);
  });

});

const cutLane = (plain: [number, number][], bands = plain as Band[]): CompCutLane => ({
  refId: "seq-1",
  comp: "main",
  kind: "cut",
  bands,
});
const cutEntry = (s0: number, s1: number, bands?: [number, number][]): ResolvedEntry => ({
  rule: "tau-filler",
  speaker: "adam",
  s0: asRef(s0),
  s1: asRef(s1),
  message: "free filler",
  op: "cut",
  at: "2026-07-18T00:00:00.000Z",
  id: "c-1",
  applied: [cutLane(bands ?? [[s0, s1]])],
});

describe("computeRevert — cut (comp lanes)", () => {
  it("full-gap revert extends the left clip across the band (re-merge), no rebuild", () => {
    // post-cut comp: [0–10][gap 10–12][12–100]
    const p = fakeCompProject([tau("c1", "seq-1", 0, 10), tau("c2", "seq-1", 12, 88)]);
    const plan = computeRevert(p, cutEntry(10, 12));
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.edits).toEqual([
      { type: "replaceTau", tauId: "c1", newTaus: [{ mediaRefId: "seq-1", offset: 0, duration: 12, speed: 1, gain: 1, suppressAutoMerge: true }] },
    ]);
  });

  it("adjacent cuts: both entries revert from the MERGED band; each re-opens exactly its span", () => {
    // cut1 [10,12] + cut2 [12,14] merged into one gap [10,14]
    const p = fakeCompProject([tau("c1", "seq-1", 0, 10), tau("c2", "seq-1", 14, 86)]);
    const first = computeRevert(p, cutEntry(10, 12));
    expect(first.ok).toBe(true);
    if (first.ok) {
      // left-aligned in the gap → extend c1 to end at 12, leaving [12,14] cut
      expect((first.edits[0] as RT).tauId).toBe("c1");
      expect((first.edits[0] as RT).newTaus).toEqual([
        { mediaRefId: "seq-1", offset: 0, duration: 12, speed: 1, gain: 1, suppressAutoMerge: true },
      ]);
    }
    const second = computeRevert(p, cutEntry(12, 14));
    expect(second.ok).toBe(true);
    if (second.ok) {
      // right-aligned → extend c2 leftward to start at 12, leaving [10,12] cut
      expect((second.edits[0] as RT).tauId).toBe("c2");
      expect((second.edits[0] as RT).newTaus).toEqual([
        { mediaRefId: "seq-1", offset: 12, duration: 88, speed: 1, gain: 1, suppressAutoMerge: true },
      ]);
    }
  });

  it("over-restoration guard: a batch-mate cut 100ms away is NOT restored by this row", () => {
    // One remove-pool write cut two fillers 100ms apart on one clip: the write's lane
    // carries both bands, and each finding's entry recorded that lane. Reverting the
    // FIRST row must re-open only its own span — the old pad-attribution restored the
    // neighbour's span too.
    const p = fakeCompProject([
      tau("c1", "seq-1", 0, 10),
      tau("cm", "seq-1", 10.5, 0.1),
      tau("c2", "seq-1", 11, 89),
    ]);
    const plan = computeRevert(p, cutEntry(10, 10.5, [[10, 10.5], [10.6, 11]]));
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.edits).toHaveLength(1);
    expect((plan.edits[0] as RT).tauId).toBe("c1");
    expect((plan.edits[0] as RT).newTaus[0]).toMatchObject({ mediaRefId: "seq-1", offset: 0, duration: 10.5 });
  });

  it("interior island: re-opens the span mid-gap as an inserted piece after the left clip", () => {
    // gap [10,20]; recorded band [14,16] sits strictly inside
    const p = fakeCompProject([tau("c1", "seq-1", 0, 10), tau("c2", "seq-1", 20, 80)]);
    const plan = computeRevert(p, cutEntry(14, 16));
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect((plan.edits[0] as RT).tauId).toBe("c1");
    expect((plan.edits[0] as RT).newTaus.map((n) => [n.offset, n.duration])).toEqual([
      [0, 10],
      [14, 2],
    ]);
  });

  it("guard: span partially restored by a later edit → greyed with the audible reason", () => {
    // a later edit brought back [11,13] inside the old [10,14] gap; entry band [10,12] overlaps it
    const p = fakeCompProject([tau("c1", "seq-1", 0, 10), tau("mid", "seq-1", 11, 2), tau("c2", "seq-1", 14, 86)]);
    const plan = computeRevert(p, cutEntry(10, 12));
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.reason).toMatch(/audible/);
  });

  it("an extension is carved from the clip's own text; an island carries EXPLICIT text rendered from the sequence words", () => {
    // An extension holds the clip: carveText keeps the clip's words as the clip had them and
    // takes the gained ones from the sequence. Rendering it all from the sequence gave the clip's
    // last word the sequence's separator, not the clip's (undo-comp-silence-exact.test.ts).
    // gap [10,12]; words: one inside the kept clip, one inside the removed band
    const words = [
      { bare: "kept", t: 5, e: 6 },
      { bare: "restored", t: 10.5, e: 11.5 },
    ];
    const p = fakeCompProject([tau("c1", "seq-1", 0, 10), tau("c2", "seq-1", 12, 88)], words);
    const plan = computeRevert(p, cutEntry(10, 12));
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect((plan.edits[0] as RT).newTaus[0]).toMatchObject({ offset: 0, duration: 12 });
    expect((plan.edits[0] as RT).newTaus[0].text).toBeUndefined();
    // gap [10,20]; the band [10.4,11.6] is an island: no clip text to carve, so it is rendered
    const q = fakeCompProject([tau("c1", "seq-1", 0, 10), tau("c2", "seq-1", 20, 80)], words);
    const island = computeRevert(q, cutEntry(10.4, 11.6));
    expect(island.ok).toBe(true);
    if (!island.ok) return;
    expect((island.edits[0] as RT).newTaus.map((n) => n.text)).toEqual([undefined, "restored "]);
  });

  it("guard: composition rearranged around the span → reason, no edits", () => {
    // a foreign same-ref clip sits between L and R in comp order
    const p = fakeCompProject([tau("c1", "seq-1", 0, 10), tau("far", "seq-1", 50, 10), tau("c2", "seq-1", 14, 30)]);
    const plan = computeRevert(p, cutEntry(10, 14));
    expect(plan.ok).toBe(false);
  });

  it("cut at comp start (no left clip): inserts the piece before the first clip", () => {
    const p = fakeCompProject([tau("c1", "seq-1", 5, 95)]);
    const plan = computeRevert(p, cutEntry(2, 4));
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect((plan.edits[0] as RT).newTaus.map((n) => [n.offset, n.duration])).toEqual([
      [2, 2],
      [5, 95],
    ]);
  });
});

describe("computeRevert — a lane it cannot place", () => {
  const manual = (...applied: AppliedLane[]): ManualEntry => ({ manual: true, id: "m-1", op: "x", at: "2026-07-18T00:00:00.000Z", applied });
  const p = { ...fakeProject([tau("t1", "A", 0, 40), tau("sp", undefined, 0, 1.5, 0), tau("t2", "A", 41.5, 58.5)]), compositions: fakeCompProject([tau("c1", "A", 0, 40), tau("c2", "A", 41.5, 58.5)]).compositions } as ResolvedProject;
  const anchor = { track: asTrackName("adam"), bands: [] };

  it("a cut with no bands is refused, not thrown on", () => {
    expect(computeRevert(p, manual({ ...cutLane([]), refId: "A", src: anchor }))).toMatchObject({ ok: false });
  });

  it("a cut whose anchor has no bands is placed by its own, not passed as done with nothing to do", () => {
    const q = { ...p, sequenceWordsById: new Map() } as ResolvedProject;
    expect(computeRevert(q, manual({ ...cutLane([[40, 41.5]]), refId: "A", src: anchor }))).toMatchObject({ ok: true, edits: [{ type: "replaceTau", tauId: "c1" }] });
  });

  it("a cut of a track does not re-open a composition that plays the same recording", () => {
    expect(computeRevert(p, manual({ refId: "A", track: asTrackName("adam"), kind: "cut", bands: [[40, 41.5]] as TrackBand[] }))).toMatchObject({ ok: false, reason: expect.stringContaining("track") as string });
  });

  it("a silence in a composition does not bring back a track's audio", () => {
    expect(computeRevert(p, manual({ refId: "A", comp: "main", kind: "silence", bands: [[40, 41.5]] as Band[] }))).toMatchObject({ ok: false, reason: expect.stringContaining("composition") as string });
  });
});

describe("computeRevert — the text of one band of several", () => {
  // two silences in one clip, one row per finding: each row holds its own band
  const p = { ...fakeProject([tau("t1", "A", 0, 10), tau("s1", undefined, 0, 1, 0), tau("t2", "A", 11, 29), tau("s2", undefined, 0, 1.5, 0), tau("t3", "A", 41.5, 58.5)]) };
  const both = silenceLane({ bands: [[10, 11], [40, 41.5]] as TrackBand[], text: ["Well, ", "Um, "] });
  const said = (lane: AppliedLane) => {
    const plan = computeRevert(p, entry({ applied: [lane] }));
    if (!plan.ok) throw new Error(plan.reason);
    return (plan.edits[0] as RT).newTaus[0].text;
  };
  it("comes back as it was", () => expect(said(both)).toBe("Um, "));
  it("comes back from a row that kept its band and every band's text (recorded before 2026-12-22)", () =>
    expect(said({ ...both, bands: [both.bands[1]] })).toBe("Um, "));
});
