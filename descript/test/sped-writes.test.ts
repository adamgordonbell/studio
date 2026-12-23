/** No write reaches a clip that plays at another speed (lib/fst/sped-writes.ts), except to put it back. */
import { expect, it } from "vitest";
import { SPED_WHY } from "../lib/fst/sped-clips.js";
import { planWrite, type PlanInputs } from "../lib/fst/write-plan.js";
import type { WriteRequest } from "../lib/fst/write-request.js";
import { buildTrackRedactBatchEdits, buildTrackRedactEdit, buildTrackRedactRangeEdits, keptPiecesAfterCuts } from "../lib/fst/edits.js";
import { absorbOfferFor } from "../lib/fst/absorb.js";
import { asRef, asSeq, asTrack } from "../lib/clock-types.js";
import { resolveProject } from "../lib/doc-helpers.js";
import type { DescriptDocument } from "../lib/types.js";
import { asTrackName, trackByName } from "../lib/id-types.js";
import { clipsOf, CUT, FIXTURES } from "./edit-table-fixtures.js";

const at = (doc: DescriptDocument): PlanInputs => ({ projectId: "p", project: resolveProject(doc), comp: CUT, log: () => [], ignores: () => [], labelsFor: () => null });
/** Why the write was refused; null when it was planned. */
const why = (r: WriteRequest, doc: DescriptDocument, more: Partial<PlanInputs> = {}): string | null => {
  try {
    planWrite(r, { ...at(doc), ...more });
    return null;
  } catch (e) {
    return (e as Error).message;
  }
};
const edit = (e: object): WriteRequest => ({ kind: "edit", edit: e as never });
const mute = (s0: number, clock: "seq" | "track" = "seq") => edit({ op: "redact", clock, track: trackByName(asTrackName("host")), s0, s1: s0 + 1 });

/** the composition's second clip (sequence 5 to 10 s) at double speed */
const spedCut = (): DescriptDocument => {
  const doc = FIXTURES.plain();
  clipsOf(doc)[1].audioSegment!.speed = 2;
  return doc;
};
/** the host's recording at double speed on its track */
const spedTrack = (): DescriptDocument => {
  const doc = FIXTURES.plain();
  for (const t of doc.sequenceScenes![0].timeline.superTau.taus) if (t.audioSegment?.mediaRefId) t.audioSegment.speed = 2;
  return doc;
};

it("a silence inside a sped clip of a track is refused: it would move every later word", () => {
  for (const r of [mute(1), mute(1, "track"), { kind: "silence-range", range: { track: trackByName(asTrackName("host")), s0: 1, s1: 2 } } as unknown as WriteRequest])
    expect([why(r, spedTrack()), why(r, FIXTURES.plain())]).toEqual([SPED_WHY, null]);
});

it("a write to a sped clip of the composition is refused, one beside it is not", () => {
  const [, sped, next] = clipsOf(FIXTURES.plain()).map((t) => t.id);
  const comp = CUT;
  const cases: [WriteRequest, string | null][] = [
    [edit({ op: "trim", comp, tauId: sped, edge: "end", toSrcTime: 9 }), SPED_WHY],
    [edit({ op: "trim", comp, tauId: next, edge: "end", toSrcTime: 14 }), null],
    [edit({ op: "remove-taus", comp, tauIds: [next, sped] }), SPED_WHY],
    [edit({ op: "cut", comp, s0: 6, s1: 7, refId: "seq" }), SPED_WHY],
    // on the composition's clock it plays from 5 to 7.5 s
    [{ kind: "delete-range", range: { comp, t0: 7, t1: 9 } } as unknown as WriteRequest, SPED_WHY],
    [{ kind: "delete-range", range: { comp, t0: 8, t1: 9 } } as unknown as WriteRequest, null],
  ];
  for (const [r, said] of cases) expect(why(r, spedCut()), JSON.stringify(r)).toBe(said);
});

it("a silence under a sped clip of the write's own composition is refused, on either clock", () => {
  expect([mute(6), mute(6, "track"), mute(1), mute(10)].map((r) => why(r, spedCut()))).toEqual([SPED_WHY, SPED_WHY, null, null]);
  expect(why(mute(6), spedCut(), { comp: undefined })).toBeNull();
});

it("the builders refuse it too, for a caller that never asks the server", () => {
  const p = resolveProject(spedTrack());
  const heard = { track: trackByName(asTrackName("host")), s0: asSeq(1), s1: asSeq(2) };
  const onTrack = { track: trackByName(asTrackName("host")), s0: asTrack(1), s1: asTrack(2) };
  expect(() => buildTrackRedactEdit(p, { op: "redact", clock: "track", ...onTrack })).toThrow(SPED_WHY);
  expect(() => buildTrackRedactRangeEdits(p, heard)).toThrow(SPED_WHY);
  expect(buildTrackRedactBatchEdits(p, [onTrack])).toMatchObject({ edits: [], applied: 0, skipped: [{ reason: SPED_WHY }] });
});

it("the sweeps the server lets through count a sped clip's own seconds", () => {
  const [a, sped] = clipsOf(spedCut());
  // a filler cut out of it: two pieces of the recording, still at its speed
  expect(keptPiecesAfterCuts(sped, [{ s0: asRef(6), s1: asRef(7) }])).toMatchObject([{ offset: 5, duration: 1, speed: 2 }, { offset: 7, duration: 3, speed: 2 }]);
  // a sliver before it: it gives back the time the sliver took, which is twice that of its recording
  const ref = sped.audioSegment!.mediaRefId!;
  const sliver = { ...a, audioSegment: { ...a.audioSegment!, offset: asRef(12), duration: 0.25 } };
  const quiet = { [ref]: [{ kind: "silence" as const, start: asRef(4), end: asRef(5) }, { kind: "silence" as const, start: asRef(12), end: asRef(13) }] };
  expect(absorbOfferFor([sliver, sped], sliver.id, quiet)).toMatchObject({ edge: "start", toSrcTime: 4.5, gainS: 0.25 });
});
