/**
 * clip-split-effects.test.ts — a clip that carries an effect, split into several by each op that
 * splits: every piece has it, the first under its own id and the others under new ones, as the
 * Descript app does it (docs/document-format.md, "Splitting and trimming a clip").
 *
 * Two effect objects with one id make Descript refuse every edit in the project
 * (lib/effects.ts).
 */
import { plus } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { COMP } from "./fst-commit-fuzz-util.js";
import { shared } from "./exact-fixtures.js";
import { tierEdit } from "./ui-edit-slice.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { findDuplicateEffectIds } from "../lib/effects.js";
import { trimEditsToStoreEdits } from "../lib/audio/trim-silence-edits.js";
import { speedEditsToStoreEdits } from "../lib/audio/speed-silence-edits.js";
import { buildStrikeMarkdown, computeApplyStrikesEdits } from "../lib/apply-strikes-edits.js";
import type { Edit } from "../lib/store/types.js";
import type { ResolvedProject, Tau } from "../lib/types.js";

const compTaus = (p: ResolvedProject): Tau[] => p.compositions.find((c) => c.composition.name === COMP)!.taus;
const effectsOf = (t: Tau) => (t.audioSegment?.effects ?? []).map((e) => e.id);
const effectId = (tauId: string) => `fx-${tauId}`;

/** The fixture with an effect of its own on every audio clip of the composition. */
const withEffects = (): ResolvedProject => shared("effects", makeWithEffects, (p) => [p.doc]);
function makeWithEffects(): ResolvedProject {
  const doc = structuredClone(tierEdit().doc);
  for (const t of doc.compositions!.find((c) => c.name === COMP)!.timeline.superTau.taus) {
    if (t.audioSegment?.mediaRefId) t.audioSegment.effects = [{ id: effectId(t.id), type: "volume", keyframes: [], isDisabled: false }];
  }
  return resolveProject(doc);
}

/** Apply `edits` and check every piece of a split clip has the effect, under an id of its own. */
function expectEffectsOnEach(p0: ResolvedProject, edits: Edit[]) {
  const split = edits.filter((e): e is Extract<Edit, { type: "replaceTau" }> => e.type === "replaceTau" && e.newTaus.length > 1);
  expect(split.length).toBeGreaterThan(0);
  const p1 = applyEdits(p0, edits);
  expect(JSON.stringify(compTaus(applyEdits(p0, edits)))).toBe(JSON.stringify(compTaus(p1))); // the ids are the same on every apply
  expect(findDuplicateEffectIds(p1.doc)).toEqual([]);
  const after = compTaus(p1);
  for (const e of split) {
    const i = after.findIndex((t) => t.id === e.tauId);
    const pieces = after.slice(i, i + e.newTaus.length);
    expect(pieces.map((t) => t.audioSegment!.effects!.map((x) => x.type))).toEqual(e.newTaus.map(() => ["volume"]));
    expect(pieces.map((t) => effectsOf(t)[0] === effectId(e.tauId))).toEqual(e.newTaus.map((_, k) => k === 0));
  }
}

/** The longest clip of the composition, cut in three. */
function thirds(p: ResolvedProject) {
  const taus = compTaus(p);
  const tauIndex = taus.reduce((best, t, i) => ((t.audioSegment?.mediaRefId ? t.audioSegment.duration : 0) > (taus[best].audioSegment?.duration ?? 0) ? i : best), 0);
  const a = taus[tauIndex].audioSegment!;
  const d = a.duration / 3;
  return { taus, tauIndex, pieces: [0, 1, 2].map((k) => ({ offset: plus(a.offset, k * d), duration: d })) };
}

describe("a split clip's effects go to every piece", () => {
  it("trim-silence", () => {
    const p0 = withEffects();
    const { taus, tauIndex, pieces } = thirds(p0);
    expectEffectsOnEach(p0, trimEditsToStoreEdits([{ type: "split", tauIndex, keeps: [pieces[0], pieces[2]] }], taus));
  });

  it("speed-silence", () => {
    const p0 = withEffects();
    const { taus, tauIndex, pieces } = thirds(p0);
    expectEffectsOnEach(p0, speedEditsToStoreEdits([{ tauIndex, segments: pieces.map((s, k) => ({ ...s, speed: k === 1 ? 2 : 1 })) }], taus));
  });

  it("apply-strikes", () => {
    const p0 = withEffects();
    const { markdown } = buildStrikeMarkdown(p0, { compositionName: COMP });
    const struckMarkdown = markdown.replace(/\b(like|so|well)\b/gi, "~~$1~~");
    expectEffectsOnEach(p0, computeApplyStrikesEdits(p0, { compositionName: COMP, struckMarkdown }).edits);
  });
});
