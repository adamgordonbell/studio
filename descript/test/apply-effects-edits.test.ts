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
});
