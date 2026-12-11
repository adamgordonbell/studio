/**
 * crosstalk-turn-clock.test.ts — turn features are measured on the SEQUENCE clock.
 *
 * Both tracks' scenes cut source [10, 12], so sequence t ≥ 10 plays source t + 2. The
 * interloper says "yeah" under the holder (source 9.5–9.9), then carries on at source
 * 12.1 — 2.2s later in the source, but only 0.2s later as heard. The holder stops at
 * 9.9. On the sequence clock that is a takeover (iExt ≈ 2.6s); read on the source clock
 * the chain would break and it would read as a yield.
 */

import { describe, it, expect, vi } from "vitest";
import type { ResolvedProject, Tau, DescriptDocument } from "../lib/types.js";
import type { TrackEnergy } from "../lib/audio/resolve-energy.js";
import { trackWords } from "../lib/audio/resolve-energy.js";
import { asTrackName } from "../lib/id-types";
import { runRule } from "../lib/lint/inputs.js";

const HZ = 100;
const LEN = 20;
const SPANS: Record<string, [number, number][]> = {
  hh: [[5, 9.9]],
  ii: [
    [9.5, 9.9], // "yeah" under hh
    [12.1, 14.5], // carries on — right after the cut as heard
  ],
};
const wordsOf = (spans: [number, number][]) => {
  const out: { t: number; e: number }[] = [];
  for (const [a, b] of spans) for (let t = a; t < b - 1e-9; t += 0.5) out.push({ t, e: Math.min(b, t + 0.45) });
  return out;
};
const SPK: Record<string, string> = { sH: "hh", sI: "ii" };
const mkTrack = (ref: string, speakerId: string): ResolvedProject["tracks"][number] =>
  ({
    scene: {
      id: `scene-${ref}`,
      name: ref,
      timeline: {
        superTau: {
          taus: [
            { id: `a-${ref}`, audioSegment: { mediaRefId: ref, offset: 0, duration: 10 } },
            { id: `b-${ref}`, audioSegment: { mediaRefId: ref, offset: 12, duration: LEN - 12 } }, // source 10–12 cut
          ],
        },
      },
    },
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
const { tauCrosstalkRule, tauContinuerRule } = await import("../lib/lint/rules/tau-crosstalk.js");

function energy(name: string): TrackEnergy {
  const rms = new Float64Array(LEN * HZ).fill(0.0001);
  for (const [a, b] of SPANS[name]) for (let i = Math.round(a * HZ); i < Math.round(b * HZ); i++) rms[i] = 0.3;
  const words = wordsOf(SPANS[name]).map((w, k) => ({ ...w, w: `${name}${k}` }));
  return { speakerId: name, name: asTrackName(name), rms, hz: HZ, threshold: 0.01, words: trackWords(words) };
}
const clip = (offset: number): Tau => ({ id: `SEQ@${offset}`, audioSegment: { mediaRefId: "SEQ", offset, duration: 3 } }) as unknown as Tau;
const DOC = { compositions: [{ name: "c", timeline: { superTau: { taus: [0, 3, 6, 9, 12].map(clip) } } }] } as unknown as DescriptDocument;
const tracks = [energy("hh"), energy("ii")];

describe("turn features across a scene cut", () => {
  it("chains the interloper's words on the sequence clock: a takeover, not a yield", () => {
    const issues = [...runRule(tauCrosstalkRule, DOC, { tracks }), ...runRule(tauContinuerRule, DOC, { tracks })];
    expect(issues).toHaveLength(1);
    const d = issues[0].data as { turn: string; turnSub?: string; holder: string; turnFeatures: { iExt: number; lead: number } };
    expect(issues[0].rule).toBe("tau-crosstalk");
    expect(d.holder).toBe("hh");
    expect(d.turn).toBe("floor-switch");
    expect(d.turnSub).toBe("takeover");
    expect(d.turnFeatures.iExt).toBeGreaterThan(2); // source-clock reading would be ~0
    expect(d.turnFeatures.lead).toBeLessThan(0.1);
  });
});
