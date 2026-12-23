/**
 * Duplicate effect ids — the copy path that made them, and the lint rule that repairs them.
 *
 * ep123, 2026-08-03: a `copy-composition` snapshot taken as a rollback anchor duplicated a
 * tau volume effect plus 25 card transition effects, and Descript then refused EVERY edit in
 * the whole project behind a generic "There was an error changing the text" toast. Story and
 * position list: lib/effects.ts, docs/descript-errors.md.
 *
 * The generic id sweep at the bottom is the real guard: it fails on ANY id the copy path
 * forgets to remint, not just effect ids, which is how the transition effects would have been
 * caught the first time.
 */

import { repairEdits } from "../lib/lint/repairs.js";
import { asRef } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { computeCopyCompositionEdits } from "../lib/copy-composition-edits.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { makeTau, resolveProject } from "../lib/doc-helpers.js";
import { findDuplicateEffectIds, eachEffect } from "../lib/effects.js";
import { docDuplicateEffectIdRule } from "../lib/lint/rules/doc-duplicate-effect-id.js";
import { docDuplicateCardLayerIdRule } from "../lib/lint/rules/doc-duplicate-card-layer-id.js";
import { findDuplicateCardLayerIds } from "../lib/card-layers.js";
import type { DescriptDocument, Composition } from "../lib/types.js";
import { runRule } from "../lib/lint/inputs.js";

const effect = (id: string, type = "volume") => ({
  id,
  type,
  keyframes: [{ offset: 0, value: [1] }],
  isDisabled: false,
});

/**
 * A composition carrying an effect at every position we know of: on the audioSegment of a
 * tau, on the superTau, on the composition itself, on a card component's `effects` array,
 * and — the one that is NOT an array — under the card's `videoFades`.
 */
function docWithEffects(): DescriptDocument {
  const tau = makeTau({ text: "hello\n", duration: 1.0, mediaRefId: "ref-1", offset: asRef(0) });
  tau.audioSegment!.effects = [effect("fx-tau")];

  const comp = {
    id: "comp-original",
    name: "Original",
    effects: [effect("fx-comp", "com.superpowered.limiter")],
    timeline: {
      id: "tl-original",
      superTau: {
        id: "st-original",
        taus: [tau],
        effects: [effect("fx-supertau", "com.descript.webaudio.compressor")],
      },
      cards: {
        id: "cards-1",
        type: "cardTrackComponentList",
        components: [
          {
            id: "card-1",
            tauAnchor: { tauId: tau.id, location: 0 },
            effects: [effect("fx-card")],
            layers: [{ id: "layer-1", effects: [effect("fx-layer")], isHidden: false, isLocked: false }],
            videoFades: {
              fadeInDuration: 0.5,
              headTransitionEffect: effect("fx-fade", "com.descript.smartTransition"),
            },
          },
        ],
      },
    },
  } as unknown as Composition;

  return {
    documentVersion: "134.0.0",
    projectId: "test-project-id",
    mediaLibrary: { mediaRefs: [] },
    compositions: [comp],
    transcripts: [],
  } as DescriptDocument;
}

function copy(doc: DescriptDocument, name = "Original") {
  const project = resolveProject(doc);
  const { edits } = computeCopyCompositionEdits(project, name, "Copy");
  return applyEdits(project, edits).doc;
}

describe("eachEffect", () => {
  it("finds effects in arrays AND under *Fades records", () => {
    const found: string[] = [];
    eachEffect(docWithEffects(), "doc", (e) => found.push(e.id!));
    // fx-fade is the one that hangs off videoFades rather than an `effects` array.
    expect(found.sort()).toEqual(["fx-card", "fx-comp", "fx-fade", "fx-layer", "fx-supertau", "fx-tau"]);
  });

  it("ignores non-effect values inside a *Fades record", () => {
    const found: string[] = [];
    eachEffect(docWithEffects(), "doc", (e, path) => found.push(path));
    expect(found.some((p) => p.includes("fadeInDuration"))).toBe(false);
  });
});

describe("copyComposition does not duplicate effect ids", () => {
  it("remints every effect in the copy, at every position", () => {
    const result = copy(docWithEffects());
    expect(findDuplicateEffectIds(result)).toEqual([]);
  });

  it("remints the videoFades transition effect specifically", () => {
    // The regression: `videoFades.headTransitionEffect` is an effect object NOT inside an
    // `effects` array, so a walk keyed on the array name skips it silently.
    const result = copy(docWithEffects());
    const fadeIds = result.compositions!.map(
      (c) =>
        (c.timeline.cards!.components[0] as {
          videoFades: { headTransitionEffect: { id: string } };
        }).videoFades.headTransitionEffect.id,
    );
    expect(fadeIds[0]).toBe("fx-fade"); // original untouched
    expect(fadeIds[1]).not.toBe("fx-fade");
  });

  it("leaves no id at all shared between the copy and the rest of the document", () => {
    // Generic guard: whatever id-bearing thing gets added to the format next, this fails
    // if copyComposition forgets to remint it.
    const result = copy(docWithEffects());
    const ids = (node: unknown, out: string[]): void => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) return node.forEach((v) => ids(v, out));
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (k === "id" && typeof v === "string") out.push(v);
        ids(v, out);
      }
    };
    const [original, theCopy] = result.compositions!;
    const originalIds: string[] = [];
    const copyIds: string[] = [];
    ids(original, originalIds);
    ids(theCopy, copyIds);
    expect(copyIds.filter((id) => originalIds.includes(id))).toEqual([]);
  });
});

describe("doc-duplicate-effect-id rule", () => {
  /** A document already carrying a duplicate — i.e. copied before the fix landed. */
  function docWithDuplicate(): DescriptDocument {
    const doc = docWithEffects();
    const dup = structuredClone(doc.compositions![0]);
    dup.id = "comp-dup";
    dup.name = "Dup";
    doc.compositions!.push(dup);
    return doc;
  }

  it("reports every duplicated id as an error", () => {
    const issues = runRule(docDuplicateEffectIdRule, docWithDuplicate());
    expect(issues).toHaveLength(6);
    expect(issues.every((i) => i.severity === "error" && i.fixable)).toBe(true);
    expect(issues.map((i) => (i.data as { effectId: string }).effectId).sort()).toEqual([
      "fx-card",
      "fx-comp",
      "fx-fade",
      "fx-layer",
      "fx-supertau",
      "fx-tau",
    ]);
  });

  it("is silent on a clean document", () => {
    const doc = docWithEffects();
    expect(runRule(docDuplicateEffectIdRule, doc)).toEqual([]);
  });

  it("fix keeps the first occurrence's id and remints the rest", () => {
    const doc = docWithDuplicate();
    const project = resolveProject(doc);
    const issues = runRule(docDuplicateEffectIdRule, doc);
    const edits = repairEdits(docDuplicateEffectIdRule, project, issues);
    const fixed = applyEdits(project, edits).doc;

    expect(findDuplicateEffectIds(fixed)).toEqual([]);
    // Anything referencing the original by id still resolves — the first one is untouched.
    const first = fixed.compositions![0].timeline.superTau.taus[0];
    expect(first.audioSegment!.effects![0].id).toBe("fx-tau");
  });

  it("throws rather than silently no-op when the duplicate is already gone", () => {
    const doc = docWithEffects();
    const project = resolveProject(doc);
    expect(() =>
      applyEdits(project, [{ type: "remintDuplicateEffectIds", effectId: "fx-tau" }]),
    ).toThrow(/nothing to repair/);
  });
});

describe("card layer ids", () => {
  // A real video project, 2026-09-26: copy-composition reminted card components and the effects
  // inside their layers, but not the layer ids, and Descript refused to load the document.
  it("copyComposition remints card layer ids", () => {
    const result = copy(docWithEffects());
    expect(findDuplicateCardLayerIds(result)).toEqual([]);
    const layerIds = result.compositions!.map((c) => (c.timeline.cards!.components[0] as { layers: { id: string }[] }).layers[0].id);
    expect(layerIds[0]).toBe("layer-1");
    expect(layerIds[1]).not.toBe("layer-1");
  });

  function docWithDuplicate(): DescriptDocument {
    const doc = docWithEffects();
    const dup = structuredClone(doc.compositions![0]);
    dup.id = "comp-dup";
    dup.name = "Dup";
    doc.compositions!.push(dup);
    return doc;
  }

  it("the rule reports a duplicated layer id and fix remints all but the first", () => {
    const doc = docWithDuplicate();
    const issues = runRule(docDuplicateCardLayerIdRule, doc);
    expect(issues.map((i) => (i.data as { layerId: string }).layerId)).toEqual(["layer-1"]);
    expect(issues[0].severity).toBe("error");

    const project = resolveProject(doc);
    const fixed = applyEdits(project, repairEdits(docDuplicateCardLayerIdRule, project, issues)).doc;
    expect(findDuplicateCardLayerIds(fixed)).toEqual([]);
    expect((fixed.compositions![0].timeline.cards!.components[0] as { layers: { id: string }[] }).layers[0].id).toBe("layer-1");
  });

  it("the rule is silent on a clean document", () => {
    expect(runRule(docDuplicateCardLayerIdRule, docWithEffects())).toEqual([]);
  });
});
