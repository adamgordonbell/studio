/**
 * reset-sequence-words and the clips the app's "Ignore" struck through (isBlocked).
 */
import { it, expect } from "vitest";
import { freshProject } from "./fst-commit-fuzz-util.js";
import { computeResetWordEdits } from "../lib/sequence-words.js";

/**
 * Not fixed: the reset writes new text to an ignored clip over a changed stretch. Every other path
 * leaves one alone (the full rebuild, the breaks reset, the drift check: `isActiveAudioTau`), and
 * this states that. The other choice is to go on writing it: an ignored clip left with the old
 * words is drift the moment it is un-ignored, and the app refuses a composition clip that drifted.
 */
it.fails("leaves an ignored composition clip's text alone", () => {
  const project = freshProject();
  const before = computeResetWordEdits(project).edits[0].comps!;
  const taus = project.compositions.flatMap((c) => c.composition.timeline.superTau.taus);
  const ignored = taus.find((t) => t.id === before[0].tauId)!;
  ignored.isBlocked = true;
  const after = computeResetWordEdits(project).edits[0].comps!;
  expect(after.map((c) => c.tauId)).toEqual(before.slice(1).map((c) => c.tauId));
});
