/**
 * reset-sequence-words and the clips the app's "Ignore" struck through (isBlocked).
 *
 * Decided: the reset writes a struck clip over a changed stretch like any other. A struck clip
 * keeps its text and can be un-struck; left with the old words it would be drift the moment it
 * is, and the app refuses a composition clip that drifted. The full rebuild skips struck
 * clips: test/struck-clip-text.test.ts states what that leaves behind.
 */
import { it, expect } from "vitest";
import { freshProject } from "./fst-commit-fuzz-util.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { computeResetWordEdits } from "../lib/sequence-words.js";

it("gives a struck composition clip over a changed stretch the new text", () => {
  const project = freshProject();
  const before = computeResetWordEdits(project).edits[0].comps!;
  const taus = project.compositions.flatMap((c) => c.composition.timeline.superTau.taus);
  const struck = taus.find((t) => t.id === before[0].tauId)!;
  struck.isBlocked = true;
  const edits = computeResetWordEdits(project).edits;
  expect(edits[0].comps).toEqual(before);
  const after = applyEdits(project, edits).compositions.flatMap((c) => c.composition.timeline.superTau.taus).find((t) => t.id === struck.id)!;
  expect(after.isBlocked).toBe(true);
  expect(after.text.string).toBe(before[0].to);
  expect(before[0].to).not.toBe(before[0].from);
});
