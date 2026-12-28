import { asTrack } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import crypto from "node:crypto";
import { resolveProject, makeTau } from "../lib/doc-helpers.js";
import { computeClearEffectsEdits, computeEffectsEdits } from "../lib/apply-effects-edits.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { DescriptDocument, SequenceScene, Effect } from "../lib/types.js";

const COMPRESSOR_TYPE = "com.descript.webaudio.compressor";
const LIMITER_TYPE = "com.superpowered.limiter";

function makeScene(id: string, effects: Effect[] = []): SequenceScene {
  return {
    id,
    name: "Track",
    type: "sequence",
    effects,
    timeline: {
      id: crypto.randomUUID(),
      superTau: {
        id: crypto.randomUUID(),
        taus: [
          makeTau({ text: "hello\n", offset: asTrack(0), duration: 5 }),
        ],
      },
    },
  };
}

function makeEffect(type: string): Effect {
  return {
    id: crypto.randomUUID(),
    type,
    keyframes: [{ offset: 0, value: [1] }],
    isDisabled: false,
  };
}

function buildDoc(scenes: SequenceScene[]): DescriptDocument {
  return {
    id: crypto.randomUUID(),
    projectId: crypto.randomUUID(),
    mediaLibrary: { mediaRefs: [] },
    compositions: [],
    sequenceScenes: scenes,
  } as unknown as DescriptDocument;
}

describe("computeEffectsEdits", () => {
  it("adds both effects to a scene with no effects", () => {
    const scene = makeScene("scene-1");
    const doc = buildDoc([scene]);
    const project = resolveProject(doc);

    const { edits, stats } = computeEffectsEdits(project);

    expect(edits).toHaveLength(1);
    expect(edits[0].type).toBe("setSceneEffects");
    if (edits[0].type !== "setSceneEffects") return;
    expect(edits[0].sceneId).toBe("scene-1");

    const effects = edits[0].effects as Effect[];
    expect(effects).toHaveLength(2);
    expect(effects[0].type).toBe(COMPRESSOR_TYPE);
    expect(effects[1].type).toBe(LIMITER_TYPE);
    // Each effect should have a unique id
    expect(effects[0].id).toBeDefined();
    expect(effects[1].id).toBeDefined();
    expect(effects[0].id).not.toBe(effects[1].id);

    expect(stats).toEqual({ scenesModified: 1, scenesSkipped: 0, effectsAdded: 2 });
  });

  it("skips scene that already has both effects", () => {
    const scene = makeScene("scene-1", [
      makeEffect(COMPRESSOR_TYPE),
      makeEffect(LIMITER_TYPE),
    ]);
    const doc = buildDoc([scene]);
    const project = resolveProject(doc);

    const { edits, stats } = computeEffectsEdits(project);

    expect(edits).toHaveLength(0);
    expect(stats).toEqual({ scenesModified: 0, scenesSkipped: 1, effectsAdded: 0 });
  });

  it("adds only missing effect when one is present", () => {
    const existingCompressor = makeEffect(COMPRESSOR_TYPE);
    const scene = makeScene("scene-1", [existingCompressor]);
    const doc = buildDoc([scene]);
    const project = resolveProject(doc);

    const { edits, stats } = computeEffectsEdits(project);

    expect(edits).toHaveLength(1);
    if (edits[0].type !== "setSceneEffects") return;

    const effects = edits[0].effects as Effect[];
    // Should have existing compressor + new limiter
    expect(effects).toHaveLength(2);
    expect(effects[0].type).toBe(COMPRESSOR_TYPE);
    expect(effects[0].id).toBe(existingCompressor.id); // preserved existing
    expect(effects[1].type).toBe(LIMITER_TYPE);

    expect(stats).toEqual({ scenesModified: 1, scenesSkipped: 0, effectsAdded: 1 });
  });

  it("stats are correct with mixed scenes", () => {
    const scenes = [
      makeScene("scene-1"), // needs both
      makeScene("scene-2", [makeEffect(COMPRESSOR_TYPE), makeEffect(LIMITER_TYPE)]), // skip
      makeScene("scene-3", [makeEffect(LIMITER_TYPE)]), // needs compressor
    ];
    const doc = buildDoc(scenes);
    const project = resolveProject(doc);

    const { edits, stats } = computeEffectsEdits(project);

    expect(edits).toHaveLength(2);
    expect(stats).toEqual({ scenesModified: 2, scenesSkipped: 1, effectsAdded: 3 });
  });

  it("round-trips through applyEdits", () => {
    const scene = makeScene("scene-1");
    const doc = buildDoc([scene]);
    const project = resolveProject(doc);

    const { edits } = computeEffectsEdits(project);
    const result = applyEdits(project, edits);

    const resultScene = result.doc.sequenceScenes![0];
    expect(resultScene.effects).toHaveLength(2);
    expect(resultScene.effects![0].type).toBe(COMPRESSOR_TYPE);
    expect(resultScene.effects![1].type).toBe(LIMITER_TYPE);
  });
});

describe("computeClearEffectsEdits", () => {
  it("takes every effect off each track that has any, one edit a track, and then there is nothing to do", () => {
    const off = { ...makeEffect(LIMITER_TYPE), isDisabled: true };
    const project = resolveProject(buildDoc([makeScene("scene-1", [makeEffect(COMPRESSOR_TYPE), off]), makeScene("scene-2")]));
    const { edits, stats } = computeClearEffectsEdits(project);
    expect(edits).toEqual([{ type: "setSceneEffects", sceneId: "scene-1", effects: [] }]);
    expect(stats.tracks).toEqual([{ track: "Track", effects: ["compressor", "limiter (off)"] }]);
    const after = applyEdits(project, edits);
    expect(after.doc.sequenceScenes?.map((s) => s.effects?.length)).toEqual([0, 0]);
    expect(computeClearEffectsEdits(after).edits).toEqual([]);
  });

  describe("the clips whose level was set against the effects", () => {
    const volume = (...values: number[]) => ({ id: "v", type: "volume", isDisabled: false, keyframes: values.map((value, i) => ({ offset: i, value })) }) as unknown as Effect;
    const clip = (string: string, mediaRefId: string, duration: number, audio: object = {}, tau: object = {}) =>
      ({ id: crypto.randomUUID(), text: { string }, audioSegment: { mediaRefId, offset: 0, duration, speed: 1, gain: 1, effects: [], ...audio }, ...tau });
    /** a composition of `taus` over a sequence of one track, which has `effects` */
    const found = (taus: object[], effects: Effect[] = [makeEffect(COMPRESSOR_TYPE)]) => {
      const doc = buildDoc([makeScene("scene-1", effects)]);
      doc.mediaLibrary.mediaRefs = [
        { id: "S", displayName: "the talk", audio: { trackSceneIds: ["scene-1"] } },
        { id: "R", displayName: "pickup.wav", assetGuid: "g", audio: {} },
      ] as unknown as DescriptDocument["mediaLibrary"]["mediaRefs"];
      doc.compositions = [{ id: "c", name: "cut", timeline: { superTau: { id: "st", taus } } }] as unknown as DescriptDocument["compositions"];
      return computeClearEffectsEdits(resolveProject(doc)).stats.listen;
    };

    it("one with a volume of its own, and one that plays a recording directly, with where they are and how loud", () => {
      expect(found([
        clip("plain talk ", "S", 10), clip("turned up ", "S", 2, { effects: [volume(2)] }),
        clip("recorded later ", "R", 3), clip("and turned down", "R", 1, { gain: 0.5, effects: [volume(0.5)] }),
      ])).toEqual([
        { composition: "cut", from: 10, to: 12, text: "turned up", volume: [2, 2] },
        { composition: "cut", from: 12, to: 15, text: "recorded later", recording: "pickup.wav", volume: [1, 1] },
        { composition: "cut", from: 15, to: 16, text: "and turned down", recording: "pickup.wav", volume: [0.25, 0.25] },
      ]);
    });
    it("a volume that moves is its least and its most, and a clip in pieces is one row", () => {
      expect(found([clip("up and ", "S", 2, { effects: [volume(1, 3)] }), clip("one ", "R", 1), clip("two", "R", 1)])).toMatchObject([
        { from: 0, to: 2, volume: [1, 3] }, { from: 2, to: 4, text: "one two" },
      ]);
    });
    it("none that is muted, struck, or has its volume off", () => {
      expect(found([
        clip("talk ", "S", 5), clip("muted ", "R", 1, { gain: 0 }), clip("struck ", "R", 1, {}, { isBlocked: true }),
        clip("off ", "S", 1, { effects: [{ ...volume(2), isDisabled: true }] }),
      ])).toEqual([]);
    });
    it("none where nothing changes: no effect was on, or the composition does not play those tracks", () => {
      const taus = [clip("talk ", "S", 5), clip("later", "R", 1)];
      expect(found(taus, [{ ...makeEffect(LIMITER_TYPE), isDisabled: true }])).toEqual([]);
      expect(found([clip("later", "R", 1)])).toEqual([]);
    });
  });
});
