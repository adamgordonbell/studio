/**
 * ui-edit-twins.ts — the ui-edit fixture with a second sequence over the same recordings.
 *
 * `descript add-sequence` makes a twin: fresh track scenes with the same names and speakers,
 * citing the same two recordings, and a composition that plays it (lib/sequence-twins.ts). The
 * editor works within the sequence the open composition plays; the specs open a composition on
 * each twin and check that the problems list, the track audio and an edit with its undo stay
 * within it. Ids are minted from a counter, so the document is the same on every run.
 */
import { readFileSync } from "fs";
import { gunzipSync } from "zlib";
import { resolveProject, sequenceLabel } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { addSequence, planAddSequenceFrom } from "../lib/add-sequence.js";
import { UI_EDIT_FIXTURE, writeGeneratedFixture } from "./ui-edit-bleed.js";
import type { DescriptDocument } from "../lib/types.js";

/** The twin's name: its sequence's and its composition's. */
export const TWIN = "fresh roll";

/** The fixture document with the twin added. Pure: the input is not changed. */
export function withTwin(input: DescriptDocument): DescriptDocument {
  const before = applyEdits(resolveProject(structuredClone(input)), []);
  const plan = planAddSequenceFrom(before, { name: TWIN, from: sequenceLabel(before.sequences[0]) });
  let n = 0;
  const mintId = () => `00000000-0000-4000-8001-${String(++n).padStart(12, "0")}`;
  return addSequence(before, { ...plan.spec, mintId }, { stripSpeakerChangeBreaks: true }).project.doc;
}

/** The fixture with the twin, on disk for the offline server. Returns the path. */
export const writeTwinFixture = (): string =>
  writeGeneratedFixture("twins", withTwin(JSON.parse(gunzipSync(readFileSync(UI_EDIT_FIXTURE)).toString()) as DescriptDocument));
