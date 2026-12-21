/**
 * lint-tau-overhang.test.ts — the per-track gate.
 *
 * tau-overhang flags a comp tau whose audio extends past its last (malformed,
 * overlong) alignment word. The gate added here: only assert when redacting one
 * track WON'T fix it — i.e. the KEPT speaker is itself loud across the overshoot.
 * A quiet kept track means the overshoot is benign dead air OR the other speaker
 * bleeding through (a tau-cut-sound row on the other speaker) — neither is overhang's to trim.
 */

import { describe, it, expect } from "vitest";
import { tauOverhangRule } from "../lib/lint/rules/tau-overhang";
import type { DescriptDocument } from "../lib/types";
import type { TrackEnergy } from "../lib/audio/resolve-energy";
import { asTrackName } from "../lib/id-types";
import { runRule } from "../lib/lint/inputs";

const REF = "ref-1";

// A tau [0,10] whose last alignment word "b" is overlong (raw 9.5s): clamps to
// 2.5s, so the overshoot region is [2.55, 10] — well past SLACK.
function buildDoc(): DescriptDocument {
  const scene = {
    id: "scene-1",
    name: "comp-1",
    timeline: {
      superTau: {
        taus: [{
          id: "tau-1",
          text: { string: "a b", attributes: [] },
          audioSegment: { mediaRefId: REF, offset: 0, duration: 10, gain: 1, speed: 1 },
        }],
      },
    },
  };
  return {
    documentVersion: 1,
    projectId: "test",
    mediaLibrary: {
      mediaRefs: [{
        id: REF,
        voiceover: { metadata: { alignment: [
          { word: "a", startTime: 0, endTime: 0.5 },
          { word: "b", startTime: 0.5, endTime: 10.0 }, // overlong: raw 9.5s
        ] } },
      } as never],
    },
    compositions: [scene] as never,
    sequenceScenes: [],
    transcripts: [],
  } as DescriptDocument;
}

// hz=100, 10s. `regions` overwrite the default-0 rms; outside them = silence.
function makeTrack(name: string, regions: { from: number; to: number; val: number }[]): TrackEnergy {
  const hz = 100;
  const rms = new Float64Array(10 * hz);
  for (const r of regions) {
    for (let i = Math.round(r.from * hz); i < Math.round(r.to * hz) && i < rms.length; i++) rms[i] = r.val;
  }
  return { speakerId: name, name: asTrackName(name), rms, hz, threshold: 0.01, words: [] };
}

const BODY = { from: 2.25, to: 2.55, val: 0.5 };   // voiced tail → picks the kept speaker
const OVERSHOOT = { from: 2.55, to: 10, val: 0.5 }; // loud across the overshoot
const QUIET = { from: 2.55, to: 10, val: 0.0001 };  // ~ -80 dB → silent

describe("tau-overhang per-track gate", () => {
  it("flags when the kept speaker is loud across the overshoot (its own bogus audio)", () => {
    const adam = makeTrack("adam", [BODY, OVERSHOOT]); // voiced tail + loud overshoot
    const don = makeTrack("don", [QUIET]);
    const issues = runRule(tauOverhangRule, buildDoc(), { tracks: [adam, don] });
    expect(issues).toHaveLength(1);
    expect(issues[0].message).toContain("kept adam");
    expect(issues[0].message).toContain("genuine");
  });

  it("suppresses when the kept speaker is quiet but the OTHER track is loud (redact-other bleed)", () => {
    const adam = makeTrack("adam", [BODY, QUIET]);          // owns the tail, silent in overshoot
    const don = makeTrack("don", [{ from: 2.55, to: 10, val: 0.5 }]); // bleeds loud over the overshoot
    const issues = runRule(tauOverhangRule, buildDoc(), { tracks: [adam, don] });
    expect(issues).toHaveLength(0);
  });

  it("suppresses benign dead air (kept speaker quiet, nothing loud)", () => {
    const adam = makeTrack("adam", [BODY, QUIET]);
    const don = makeTrack("don", [QUIET]);
    const issues = runRule(tauOverhangRule, buildDoc(), { tracks: [adam, don] });
    expect(issues).toHaveLength(0);
  });

  it("falls back to flagging when no per-track energy is available", () => {
    const issues = runRule(tauOverhangRule, buildDoc());
    expect(issues).toHaveLength(1);
    expect(issues[0].rule).toBe("tau-overhang");
  });
});
