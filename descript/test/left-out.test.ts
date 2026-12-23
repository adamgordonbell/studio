/** What resolveProject leaves out of a document is said, and a sequence is never rewritten without one of its speakers. */
import { expect, it } from "vitest";
import { leftOutLines, resolveProject, storeWords } from "../lib/doc-helpers.js";
import { setTrackWordsEdit } from "../lib/recording-words.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { SeqRefId } from "../lib/id-types.js";
import type { DescriptDocument } from "../lib/types.js";
import { FIXTURES, GUEST, HOST, SEQ } from "./edit-table-fixtures.js";

const docOf = (change: (doc: DescriptDocument) => void) => {
  const doc = structuredClone(FIXTURES.plain());
  change(doc);
  return resolveProject(doc);
};
const ref = (doc: DescriptDocument, id: string) => doc.mediaLibrary.mediaRefs.find((r) => r.id === id)!;
const transcript = (doc: DescriptDocument, id: string) => doc.transcripts.find((t) => t.timeline.superTau.taus.some((x) => x.audioSegment?.mediaRefId === id))!;
const rebuild = (p: ReturnType<typeof docOf>) => applyEdits(p, [{ type: "rebuildSequenceAlignment", sequenceMediaRefId: SEQ as SeqRefId, full: true }]);

it("a whole project leaves nothing out", () => expect(docOf(() => {}).leftOut).toEqual([]));

it.each<[string, (doc: DescriptDocument) => void, RegExp]>([
  ["a recording without its word list", (d) => { delete (ref(d, GUEST).voiceover!.metadata as { alignment?: unknown }).alignment; }, /track ".+" is left out: its recording has no word list/],
  ["a recording without its transcript", (d) => { d.transcripts = d.transcripts.filter((t) => t !== transcript(d, GUEST)); }, /its recording has no transcript/],
  ["a recording that is gone", (d) => { d.mediaLibrary.mediaRefs = d.mediaLibrary.mediaRefs.filter((r) => r.id !== GUEST); }, /its recording rec-gues is not in the project/],
])("%s: the track is reported, and the sequence keeps its speaker", (_, change, says) => {
  const p = docOf(change);
  expect(leftOutLines(p)).toEqual([expect.stringMatching(says)]);
  expect(() => rebuild(p)).toThrow(/one of its speakers would be lost: track/);
});

it("a track whose last word an edit took is no loss: the sequence is written without it", () => {
  const whole = docOf(() => {});
  const p = applyEdits(whole, [
    setTrackWordsEdit(whole.tracks.find((t) => t.mediaRef.id === GUEST)!, []),
    { type: "rebuildSequenceAlignment", sequenceMediaRefId: SEQ as SeqRefId, full: true },
  ]);
  expect(new Set(p.sequences[0].alignment.map((w) => w.speaker?.speakerId))).toEqual(new Set(["v-host"]));
});

it("a recording never transcribed is no loss where nobody's words would go", () => {
  const p = docOf((d) => {
    delete (ref(d, GUEST).voiceover!.metadata as { alignment?: unknown }).alignment;
    storeWords(ref(d, SEQ).voiceover!.metadata!, { alignment: ref(d, HOST).voiceover!.metadata!.alignment!.slice(0, 1) });
  });
  expect(rebuild(p).sequences[0].formattedWords.length).toBeGreaterThan(1);
});

it("a combined transcript that starts with a silence is still the sequence's", () => {
  const p = docOf((d) => {
    const clips = transcript(d, SEQ).timeline.superTau.taus;
    clips.unshift({ ...structuredClone(clips[0]), id: "gap", text: { string: " ", attributes: [] }, audioSegment: { offset: 0, duration: 1 } } as never);
  });
  expect(p.sequences).toHaveLength(1);
});

it("a sequence with no transcript is reported", () => {
  expect(leftOutLines(docOf((d) => { d.transcripts = d.transcripts.filter((t) => t !== transcript(d, SEQ)); }))).toEqual([expect.stringMatching(/^sequence .+: it has no transcript/)]);
});
