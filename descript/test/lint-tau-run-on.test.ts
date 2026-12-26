/** lint-tau-run-on.test.ts — a cut where one speaker's sentence runs straight into their next (tau-run-on). */
import { expect, it } from "vitest";
import { asTrackName } from "../lib/id-types.js";
import { trackWords, type TrackEnergy } from "../lib/audio/resolve-energy.js";
import { runRule } from "../lib/lint/inputs.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { hurriedCuts } from "../lib/lint/rough-joins.js";
import { tauRunOnRule } from "../lib/lint/rules/tau-run-on.js";
import type { DescriptDocument } from "../lib/types.js";

const HZ = 100;
/** Four clips of one recording; the cut looked at is from `end` to `start`, where the first says `said`. */
const doc = (end: number, start: number, said = "It works, right?") => {
  const spans = [[0, end, said], [start, 7, "So this was in 1997"], [7, 8, "and"], [8, 9, "then"]] as const;
  const taus = spans.map(([a, b, string], i) => ({ id: `t${i}`, text: { string, attributes: [] }, audioSegment: { mediaRefId: "R", offset: a, duration: b - a, gain: 1, speed: 1 } }));
  return { documentVersion: 1, projectId: "t", mediaLibrary: { mediaRefs: [{ id: "R" }] }, compositions: [{ id: "c", name: "comp", timeline: { superTau: { taus } } }], sequenceScenes: [], transcripts: [] } as unknown as DescriptDocument;
};
/** One speaker's track: a voice in each span, quiet elsewhere. */
const track = (name: string, ...voice: [number, number][]): TrackEnergy => {
  const rms = new Float64Array(10 * HZ).fill(1e-4);
  for (const [a, b] of voice) rms.fill(0.5, Math.round(a * HZ), Math.round(b * HZ));
  return { speakerId: name, name: asTrackName(name), rms, hz: HZ, threshold: 0.01, words: trackWords(voice.map(([t, e]) => ({ t, e, w: "x" }))) };
};
// adam stops at 1.95 and starts again at 5.05; between them, taken out, he says something from 3 to 4
const ADAM = track("adam", [0, 1.95], [3, 4], [5.05, 9]);
const found = (d: DescriptDocument, ...tracks: TrackEnergy[]) => runRule(tauRunOnRule, d, { tracks }).map((i) => i.data);

it("a sentence run into the next is filed, with the quiet tape that opens it; opened so, it is not", () => {
  const [row, ...rest] = found(doc(2, 5), ADAM);
  expect(rest).toEqual([]);
  expect(row).toMatchObject({ speaker: "adam", compTime: 2, tauId: "t1", srcStart: 2, srcEnd: 5, moveEdge: { tauId: "t0", edge: "end" } });
  expect(row.left).toBeCloseTo(0.1, 1);
  expect(row.moveEdge?.toSrcTime).toBeCloseTo(2.3, 1);
  expect(found(doc(row.moveEdge?.toSrcTime ?? 0, 5), ADAM)).toEqual([]);
});

it("the incoming clip's edge where the quiet is on that side; none on offer where a voice is all there is", () => {
  const talksOn = track("adam", [0, 1.95], [2.02, 4], [5.05, 9]), always = track("adam", [0, 1.95], [2.02, 4.97], [5.05, 9]);
  expect(found(doc(2, 5), talksOn)[0].moveEdge).toMatchObject({ tauId: "t1", edge: "start" });
  expect(found(doc(2, 5), always).map((r) => r.moveEdge)).toEqual([undefined]);
  // the other speaker's voice in it is no quiet either
  expect(found(doc(2, 5), ADAM, track("don", [2.02, 4.97]))[0].moveEdge).toBeUndefined();
});

it.each([
  ["inside a sentence", doc(2, 5, "it works and"), [ADAM]],
  ["a thought that trails off", doc(2, 5, "just being like..."), [ADAM]],
  ["a pause is left", doc(2.2, 5), [ADAM]],
  ["nothing was cut: that is how he talks", doc(2, 2), [track("adam", [0, 1.95], [2.05, 9])]],
  ["someone else goes on", doc(2, 5), [track("adam", [0, 1.95]), track("don", [5.05, 9])]],
])("not filed: %s", (_, d, tracks) => expect(found(d, ...tracks)).toEqual([]));

it("the sound decides where the word times say otherwise", () => {
  const timed = (t: TrackEnergy, ...words: [number, number][]) => ({ ...t, words: trackWords(words.map(([a, b]) => ({ t: a, e: b, w: "x" }))) });
  // the word is written up to the cut, and the voice stops 0.45 s before it: a pause is there
  expect(found(doc(2, 5), timed(track("adam", [0, 1.55], [5.05, 9]), [1.2, 2], [5, 5.4]))).toEqual([]);
  // the words are written 0.6 s apart, and the voice runs up to the cut: none is
  expect(found(doc(2, 5), timed(ADAM, [1.2, 1.6], [5.2, 5.4]))[0].left).toBeCloseTo(0.1, 1);
  // the kept word is written on past the cut, over quiet: that tape is still quiet; a word all in the cut is not taken for it
  expect(found(doc(2, 5), timed(track("adam", [0, 1.95], [4, 4.97], [5.05, 9]), [1.2, 2.5]))[0].moveEdge).toMatchObject({ edge: "end" });
  expect(found(doc(2, 5), timed(track("adam", [0, 1.95], [4, 4.97], [5.05, 9]), [1.2, 2], [2.1, 2.5]))[0].moveEdge).toBeUndefined();
});

it("one voice in both microphones is one speaker's", () => {
  const bleed = { ...ADAM, speakerId: "don", name: asTrackName("don"), rms: ADAM.rms.map((x) => x / 10), words: [] };
  expect(found(doc(2, 5), bleed, ADAM)).toMatchObject([{ speaker: "adam" }]);
});

it("before a cut is saved: the ones that leave a hurried pause are named, and how long it is", () => {
  const whole = resolveProject(doc(4, 4)), after = resolveProject(doc(2, 5, "it works and")), took = { id: "a", s0: 2, s1: 5 };
  const [h, ...rest] = hurriedCuts(whole, after, "comp", { tracks: [ADAM] }, [took, { id: "elsewhere", s0: 7.5, s1: 7.8 }], 0.3);
  expect(rest).toEqual([]);
  expect(h).toMatchObject({ cut: { id: "a" }, at: 2 });
  expect(h.pause).toBeCloseTo(0.1, 1);
  expect(hurriedCuts(whole, resolveProject(doc(2.25, 5)), "comp", { tracks: [ADAM] }, [{ ...took, s0: 2.25 }], 0.3)).toEqual([]);
  expect(hurriedCuts(after, after, "comp", { tracks: [ADAM] }, [took], 0.3)).toEqual([]); // a join it had already
});
