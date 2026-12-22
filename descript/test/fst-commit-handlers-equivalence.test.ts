/**
 * fst-commit-handlers-equivalence.test.ts — extends the share-path correctness proof
 * to the edit handlers the BATCH ops use beyond the FST ops.
 *
 * The FST suite (fst-commit-equivalence.test.ts) already proves `replaceTau` +
 * `rebuildSequenceAlignment` are immer-safe (share-path edited doc byte-identical to the clone
 * path, base never mutated) over 500 fuzz edits. Enabling `share: true` for the rest of the
 * `just descript edit` pipeline (silence/apply-effects/remove-continuers,
 * build, delete-composition) brings in three more handlers — `setSceneEffects`,
 * `addComposition`, `deleteComposition`. This asserts the SAME invariant for those three with
 * real edits generated off the fixture, so the share path is proven safe for every handler the
 * batch ops emit. copyComposition is covered too: its handler structuredClones the source
 * composition, which is an immer draft Proxy on the share path — current() snapshots it to a plain
 * object first, so the share copy is byte-identical to the clone copy.
 */

import { describe, it, expect, beforeAll } from "vitest";
import { applyEdits } from "../lib/store/apply-edits.js";
import { computeCreateCompositionEdits } from "../lib/create-composition-edits.js";
import { computeCopyCompositionEdits } from "../lib/copy-composition-edits.js";
import type { Edit } from "../lib/store/types.js";
import { installUuidMock, resetUuid, COMP } from "./fst-commit-fuzz-util.js";
import { uiEdit } from "./exact-fixtures.js";

beforeAll(() => installUuidMock());

/** Apply the same edits clone-path and share-path; assert byte-identical doc + base untouched. */
function assertShareEquivalent(label: string, makeEdits: (p: ReturnType<typeof uiEdit>) => Edit[]) {
  const project = uiEdit(); // loaded once for the file; the claim includes that it is left alone
  const edits = makeEdits(project);
  expect(edits.length, `${label}: produced edits`).toBeGreaterThan(0);

  const before = JSON.stringify(project.doc);
  resetUuid();
  const clone = applyEdits(project, edits).doc;
  resetUuid();
  const share = applyEdits(project, edits, { share: true }).doc;

  expect(JSON.stringify(share), `${label}: share doc differs from clone doc`).toBe(JSON.stringify(clone));
  expect(JSON.stringify(project.doc), `${label}: input doc was mutated by the share path`).toBe(before);
}

describe("share-path equivalence — batch-op handlers (setSceneEffects / addComposition / deleteComposition)", () => {
  it("setSceneEffects (apply-effects) — share doc === clone doc", () => {
    // The fixture scenes already carry effects (so computeEffectsEdits skips them); emit a
    // synthetic setSceneEffects to exercise the handler directly — byte-identity is all we check.
    assertShareEquivalent("setSceneEffects", (p) => {
      const sceneId = (p.doc.sequenceScenes ?? [])[0]?.id;
      expect(sceneId, "fixture has a sequence scene").toBeTruthy();
      // Clear effects — a real change on the fixture (its scenes carry effects).
      return [{ type: "setSceneEffects", sceneId: sceneId!, effects: [] }];
    });
  });

  it("addComposition (create-composition / build) — share doc === clone doc", () => {
    assertShareEquivalent("addComposition", (p) => {
      const seqName = p.sequences[0]?.transcript.name ?? undefined;
      return computeCreateCompositionEdits(p, { sequenceName: seqName, compositionName: "share-eq-check" }).edits;
    });
  });

  it("deleteComposition — share doc === clone doc", () => {
    assertShareEquivalent("deleteComposition", () => [{ type: "deleteComposition", compositionName: COMP }]);
  });

  it("copyComposition — share doc === clone doc (immer draft snapshot via current())", () => {
    // copyComposition's handler structuredClones the source composition. On the share path that
    // source is a draft Proxy; current() must snapshot it so the clone succeeds and matches the
    // clone path byte-for-byte. The shared UUID mock (reset before each apply) keeps new ids equal.
    assertShareEquivalent("copyComposition", () => computeCopyCompositionEdits({ doc: {} } as never, COMP, "share-eq-copy").edits);
  });
});
