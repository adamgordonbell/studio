/**
 * ui-edit-twins.ts — the ui-edit fixture with a second sequence over the same recordings.
 *
 * `descript add-sequence` makes a twin: fresh track scenes with the same names and speakers,
 * citing the same two recordings, and a composition that plays it (lib/sequence-twins.ts). The
 * editor works within the sequence the open composition plays; the specs open a composition on
 * each twin and check that the problems list, the track audio and an edit with its undo stay
 * within it. Ids are minted from a counter, so the document is the same on every run.
 */
import { mkdirSync, readFileSync, symlinkSync, writeFileSync, existsSync } from "fs";
import { gunzipSync, gzipSync } from "zlib";
import path from "path";
import { resolveProject, sequenceLabel } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { addSequence, planAddSequenceFrom } from "../lib/add-sequence.js";
import type { DescriptDocument } from "../lib/types.js";

export const UI_EDIT_FIXTURE = path.join(__dirname, "fixtures", "ui-edit", "document.json.gz");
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

/** Write the document to `<dir>/document.json.gz`, with `<dir>/audio` pointing at the fixture's
 *  audio (the offline server reads a fixture's audio from beside it). Returns the path. */
export function writeTwinFixture(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const out = path.join(dir, "document.json.gz");
  const doc = JSON.parse(gunzipSync(readFileSync(UI_EDIT_FIXTURE)).toString()) as DescriptDocument;
  writeFileSync(out, gzipSync(JSON.stringify(withTwin(doc))));
  const audio = path.join(dir, "audio");
  if (!existsSync(audio)) symlinkSync(path.join(path.dirname(UI_EDIT_FIXTURE), "audio"), audio);
  return out;
}
