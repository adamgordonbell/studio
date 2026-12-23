/**
 * comp-video-card-no-source — a video composition's card must show a picture through a layer
 * sourced from the composition itself and aimed at a scene with video; and setVideoCardSource,
 * the fix that re-points / re-targets / fills such a card.
 */

import { asRef } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { compVideoCardNoSourceRule } from "../lib/lint/rules/comp-video-card-no-source.js";
import { collectFixEdits, runLint } from "../lib/lint/index.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { makeTau, resolveProject } from "../lib/doc-helpers.js";
import type {
  CardBoundaryComponent,
  CardBoundaryLayer,
  Composition,
  DescriptDocument,
  SequenceScene,
} from "../lib/types.js";
import { runRule } from "../lib/lint/inputs.js";

const HD = { width: 1920, height: 1080, framerateNumerator: 30000, framerateDenominator: 1001 };

function scene(id: string, video = true): SequenceScene {
  return {
    id,
    name: id,
    type: "sequence",
    timeline: { id: `tl-${id}`, superTau: { id: `st-${id}`, taus: [] } },
    ...(video ? { videoMetadata: HD } : {}),
  } as SequenceScene;
}

function layer(sourceSceneId: string, sequenceSceneId: string, isHidden = false): CardBoundaryLayer {
  return {
    id: `layer-${Math.random().toString(36).slice(2)}`,
    effects: [],
    isHidden,
    isLocked: false,
    sourceSceneId,
    sequenceSceneId,
  };
}

/** A video composition with one tau and one card per entry of `cardLayers`. */
function videoComp(id: string, cardLayers: CardBoundaryLayer[][], video = true): Composition {
  const tau = makeTau({ text: "hello\n", duration: 1.0, mediaRefId: "ref-1", offset: asRef(0) });
  return {
    id,
    name: id,
    isVideo: video,
    ...(video ? { videoMetadata: HD } : {}),
    timeline: {
      id: `tl-${id}`,
      superTau: { id: `st-${id}`, taus: [tau] },
      cards: {
        id: `cards-${id}`,
        type: "cardTrack",
        components: cardLayers.map(
          (layers, i) =>
            ({
              type: "cardBoundaryComponent",
              id: `${id}-card-${i}`,
              tauAnchor: { tauId: tau.id, location: 0 },
              sortTiebreaker: 0.001 + i * 0.001,
              layers,
            }) as CardBoundaryComponent,
        ),
      },
    },
  } as Composition;
}

function doc(compositions: Composition[], sequenceScenes: SequenceScene[] = [scene("cam")]): DescriptDocument {
  return {
    documentVersion: "134.0.0",
    projectId: "test-project-id",
    mediaLibrary: { mediaRefs: [] },
    compositions,
    sequenceScenes,
    transcripts: [],
  } as DescriptDocument;
}

const check = (d: DescriptDocument) => runRule(compVideoCardNoSourceRule, d);

describe("comp-video-card-no-source: check", () => {
  it("is quiet on a card with a visible self-sourced layer showing a video scene", () => {
    expect(check(doc([videoComp("vid", [[layer("vid", "cam")]])]))).toEqual([]);
  });

  it("ignores audio-only compositions", () => {
    expect(check(doc([videoComp("aud", [[]], false)]))).toEqual([]);
  });

  it("flags a card with no layers", () => {
    const issues = check(doc([videoComp("vid", [[layer("vid", "cam")], []])]));
    expect(issues).toHaveLength(1);
    expect(issues[0].message).toMatch(/card 1 .*no picture layer/);
    expect(issues[0].fixable).toBe(true);
    expect(issues[0].data).toEqual({ compositionId: "vid", cardId: "vid-card-1", sequenceSceneId: "cam" });
  });

  it("flags a layer still sourced from the composition it was copied from", () => {
    const issues = check(doc([videoComp("copy", [[layer("original", "cam")]])]));
    expect(issues).toHaveLength(1);
    expect(issues[0].message).toMatch(/sourced from another scene \(original\)/);
  });

  it("flags a layer aimed at a scene with no video, and one with only hidden layers", () => {
    const d = doc(
      [videoComp("vid", [[layer("vid", "mic")], [layer("vid", "cam", true)]])],
      [scene("cam"), scene("mic", false)],
    );
    const issues = check(d);
    expect(issues.map((i) => i.message)).toEqual([
      expect.stringMatching(/card 0 .*shows scene mic, which has no video/),
      expect.stringMatching(/card 1 .*all 1 layer\(s\) hidden/),
    ]);
  });

  it("prefers the scene the composition's other cards use over the document default", () => {
    const d = doc([videoComp("vid", [[layer("vid", "cam2")], []])], [scene("cam"), scene("cam2")]);
    const [issue] = check(d);
    expect((issue.data as { sequenceSceneId: string }).sequenceSceneId).toBe("cam2");
  });

  it("is not fixable when the project has no video scene", () => {
    const [issue] = check(doc([videoComp("vid", [[]])], [scene("mic", false)]));
    expect(issue.fixable).toBe(false);
    expect(issue.message).toMatch(/no video scene in the project/);
  });
});

describe("comp-video-card-no-source: fix (setVideoCardSource)", () => {
  function fixed(d: DescriptDocument): DescriptDocument {
    const result = runLint(d, [compVideoCardNoSourceRule]);
    const project = resolveProject(d);
    const edits = collectFixEdits(result, project, [compVideoCardNoSourceRule]);
    return applyEdits(project, edits).doc;
  }
  const cardLayers = (d: DescriptDocument, compId: string, i: number) =>
    (d.compositions.find((c) => c.id === compId)!.timeline.cards!.components[i] as CardBoundaryComponent).layers ?? [];

  it("re-points a copied layer at the composition it now belongs to, keeping the layer", () => {
    const original = layer("original", "cam");
    const out = fixed(doc([videoComp("copy", [[original]])]));
    const layers = cardLayers(out, "copy", 0);
    expect(layers).toHaveLength(1);
    expect(layers[0].id).toBe(original.id);
    expect(layers[0].sourceSceneId).toBe("copy");
    expect(layers[0].sequenceSceneId).toBe("cam");
    expect(check(out)).toEqual([]);
  });

  it("re-targets a self-sourced layer aimed at a scene with no video", () => {
    const out = fixed(doc([videoComp("vid", [[layer("vid", "mic")]])], [scene("cam"), scene("mic", false)]));
    const layers = cardLayers(out, "vid", 0);
    expect(layers).toHaveLength(1);
    expect(layers[0].sequenceSceneId).toBe("cam");
    expect(check(out)).toEqual([]);
  });

  it("adds a full-frame layer to a card with none, sized from the scene", () => {
    const out = fixed(doc([videoComp("vid", [[layer("vid", "cam")], []])]));
    const layers = cardLayers(out, "vid", 1);
    expect(layers).toHaveLength(1);
    expect(layers[0].sourceSceneId).toBe("vid");
    expect(layers[0].sequenceSceneId).toBe("cam");
    const box = (layers[0].effects.find((e) => e.type === "box") as { keyframes: { value: unknown }[] }).keyframes[0]
      .value;
    expect(box).toEqual({ width: 1, height: 0.5625 });
    expect(check(out)).toEqual([]);
  });

  it("produces no edits for the unfixable case", () => {
    const d = doc([videoComp("vid", [[]])], [scene("mic", false)]);
    const result = runLint(d, [compVideoCardNoSourceRule]);
    expect(collectFixEdits(result, resolveProject(d), [compVideoCardNoSourceRule])).toEqual([]);
  });

  it("refuses a scene that is not a video scene", () => {
    const d = doc([videoComp("vid", [[]])], [scene("cam"), scene("mic", false)]);
    expect(() =>
      applyEdits(resolveProject(d), [
        { type: "setVideoCardSource", compositionId: "vid", cardId: "vid-card-0", sequenceSceneId: "mic" },
      ]),
    ).toThrow(/not a video scene/);
  });
});
