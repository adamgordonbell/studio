/**
 * Video card picture layers — the box derived from real dimensions (not a hardcoded 16:9),
 * and the start card that applyEdits heals onto a video composition carrying a picture layer
 * instead of `layers: []` (a scene with no video that had to be re-picked by hand on
 * a real video project, 2026-09-26).
 */

import { asRef } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { applyEdits } from "../lib/store/apply-edits.js";
import { makeTau, resolveProject } from "../lib/doc-helpers.js";
import { createComposition, defaultVideoScene, fillVideoCardLayers, pickVideoScene, videoCardBox, videoCardLayer } from "../lib/script-convert.js";
import type { CardBoundaryComponent, Composition, DescriptDocument, SequenceScene } from "../lib/types.js";

const HD = { width: 1920, height: 1080, framerateNumerator: 30000, framerateDenominator: 1001 };
const PORTRAIT = { width: 1080, height: 1920, framerateNumerator: 30, framerateDenominator: 1 };

const boxOf = (layer: { effects: unknown[] }) =>
  (layer.effects.find((e) => (e as { type: string }).type === "box") as { keyframes: { value: unknown }[] })
    .keyframes[0].value;

describe("videoCardBox", () => {
  it("is {1, 0.5625} for a 16:9 source on a 16:9 canvas — what the UI writes", () => {
    expect(videoCardBox(HD, HD)).toEqual({ width: 1, height: 0.5625 });
  });

  it("follows the source aspect when it matches the canvas (4:3 → 0.75)", () => {
    expect(videoCardBox({ width: 1440, height: 1080 })).toEqual({ width: 1, height: 0.75 });
  });

  it("pillarboxes a portrait source on a landscape canvas", () => {
    const box = videoCardBox(PORTRAIT, HD);
    expect(box.height).toBeCloseTo(0.5625, 10); // spans the canvas height (in width units)
    expect(box.width).toBeCloseTo(0.5625 * (9 / 16), 10);
  });

  it("falls back to the observed 16:9 shape on degenerate dimensions", () => {
    expect(videoCardBox({ width: 0, height: 0 })).toEqual({ width: 1, height: 0.5625 });
  });
});

describe("videoCardLayer", () => {
  it("sizes the box from the given dimensions and mints ids through mintId", () => {
    const layer = videoCardLayer("comp-1", "scene-1", {
      source: { width: 1440, height: 1080 },
      mintId: (tag) => `id-${tag}`,
    });
    expect(layer.sourceSceneId).toBe("comp-1");
    expect(layer.sequenceSceneId).toBe("scene-1");
    expect(layer.isHidden).toBe(false);
    expect(boxOf(layer)).toEqual({ width: 1, height: 0.75 });
    expect(layer.id).toBe("id-layer");
    expect(layer.effects.map((e) => e.id)).toEqual(["id-color", "id-box", "id-position"]);
  });

  it("keeps the 16:9 default when no dimensions are known", () => {
    expect(boxOf(videoCardLayer("comp-1", "scene-1"))).toEqual({ width: 1, height: 0.5625 });
  });
});

// ─── fixtures for the apply-edits path ──────────────────────────────────────

/** `videoMetadata: null` makes an audio-only scene. */
function videoScene(id = "scene-cam", videoMetadata: typeof HD | null = HD): SequenceScene {
  return {
    id,
    name: "camera",
    type: "sequence",
    timeline: { id: `tl-${id}`, superTau: { id: `st-${id}`, taus: [] } },
    ...(videoMetadata ? { videoMetadata } : {}),
  } as SequenceScene;
}

/** A composition with taus and an EMPTY cards track — what ensureCompositionStartCards heals. */
function cardlessComp(opts: { id: string; name: string; video?: boolean }): Composition {
  const tau = makeTau({ text: "hello\n", duration: 1.0, mediaRefId: "ref-1", offset: asRef(0) });
  return {
    id: opts.id,
    name: opts.name,
    isVideo: !!opts.video,
    ...(opts.video ? { videoMetadata: HD } : {}),
    timeline: {
      id: `tl-${opts.id}`,
      superTau: { id: `st-${opts.id}`, taus: [tau] },
      cards: { id: `cards-${opts.id}`, type: "cardTrack", components: [] },
    },
  } as Composition;
}

function doc(compositions: Composition[], sequenceScenes: SequenceScene[] = [videoScene()]): DescriptDocument {
  return {
    documentVersion: "134.0.0",
    projectId: "test-project-id",
    mediaLibrary: { mediaRefs: [] },
    compositions,
    sequenceScenes,
    transcripts: [],
  } as DescriptDocument;
}

/** Any edit will do — the start-card heal runs on every applyEdits. */
const benignEdit = { type: "addComposition" as const, name: "Other", specs: [{ text: "x\n" }] };

function firstCard(d: DescriptDocument, compId: string): CardBoundaryComponent {
  const comp = d.compositions.find((c) => c.id === compId)!;
  return comp.timeline.cards!.components[0] as CardBoundaryComponent;
}

describe("ensureCompositionStartCards (via applyEdits)", () => {
  it("gives a video composition's healed start card a picture layer sourced from the comp", () => {
    const base = resolveProject(doc([cardlessComp({ id: "comp-vid", name: "Vid", video: true })]));
    const result = applyEdits(base, [benignEdit]);

    const card = firstCard(result.doc, "comp-vid");
    expect(card.layers).toHaveLength(1);
    const layer = card.layers![0];
    expect(layer.sourceSceneId).toBe("comp-vid");
    expect(layer.sequenceSceneId).toBe("scene-cam");
    expect(layer.isHidden).toBe(false);
    expect(boxOf(layer)).toEqual({ width: 1, height: 0.5625 });
  });

  it("heals to byte-identical ids on independent applies (client/server hash contract)", () => {
    const base = doc([cardlessComp({ id: "comp-vid", name: "Vid", video: true })]);
    const a = applyEdits(resolveProject(structuredClone(base)), [benignEdit]);
    const b = applyEdits(resolveProject(structuredClone(base)), [benignEdit]);
    const cardA = firstCard(a.doc, "comp-vid");
    const cardB = firstCard(b.doc, "comp-vid");
    expect(JSON.stringify(cardA)).toBe(JSON.stringify(cardB));
    // and every minted id is distinct within the card
    const ids = [cardA.id, cardA.layers![0].id, ...cardA.layers![0].effects.map((e) => e.id)];
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("does the same on the share (immer) path", () => {
    const base = resolveProject(doc([cardlessComp({ id: "comp-vid", name: "Vid", video: true })]));
    const result = applyEdits(base, [benignEdit], { share: true });
    const layer = firstCard(result.doc, "comp-vid").layers![0];
    expect(layer.sourceSceneId).toBe("comp-vid");
    expect(layer.sequenceSceneId).toBe("scene-cam");
  });

  it("leaves an audio-only composition's start card without layers", () => {
    const base = resolveProject(doc([cardlessComp({ id: "comp-aud", name: "Aud" })]));
    const result = applyEdits(base, [benignEdit]);
    expect(firstCard(result.doc, "comp-aud").layers).toEqual([]);
  });

  it("still mints a bare start card when the project has no video scene to show", () => {
    const base = resolveProject(
      doc([cardlessComp({ id: "comp-vid", name: "Vid", video: true })], [videoScene("scene-aud", null)]),
    );
    const result = applyEdits(base, [benignEdit]);
    const card = firstCard(result.doc, "comp-vid");
    expect(card.tauAnchor.location).toBe(0);
    expect(card.layers).toEqual([]);
  });
});

describe("fillVideoCardLayers", () => {
  it("sizes the box from the composition's own videoMetadata when no source dims are given", () => {
    const comp = cardlessComp({ id: "comp-vid", name: "Vid", video: true });
    comp.videoMetadata = { width: 1440, height: 1080, framerateNumerator: 30, framerateDenominator: 1 };
    comp.timeline.cards!.components.push({
      type: "cardBoundaryComponent",
      id: "card-1",
      tauAnchor: { tauId: comp.timeline.superTau.taus[0].id, location: 0 },
      layers: [],
    } as CardBoundaryComponent);
    expect(fillVideoCardLayers(comp, "scene-cam")).toBe(1);
    expect(boxOf((comp.timeline.cards!.components[0] as CardBoundaryComponent).layers![0])).toEqual({
      width: 1,
      height: 0.75,
    });
  });

  it("uses the scene's dimensions as the source when given", () => {
    const comp = cardlessComp({ id: "comp-vid", name: "Vid", video: true });
    comp.timeline.cards!.components.push({
      type: "cardBoundaryComponent",
      id: "card-1",
      tauAnchor: { tauId: comp.timeline.superTau.taus[0].id, location: 0 },
      layers: [],
    } as CardBoundaryComponent);
    fillVideoCardLayers(comp, "scene-cam", { source: PORTRAIT });
    const box = boxOf((comp.timeline.cards!.components[0] as CardBoundaryComponent).layers![0]) as {
      width: number;
      height: number;
    };
    expect(box.height).toBeCloseTo(0.5625, 10);
    expect(box.width).toBeCloseTo(0.5625 * (9 / 16), 10);
  });
});

describe("createComposition (build path)", () => {
  it("fills every card minted with layers: [] when the composition is video", () => {
    const taus = [makeTau({ text: "a\n", duration: 1 }), makeTau({ text: "b\n", duration: 1 })];
    const bareCard = (tauId: string, tb: number) =>
      ({
        type: "cardBoundaryComponent",
        id: `card-${tb}`,
        tauAnchor: { tauId, location: 0 },
        sortTiebreaker: tb,
        layers: [],
      }) as CardBoundaryComponent;
    const comp = createComposition(
      { taus, markers: [], cards: [bareCard(taus[0].id, 0.002), bareCard(taus[1].id, 0.003)] },
      "Built",
      { videoMetadata: HD, sequenceSceneId: "scene-cam" },
    );
    const cards = comp.timeline.cards!.components as CardBoundaryComponent[];
    expect(cards).toHaveLength(2);
    for (const card of cards) {
      expect(card.layers).toHaveLength(1);
      expect(card.layers![0].sourceSceneId).toBe(comp.id);
      expect(card.layers![0].sequenceSceneId).toBe("scene-cam");
    }
  });
});

// ─── the one --scene resolver (set-video / build / apply-edits) ─────────────────────────────

describe("pickVideoScene", () => {
  const cam = videoScene("scene-cam");
  const wide = { ...videoScene("scene-wide"), name: "Wide shot" } as SequenceScene;
  const mic = { ...videoScene("scene-mic", null), name: "lav mic" } as SequenceScene;
  const doc = { sequenceScenes: [mic, cam, wide] } as unknown as DescriptDocument;

  it("without a selector takes the default: the first scene carrying video (audio-only scenes skipped)", () => {
    expect(pickVideoScene(doc)).toBe(cam);
    expect(pickVideoScene(doc)).toBe(defaultVideoScene(doc));
    expect(pickVideoScene({ sequenceScenes: [mic] } as unknown as DescriptDocument)).toBeUndefined();
  });

  it("resolves by id, then exact name, then case-insensitive name fragment", () => {
    expect(pickVideoScene(doc, "scene-wide")).toBe(wide);
    expect(pickVideoScene(doc, "camera")).toBe(cam);
    expect(pickVideoScene(doc, "WIDE")).toBe(wide);
    expect(pickVideoScene(doc, "mic")).toBe(mic); // a selector may name an audio-only scene; the caller decides
  });

  it("exact name wins over a fragment that also matches another scene", () => {
    const cam2 = { ...videoScene("scene-cam2"), name: "camera 2" } as SequenceScene;
    expect(pickVideoScene({ sequenceScenes: [cam, cam2] } as unknown as DescriptDocument, "camera")).toBe(cam);
  });

  it("lists every scene when the selector matches nothing or several", () => {
    expect(() => pickVideoScene(doc, "drone")).toThrow(/matches no track scene[\s\S]*lav mic[\s\S]*camera[\s\S]*Wide shot/);
    const twoCams = { sequenceScenes: [cam, { ...videoScene("scene-cam2"), name: "camera B" } as SequenceScene] } as unknown as DescriptDocument;
    expect(() => pickVideoScene(twoCams, "cam")).toThrow(/ambiguous \(2 scenes match\)/);
  });
});
