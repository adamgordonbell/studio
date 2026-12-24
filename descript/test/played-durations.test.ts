/** Lengths on clips that do not play at speed 1: a length the listener hears is told, asked for and
 *  limited in seconds as played, whatever it takes of the recording (lib/clock-types.ts, `PlayDur`). */
import { trackSegs } from "../lib/coordinate-clock.js";
import { describe, expect, it } from "vitest";
import { classifyGaps } from "../client/derive.js";
import { compositionSummaries } from "../cli/import-with-commits.js";
import { clipsOf as appClips, componentTime, refLookup, type RawScene } from "../lib/app-clips.js";
import { asComp, asRef, asTrack } from "../lib/clock-types.js";
import { makeTau, resolveProject } from "../lib/doc-helpers.js";
import { trimCommand } from "../lib/fst/row-command";
import { extractRemovedSpans } from "../lib/fst/removed-spans.js";
import { computeRevert } from "../lib/fst/revert.js";
import { historyRows } from "../lib/fst/panel-rows.js";
import type { ActionEntry } from "../lib/fst/resolved.js";
import { runRule } from "../lib/lint/index.js";
import { alignmentWordOverlongRule } from "../lib/lint/rules/alignment-word-overlong.js";
import { tauSuspectGapRule } from "../lib/lint/rules/tau-suspect-gap.js";
import { anchorToCompTime, compTimeToAnchor } from "../lib/music-beds.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { DescriptDocument, TrackTau } from "../lib/types.js";
import { clipsOf, compOf, FIXTURES, HOST } from "./edit-table-fixtures.js";

const at = (doc: DescriptDocument, clip: number, speed: number): DescriptDocument => {
  clipsOf(doc)[clip].audioSegment!.speed = speed;
  return doc;
};

describe("a music layer on a sped clip", () => {
  it.each([1, 2, 0.5])("starts where it was asked to, by the app's rule (speed %d)", (speed) => {
    const doc = at(FIXTURES.plain(), 1, speed);
    const p = resolveProject(doc), rc = p.compositions[0];
    const clips = appClips(compOf(doc) as unknown as RawScene, refLookup(doc));
    for (const t of [5.9, 6.7, 7.3, 8.1]) {
      const a = compTimeToAnchor(p, rc, asComp(t));
      const layer = { tauAnchor: { tauId: a.tauId, location: a.location }, offsetFromBaseTime: a.offsetFromBaseTime };
      expect(componentTime(clips.find((c) => c.tau.id === a.tauId)!, layer)).toBeCloseTo(t, 6);
      expect(anchorToCompTime(p, rc, a)).toBeCloseTo(t, 6);
    }
  });
});

/** The host's track, 1 s of its recording silenced at 4 s, played at `speed`. */
const silenced = (speed: number): DescriptDocument => {
  const doc = FIXTURES.plain();
  const st = doc.sequenceScenes![0].timeline.superTau;
  const [a] = st.taus;
  const piece = (id: string, offset: number, duration: number): TrackTau => ({ ...a, id, audioSegment: { ...a.audioSegment!, offset: asTrack(offset), duration, speed } });
  const spacer = { ...makeTau({ text: "\n", duration: 1 / speed, gain: 0 }), id: "gap" } as TrackTau;
  st.taus = [piece("a", 0, 4), spacer, piece("b", 5, 15)];
  return doc;
};

describe("the recording under a silence", () => {
  it.each([1, 2, 0.5])("is the length it plays times the speed of the clip it is in (speed %d)", (speed) => {
    const { taus } = silenced(speed).sequenceScenes![0].timeline.superTau;
    expect(extractRemovedSpans(taus)).toMatchObject([{ raw: [4, 5], ambiguous: false }]);
    expect(classifyGaps(trackSegs(taus))).toEqual(["redact"]);
  });
  it.each([1, 2, 0.5])("comes back in its place when part of it is undone, and nothing moves (speed %d)", (speed) => {
    const p = resolveProject(silenced(speed));
    const entry = { id: "e", at: "", op: "redact", manual: true, applied: [{ refId: HOST, track: "Host", kind: "silence", bands: [[4.4, 4.7]] }] } as unknown as ActionEntry;
    const plan = computeRevert(p, entry);
    if (!plan.ok) throw new Error(plan.reason);
    const taus = applyEdits(p, plan.edits).tracks[0].scene.timeline.superTau.taus;
    const segs = taus.map((t) => t.audioSegment!);
    expect(segs.map((s) => [s.mediaRefId ? s.offset : null, s.duration / (s.speed ?? 1)].map((x) => x && +x.toFixed(6)))).toEqual(
      [[0, 4 / speed], [null, 0.4 / speed], [4.4, 0.3 / speed], [null, 0.3 / speed], [5, 15 / speed]].map((r) => r.map((x) => x && +x.toFixed(6))),
    );
  });
});

it("a composition's length, as an import tells it to the app, is what it plays", () => {
  expect(compositionSummaries(at(FIXTURES.plain(), 1, 2)).map((c) => c.duration)).toEqual([5 + 2.5 + 3 + 5]);
});

describe("a gap in a sped clip", () => {
  /** four clips, the last with 6 s of its recording after its one word */
  const gap = (speed: number) => {
    const taus = [0, 20, 40, 60].map((t) => makeTau({ text: "so", offset: asRef(t), duration: t === 60 ? 7 : 1, mediaRefId: "r", ...(t === 60 ? { speed } : {}) }));
    const alignment = [0, 20, 40, 60].map((t) => ({ word: "so", startTime: t, endTime: t + 1 }));
    return { documentVersion: "1", projectId: "p", mediaLibrary: { mediaRefs: [{ id: "r", audio: { duration: 99 }, voiceover: { metadata: { alignment } } }] }, sequenceScenes: [], transcripts: [], compositions: [{ id: "c", name: "c", timeline: { id: "t", superTau: { id: "s", taus } } }] } as unknown as DescriptDocument;
  };
  it("is as long as it is heard, and one heard for under two seconds is none", () => {
    expect([1, 2, 4].map((s) => runRule(tauSuspectGapRule, gap(s), { mix: new Map([["r", { rms: new Float64Array(9900).fill(0.3), hz: 100 }]]) }).map((i) => [i.data.maxGap, i.message.split(" ")[0]]))).toEqual([[[6, "6.00s"]], [[3, "3.00s"]], []]);
  });
});

describe("a length the user reads is what is heard", () => {
  it("in History, of a cut in a sped clip", () => {
    const doc = at(FIXTURES.plain(), 1, 2), p = resolveProject(doc);
    const log = [{ id: "e", at: "", op: "cut", manual: true, applied: [{ refId: "seq", comp: "cut", kind: "cut", bands: [[6, 7]], clip: { audioSegment: { speed: 2 } } }] }] as unknown as ActionEntry[];
    const [row] = historyRows({ project: p, comp: p.compositions[0], compName: "cut", log, ignores: [], revertPlan: () => ({ ok: false, reason: "" }) });
    expect(row).toMatchObject({ seconds: 0.5, message: "cut — cut 0.50s" });
  });
  it("on the status line, of an edge pulled out of a sped clip", () => {
    expect(trimCommand({ tauId: "a", edge: "end", toSrcTime: 12, orig: 10, speed: 2 }, "cut").ok).toBe("extended clip end (+1.00s)");
  });
  it("in a clip that plays past its text", () => {
    const taus = [0, 20, 40, 60].map((t) => makeTau({ text: "so", offset: asRef(t), duration: t === 60 ? 30 : 1, mediaRefId: "r", ...(t === 60 ? { speed: 2 } : {}) }));
    const alignment = [0, 20, 40, 60].map((t) => ({ word: "so", startTime: t, endTime: t === 60 ? 90 : t + 1 }));
    const doc = { documentVersion: "1", projectId: "p", mediaLibrary: { mediaRefs: [{ id: "r", audio: { duration: 99 }, voiceover: { metadata: { alignment } } }] }, sequenceScenes: [], transcripts: [], compositions: [{ id: "c", name: "c", timeline: { id: "t", superTau: { id: "s", taus } } }] } as unknown as DescriptDocument;
    expect(runRule(alignmentWordOverlongRule, doc)[0].data.plays).toEqual([{ tauId: taus[3].id, comp: "c", plays: 15, past: 14 }]);
  });
});
