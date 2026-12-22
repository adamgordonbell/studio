import { expect, it } from "vitest";
import { changesAudio } from "../client/edit-effects.js";

it("clip edits keep the waveform, details after the colon or not", () => {
  expect(["trim", "merge", "absorb", "remove-pool:fillers:high"].map(changesAudio)).toEqual([false, false, false, false]);
});

it("track edits, reversals and writes it does not know drop it", () => {
  expect(["redact", "spread:Ann→Bo", "undo", "revert:trim", "return-gate", ""].map(changesAudio)).toEqual([true, true, true, true, true, true]);
});
