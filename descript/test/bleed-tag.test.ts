/**
 * A stretch Descript's "Detect mic bleed" has tagged stays out of the sequence's text, as in the
 * app's own merge (docs/app-rollup.md "Mic bleed").
 *
 * The document is CONSTRUCTED: no fixture or backup of ours carries the tag. It is the stored
 * ui-edit slice with words of one speaker replaced the way the app's step replaces them (build of
 * 2026-12-18, `makeTagWord` with the category "bleed"): one "<TAG>" word over the stretch.
 */
import { expect, it } from "vitest";
import { asTrack } from "../lib/clock-types.js";
import { recordingWords, setTrackWordsEdit } from "../lib/recording-words.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { TrackWord } from "../lib/text-layer.js";
import type { ResolvedProject, WordTag } from "../lib/types.js";
import { fullRebuild } from "./stored-breaks-fixture.js";
import { sliceRolledUp } from "./ui-edit-slice.js";

const project = sliceRolledUp();
const [, second] = project.sequences[0].tracks;
/** Four words of the second speaker that are in the sequence's text. */
const inText = new Set(project.sequences[0].formattedWords.map((w) => `${w.bare}|${w.startTime.toFixed(3)}`));
const words = recordingWords(second);
const at = words.findIndex((_, i) => i > 20 && words.slice(i, i + 4).every((w) => inText.has(`${w.bare}|${w.startTime.toFixed(3)}`)) && words[i + 3].endTime - words[i].startTime < 3);
const from = words[at].startTime, to = words[at + 3].endTime;

function tagged(category: WordTag["category"]): ResolvedProject {
  const inPlace: TrackWord = { ...words[at], bare: "<TAG>", formatted: "<TAG>", endTime: asTrack(to), trailing: " ", flags: undefined };
  const doc = structuredClone(applyEdits(project, [setTrackWordsEdit(second, [...words.slice(0, at), inPlace, ...words.slice(at + 4)])]).doc);
  for (const w of doc.mediaLibrary.mediaRefs.find((r) => r.id === second.mediaRef.id)!.voiceover!.metadata!.alignment!) if (w.word === "<TAG>") w.tag = { label: "Mic bleed", category };
  return fullRebuild(resolveProject(doc));
}
const inSequence = (p: ResolvedProject) => p.sequences[0].formattedWords.filter((w) => w.endTime > from && w.startTime < to);

it("a stretch tagged as bleed is on the track and not in the sequence", () => {
  const p = tagged("bleed");
  expect(at).toBeGreaterThan(0);
  expect(recordingWords(p.sequences[0].tracks[1]).filter((w) => w.flags?.tag)).toHaveLength(1);
  expect(inSequence(p).map((w) => w.bare)).not.toContain("<TAG>");
});

it("a tag of another kind is a word like any other, as in the app", () => {
  expect(inSequence(tagged("sound")).map((w) => w.bare)).toContain("<TAG>");
});
