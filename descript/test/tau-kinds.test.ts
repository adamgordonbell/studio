/**
 * The kinds of tau (lib/types.ts) as the compiler holds them: a spacer or a text-only clip is
 * never taken for a recording's clip. Each `@ts-expect-error` is the assertion; the runs only
 * check the guards against the three shapes the app writes.
 */
import { describe, expect, it } from "vitest";
import { asRef } from "../lib/clock-types.js";
import { compClipWordsOrStandIn } from "../lib/comp-words.js";
import { spacerSpec } from "../lib/spacer.js";
import { buildSpecText } from "../lib/store/clip-text.js";
import { isRecordingSpec, type Edit, type RecordingSpec } from "../lib/store/types.js";
import { audioTauAt, isAudioTau, isTimedTau, type AudioTau, type ResolvedProject, type Tau, type TimedTau } from "../lib/types.js";

const text = { string: "\n", attributes: [] };
const clip: Tau = { id: "clip", text, audioSegment: { mediaRefId: "r", offset: asRef(1), duration: 2 } };
const spacer: Tau = { id: "spacer", text, audioSegment: { offset: asRef(0), duration: 2, gain: 0 } };
const script: Tau = { id: "script", text, isScriptClip: true };

const recording: RecordingSpec = { mediaRefId: "r", offset: asRef(1), duration: 2 };

describe("tau kinds", () => {
  it.each([[clip, true, true], [spacer, true, false], [script, false, false]])("$id", (tau, timed, audio) => {
    expect([isTimedTau(tau), isAudioTau(tau)]).toEqual([timed, audio]);
  });

  it("a plan that names a clip by its place gets a recording's clip, or an error that says which", () => {
    expect(audioTauAt([spacer, clip], 1)).toBe(clip);
    expect(() => audioTauAt([spacer, clip], 0)).toThrow("clip #0 of 2 is not a recording's clip");
    expect(() => audioTauAt([clip], 3)).toThrow("clip #3 of 1");
  });

  it("does not compile where the kind is not known", () => {
    const uses = (tau: Tau, timed: TimedTau) => {
      // @ts-expect-error a tau may have no audio
      const a: TimedTau = tau;
      // @ts-expect-error a timed tau may be a spacer
      const b: AudioTau = timed;
      // @ts-expect-error a text-only clip has no words of a recording to stand in
      const c = compClipWordsOrStandIn(tau, []);
      return [a, b, c, isAudioTau(tau) && tau.audioSegment.mediaRefId.length];
    };
    expect(uses).toBeTypeOf("function");
  });

  it("a spec for silence or for a line with no audio cannot be built as a recording's clip", () => {
    const uses = (project: ResolvedProject): Edit[] => [
      // @ts-expect-error a composition is not built from silence
      { type: "addComposition", name: "new", specs: [spacerSpec(2)] },
      // @ts-expect-error a clip of a recording says how long it is
      { type: "addComposition", name: "new", specs: [{ mediaRefId: "r", offset: 0 }] },
      { type: "addComposition", name: "new", specs: [recording, { text: "a line\n" }] },
      // @ts-expect-error silence has no words of a recording
      { type: "addComposition", name: buildSpecText(project, spacerSpec(2)), specs: [] },
      // @ts-expect-error nor has a line with no audio
      { type: "addComposition", name: buildSpecText(project, { text: "a line\n" }), specs: [] },
    ];
    expect(uses).toBeTypeOf("function");
    expect([recording, spacerSpec(2), { text: "a line\n" }].map((s) => isRecordingSpec(s))).toEqual([true, false, false]);
    expect(isRecordingSpec(recording, "other")).toBe(false);
  });
});
