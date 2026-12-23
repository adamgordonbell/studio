import { asRef } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { computeCopyCompositionEdits } from "../lib/copy-composition-edits.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { makeTau, resolveProject } from "../lib/doc-helpers.js";
import type { DescriptDocument, Composition, TauAnchor } from "../lib/types.js";

// --- Helpers ---

function minimalDoc(overrides: Partial<DescriptDocument> = {}): DescriptDocument {
  return {
    documentVersion: "134.0.0",
    projectId: "test-project-id",
    mediaLibrary: { mediaRefs: [] },
    compositions: [],
    transcripts: [],
    ...overrides,
  };
}

function makeComposition(opts: {
  name?: string;
  taus?: ReturnType<typeof makeTau>[];
  cards?: { id: string; type: string; components: Record<string, unknown>[] };
  pins?: { id: string; type: string; components: Record<string, unknown>[] };
  cues?: { id: string; type: string; components: Record<string, unknown>[] };
  noAudioTrack?: { id: string; type: string; components: Record<string, unknown>[] };
} = {}): Composition {
  const taus = opts.taus ?? [
    makeTau({ text: "hello\n", duration: 1.0, mediaRefId: "ref-1", offset: asRef(0) }),
  ];
  return {
    id: "comp-original",
    name: opts.name ?? "Original",
    timeline: {
      id: "tl-original",
      superTau: { id: "st-original", taus },
      ...(opts.cards ? { cards: opts.cards } : {}),
      ...(opts.pins ? { pins: opts.pins } : {}),
      ...(opts.cues ? { cues: opts.cues } : {}),
      ...(opts.noAudioTrack ? { noAudioTrack: opts.noAudioTrack } : {}),
    },
  } as Composition;
}

/** Run copy through the store path: computeEdits → applyEdits */
function copyViaStore(
  doc: DescriptDocument,
  compositionName: string,
  newName?: string,
): { result: ReturnType<typeof applyEdits>; doc: DescriptDocument } {
  const project = resolveProject(doc);
  const { edits } = computeCopyCompositionEdits(project, compositionName, newName);
  const result = applyEdits(project, edits);
  return { result, doc: result.doc };
}

// --- Tests ---

describe("copyComposition (store path)", () => {
  describe("basic clone", () => {
    it("adds a new composition to the document", () => {
      const taus = [
        makeTau({ text: "hello\n", duration: 1.0, mediaRefId: "ref-1", offset: asRef(0) }),
        makeTau({ text: "world\n", duration: 2.0, mediaRefId: "ref-1", offset: asRef(1.0) }),
        makeTau({ text: "!\n", duration: 0.5, mediaRefId: "ref-1", offset: asRef(3.0) }),
      ];
      const doc = minimalDoc({ compositions: [makeComposition({ taus })] });

      const { doc: result } = copyViaStore(doc, "Original");
      expect(result.compositions).toHaveLength(2);
    });

    it("gives the copy a different ID than the original", () => {
      const doc = minimalDoc({ compositions: [makeComposition()] });

      const { doc: result } = copyViaStore(doc, "Original");
      const [original, copy] = result.compositions;
      expect(copy.id).not.toBe(original.id);
    });

    it("uses the provided newName", () => {
      const doc = minimalDoc({ compositions: [makeComposition()] });

      const { doc: result } = copyViaStore(doc, "Original", "My Copy");
      expect(result.compositions[1].name).toBe("My Copy");
    });

    it("defaults name to '<original> (copy)' when no newName given", () => {
      const doc = minimalDoc({ compositions: [makeComposition()] });

      const { doc: result } = copyViaStore(doc, "Original");
      expect(result.compositions[1].name).toBe("Original (copy)");
    });

    // copy-composition refuses a name already taken by checking stats.newComposition
    it.each([["Original", undefined], ["original", undefined], ["orig", undefined], ["orig", "My Copy"]])(
      "says beforehand what the copy of %j named %j will be called",
      (typed, newName) => {
        const doc = minimalDoc({ compositions: [makeComposition()] });
        const { stats } = computeCopyCompositionEdits(resolveProject(doc), typed, newName);
        const { doc: result } = copyViaStore(doc, typed, newName);
        expect(stats.newComposition).toBe(result.compositions[1].name);
        expect(stats.sourceComposition).toBe("Original");
      },
    );

    it("gives all taus in the copy fresh IDs", () => {
      const taus = [
        makeTau({ text: "a\n", duration: 1.0 }),
        makeTau({ text: "b\n", duration: 1.0 }),
      ];
      const doc = minimalDoc({ compositions: [makeComposition({ taus })] });

      const { doc: result } = copyViaStore(doc, "Original");
      const originalTauIds = result.compositions[0].timeline.superTau.taus.map(t => t.id);
      const copyTauIds = result.compositions[1].timeline.superTau.taus.map(t => t.id);

      for (const copyId of copyTauIds) {
        expect(originalTauIds).not.toContain(copyId);
      }
    });

    it("preserves tau content (text, duration, offset, mediaRefId)", () => {
      const taus = [
        makeTau({ text: "hello\n", duration: 2.5, mediaRefId: "ref-1", offset: asRef(0.5) }),
        makeTau({ text: "world\n", duration: 1.0, gain: 0 }),
      ];
      const doc = minimalDoc({ compositions: [makeComposition({ taus })] });

      const { doc: result } = copyViaStore(doc, "Original");
      const copyTaus = result.compositions[1].timeline.superTau.taus;

      expect(copyTaus[0].text.string).toBe("hello\n");
      expect(copyTaus[0].audioSegment!.duration).toBe(2.5);
      expect(copyTaus[0].audioSegment!.offset).toBe(0.5);
      expect(copyTaus[0].audioSegment!.mediaRefId).toBe("ref-1");

      expect(copyTaus[1].text.string).toBe("world\n");
      expect(copyTaus[1].audioSegment!.duration).toBe(1.0);
      expect(copyTaus[1].audioSegment!.gain).toBe(0);
    });
  });

  describe("tauAnchor remapping in marker tracks", () => {
    it("remaps card component tauAnchors to new tau IDs", () => {
      const tau1 = makeTau({ text: "a\n", duration: 1.0 });
      const tau2 = makeTau({ text: "b\n", duration: 1.0 });
      const doc = minimalDoc({
        compositions: [
          makeComposition({
            taus: [tau1, tau2],
            cards: {
              id: "cards-1",
              type: "cardTrackComponentList",
              components: [
                { id: "card-1", tauAnchor: { tauId: tau1.id, location: 0.0 } },
                { id: "card-2", tauAnchor: { tauId: tau2.id, location: 0.5 } },
              ],
            },
          }),
        ],
      });

      const { doc: result } = copyViaStore(doc, "Original");
      const copy = result.compositions[1];
      const copyTauIds = new Set(copy.timeline.superTau.taus.map(t => t.id));
      const originalTauIds = new Set([tau1.id, tau2.id]);

      const copyCards = copy.timeline.cards!.components;
      for (const comp of copyCards) {
        const anchor = (comp as { tauAnchor?: TauAnchor }).tauAnchor!;
        // References new tau IDs, not originals
        expect(copyTauIds.has(anchor.tauId)).toBe(true);
        expect(originalTauIds.has(anchor.tauId)).toBe(false);
      }
    });

    it("preserves anchor locations after remapping", () => {
      // location is an integer character offset into tau text (Descript asserts
      // integer at chunk-5007/76768 → 143948). tau1 text "a\n" has 2 chars.
      const tau1 = makeTau({ text: "a\n", duration: 1.0 });
      const doc = minimalDoc({
        compositions: [
          makeComposition({
            taus: [tau1],
            cards: {
              id: "cards-1",
              type: "cardTrackComponentList",
              components: [
                // components[0] is the start card, always pinned to taus[0] @ 0 (pinStartCard)
                { id: "card-0", tauAnchor: { tauId: tau1.id, location: 0 } },
                { id: "card-1", tauAnchor: { tauId: tau1.id, location: 1 } },
              ],
            },
          }),
        ],
      });

      const { doc: result } = copyViaStore(doc, "Original");
      const copyCard = result.compositions[1].timeline.cards!.components[1];
      const anchor = (copyCard as { tauAnchor?: TauAnchor }).tauAnchor!;
      expect(anchor.location).toBe(1);
    });

    it("remaps anchors in pins and cues tracks", () => {
      const tau1 = makeTau({ text: "a\n", duration: 1.0 });
      const doc = minimalDoc({
        compositions: [
          makeComposition({
            taus: [tau1],
            pins: {
              id: "pins-1",
              type: "pinsTrackComponentList",
              components: [
                { id: "pin-1", tauAnchor: { tauId: tau1.id, location: 0 } },
              ],
            },
            cues: {
              id: "cues-1",
              type: "cuesTrackComponentList",
              components: [
                { id: "cue-1", tauAnchor: { tauId: tau1.id, location: 2 } },
              ],
            },
          }),
        ],
      });

      const { doc: result } = copyViaStore(doc, "Original");
      const copy = result.compositions[1];
      const copyTauId = copy.timeline.superTau.taus[0].id;

      const pinAnchor = (copy.timeline.pins!.components[0] as { tauAnchor?: TauAnchor }).tauAnchor!;
      expect(pinAnchor.tauId).toBe(copyTauId);
      expect(pinAnchor.location).toBe(0);

      const cueAnchor = (copy.timeline.cues!.components[0] as { tauAnchor?: TauAnchor }).tauAnchor!;
      expect(cueAnchor.tauId).toBe(copyTauId);
      expect(cueAnchor.location).toBe(2);
    });
  });

  describe("no ID collisions", () => {
    it("has zero overlap between original and copy tau IDs", () => {
      const taus = [
        makeTau({ text: "a\n", duration: 1.0 }),
        makeTau({ text: "b\n", duration: 1.0 }),
        makeTau({ text: "c\n", duration: 1.0 }),
      ];
      const doc = minimalDoc({ compositions: [makeComposition({ taus })] });

      const { doc: result } = copyViaStore(doc, "Original");
      const originalIds = new Set(result.compositions[0].timeline.superTau.taus.map(t => t.id));
      const copyIds = new Set(result.compositions[1].timeline.superTau.taus.map(t => t.id));

      for (const id of copyIds) {
        expect(originalIds.has(id)).toBe(false);
      }
    });
  });

  describe("timeline and superTau IDs", () => {
    it("generates fresh timeline ID", () => {
      const doc = minimalDoc({ compositions: [makeComposition()] });

      const { doc: result } = copyViaStore(doc, "Original");
      expect(result.compositions[1].timeline.id).not.toBe(result.compositions[0].timeline.id);
    });

    it("generates fresh superTau ID", () => {
      const doc = minimalDoc({ compositions: [makeComposition()] });

      const { doc: result } = copyViaStore(doc, "Original");
      expect(result.compositions[1].timeline.superTau.id).not.toBe(
        result.compositions[0].timeline.superTau.id,
      );
    });

    it("generates fresh track IDs for anchor tracks", () => {
      const tau1 = makeTau({ text: "a\n", duration: 1.0 });
      const doc = minimalDoc({
        compositions: [
          makeComposition({
            taus: [tau1],
            cards: {
              id: "cards-original",
              type: "cardTrackComponentList",
              components: [
                { id: "card-1", tauAnchor: { tauId: tau1.id, location: 0 } },
              ],
            },
          }),
        ],
      });

      const { doc: result } = copyViaStore(doc, "Original");
      expect(result.compositions[1].timeline.cards!.id).not.toBe("cards-original");
    });
  });

  describe("original untouched", () => {
    it("preserves original composition IDs after copy", () => {
      const taus = [
        makeTau({ text: "a\n", duration: 1.0 }),
        makeTau({ text: "b\n", duration: 1.0 }),
      ];
      const originalTauIds = taus.map(t => t.id);
      const doc = minimalDoc({ compositions: [makeComposition({ taus })] });

      const { doc: result } = copyViaStore(doc, "Original");
      const original = result.compositions[0];

      expect(original.id).toBe("comp-original");
      expect(original.timeline.id).toBe("tl-original");
      expect(original.timeline.superTau.id).toBe("st-original");
      expect(original.timeline.superTau.taus.map(t => t.id)).toEqual(originalTauIds);
    });

    it("preserves original tauAnchor references after copy", () => {
      const tau1 = makeTau({ text: "a\n", duration: 1.0 });
      const doc = minimalDoc({
        compositions: [
          makeComposition({
            taus: [tau1],
            cards: {
              id: "cards-1",
              type: "cardTrackComponentList",
              components: [
                // components[0] is the start card, always pinned to taus[0] @ 0 (pinStartCard)
                { id: "card-0", tauAnchor: { tauId: tau1.id, location: 0 } },
                { id: "card-1", tauAnchor: { tauId: tau1.id, location: 1 } },
              ],
            },
          }),
        ],
      });

      const { doc: result } = copyViaStore(doc, "Original");
      const originalCard = result.compositions[0].timeline.cards!.components[1];
      const anchor = (originalCard as { tauAnchor?: TauAnchor }).tauAnchor!;
      expect(anchor.tauId).toBe(tau1.id);
      expect(anchor.location).toBe(1);
    });
  });

  describe("card layer sourceSceneId", () => {
    // A card's picture layer names the composition it belongs to (`sourceSceneId`) and the
    // track scene whose picture shows (`sequenceSceneId`). Copying full2 → full3 left every
    // layer's sourceSceneId on full2, so Descript showed full3's scenes with no video.
    const layer = (id: string, sourceSceneId: string, sequenceSceneId = "scene-cam") => ({
      id,
      effects: [],
      isHidden: false,
      isLocked: false,
      sourceSceneId,
      sequenceSceneId,
    });

    function docWithLayers(layers: ReturnType<typeof layer>[]) {
      const tau = makeTau({ text: "a\n", duration: 1.0 });
      return minimalDoc({
        compositions: [
          makeComposition({
            taus: [tau],
            cards: {
              id: "cards-1",
              type: "cardTrack",
              components: [
                { type: "cardBoundaryComponent", id: "card-1", tauAnchor: { tauId: tau.id, location: 0 }, layers },
              ],
            },
          }),
        ],
      });
    }

    it("rewrites layers sourced from the original comp to the copy's id", () => {
      const doc = docWithLayers([layer("layer-1", "comp-original")]);

      const { doc: result } = copyViaStore(doc, "Original");
      const [original, copy] = result.compositions;
      const copyLayer = (copy.timeline.cards!.components[0] as { layers: ReturnType<typeof layer>[] }).layers[0];
      const originalLayer = (original.timeline.cards!.components[0] as { layers: ReturnType<typeof layer>[] }).layers[0];

      expect(copy.id).not.toBe("comp-original");
      expect(copyLayer.sourceSceneId).toBe(copy.id);
      expect(copyLayer.sequenceSceneId).toBe("scene-cam"); // the picture source is untouched
      expect(copyLayer.id).not.toBe(originalLayer.id);
      expect(originalLayer.sourceSceneId).toBe("comp-original");
    });

    it("leaves layers sourced from some other scene alone", () => {
      const doc = docWithLayers([layer("layer-self", "comp-original"), layer("layer-broll", "scene-broll", "scene-broll")]);

      const { doc: result } = copyViaStore(doc, "Original");
      const copy = result.compositions[1];
      const layers = (copy.timeline.cards!.components[0] as { layers: ReturnType<typeof layer>[] }).layers;
      expect(layers.map((l) => l.sourceSceneId)).toEqual([copy.id, "scene-broll"]);
    });
  });

  describe("composition lookup", () => {
    it("finds composition by substring match", () => {
      const doc = minimalDoc({
        compositions: [makeComposition({ name: "My Long Composition Name" })],
      });

      const { doc: result } = copyViaStore(doc, "Long Comp");
      expect(result.compositions).toHaveLength(2);
      expect(result.compositions[1].name).toBe("My Long Composition Name (copy)");
    });

    it("throws when no composition matches", () => {
      const doc = minimalDoc({ compositions: [makeComposition()] });
      const project = resolveProject(doc);

      expect(() =>
        applyEdits(project, [{ type: "copyComposition", sourceCompositionName: "nonexistent" }]),
      ).toThrow(/"nonexistent" not found/i);
    });
  });
});
