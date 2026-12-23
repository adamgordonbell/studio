/**
 * txn.test.ts — a batch run in parts is the batch run whole (lib/store/txn.ts), on the small
 * documents of test/edit-table-fixtures.ts.
 */
import { describe, expect, it } from "vitest";
import { asRef, asSeq } from "../lib/clock-types.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { buildTrackRedactEdit } from "../lib/fst/edits.js";
import { serializeDoc } from "../lib/hash-doc.js";
import { trackById } from "../lib/id-types.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { begin, type Txn } from "../lib/store/txn.js";
import type { Edit } from "../lib/store/types.js";
import type { ResolvedProject } from "../lib/types.js";
import { CUT, FIXTURES, SEQ, clipsOf, type FixtureName } from "./edit-table-fixtures.js";

const load = (name: FixtureName): ResolvedProject => resolveProject(FIXTURES[name](), name === "twins" ? { scope: { sequenceRefIds: [SEQ] } } : undefined);
const bytes = (p: ResolvedProject) => serializeDoc(p.doc);
const clips = ({ doc }: ResolvedProject) => JSON.stringify([doc.sequenceScenes, doc.compositions].map((on) => on!.map((s) => s.timeline.superTau.taus)));

const hostOf = (p: ResolvedProject) => p.tracks[0].mediaRef.id;

/** The parts of a batch, each planned on what the ones before it left: words of the host silenced one
 *  at a time (the second out of a piece the first made, the third next to it), the composition's
 *  clips cut (the start card's, a marker's), and markers put on clips that a later part removes. */
const PARTS: ((p: ResolvedProject) => Edit[])[] = [
  (p) => buildTrackRedactEdit(p, { op: "redact", clock: "seq", track: trackById(hostOf(p)), s0: asSeq(11), s1: asSeq(12) }),
  (p) => buildTrackRedactEdit(p, { op: "redact", clock: "seq", track: trackById(hostOf(p)), s0: asSeq(2), s1: asSeq(3) }),
  (p) => buildTrackRedactEdit(p, { op: "redact", clock: "seq", track: trackById(hostOf(p)), s0: asSeq(3), s1: asSeq(4) }),
  (p) => [{ type: "setMarkers", compositionId: CUT, markers: clipsOf(p.doc).map((t) => ({ tauId: t.id, text: t.id })) }],
  (p) => [{ type: "replaceTau", tauId: clipsOf(p.doc)[2].id, newTaus: [] }],
  (p) => { const [t] = clipsOf(p.doc); return [{ type: "replaceTau", tauId: t.id, newTaus: [{ mediaRefId: t.audioSegment!.mediaRefId, offset: asRef(1), duration: 1 }, { mediaRefId: t.audioSegment!.mediaRefId, offset: asRef(3), duration: 2 }] }]; },
];
/** what the sketch of a part is planned on, and the lists it came to */
function inParts(p: ResolvedProject): { batch: Txn; lists: Edit[][] } {
  const lists: Edit[][] = [];
  let batch = begin(p);
  for (const part of PARTS) {
    lists.push(part(batch.sketch));
    batch = batch.run(lists.at(-1)!);
  }
  return { batch, lists };
}
/** the ids of new markers are random: numbered as they come */
const settled = (p: ResolvedProject): string => {
  const ids = [...new Set(p.doc.compositions.flatMap((c) => c.timeline.noAudioTrack!.components.map((x) => x.id as string)))];
  return ids.reduce((s, id, i) => s.replaceAll(id, `marker-${i}`), bytes(p));
};

describe.each(Object.keys(FIXTURES) as FixtureName[])("a batch in parts: %s", (name) => {
  it("is the batch whole, wherever it is parted, on both paths", () => {
    const p = load(name);
    const was = bytes(p);
    const { batch, lists } = inParts(p);
    const whole = settled(begin(p).run(lists.flat()).commit());
    expect(settled(batch.commit())).toBe(whole);
    expect(settled(batch.commit({ share: true }))).toBe(whole);
    for (let i = 1; i < lists.length; i++) expect(settled(begin(p).run(lists.slice(0, i).flat()).run(lists.slice(i).flat()).commit()), `parted at ${i}`).toBe(whole);
    expect(settled(applyEdits(p, batch.edits))).toBe(whole);
    expect(batch.edits.filter((e) => e.type === "rebuildSequenceAlignment")).toHaveLength(1);
    expect(bytes(p)).toBe(was);
  });
  it("the clips it was planned on are the clips it leaves, ids and all", () => {
    const { batch } = inParts(load(name));
    const words = (s: string) => s.replace(/"string":"(?:[^"\\]|\\.)*"/g, ""); // a rebuild writes compositions' texts
    expect(words(clips(batch.sketch))).toBe(words(clips(batch.commit())));
  });
});

describe("a batch", () => {
  const p = load("plain");
  const track = p.tracks[0].scene.timeline.superTau.taus[0];
  const silence = PARTS[0](p);
  it("with nothing in it is the project itself", () => expect(begin(p).run([]).commit()).toBe(p));
  it("stays as it was when a part cannot be done", () => {
    const one = begin(p).run(silence);
    expect(() => one.run([{ type: "replaceTau", tauId: "gone", newTaus: [] }]).sketch).toThrow(/gone/);
    expect(bytes(one.commit())).toBe(bytes(applyEdits(p, silence)));
  });
  it("that cuts a track and never asks for the rebuild does not commit", () => {
    const cut = begin(p).run(silence.filter((e) => e.type === "replaceTau"));
    expect(cut.sketch.tracks[0].scene.timeline.superTau.taus.length).toBeGreaterThan(1);
    expect(() => cut.commit()).toThrow(new RegExp(`${track.id} is a track clip`));
  });
  it("asked twice for a rebuild does one, with all both ask of it", () => {
    const seq = p.sequences[0].mediaRef.id;
    const ask = (more: object): Edit => ({ type: "rebuildSequenceAlignment", sequenceMediaRefId: seq, ...more });
    const pin = (at: string, trailing: string) => ({ at, trailing });
    const both = begin(p).run([ask({ storedTrailing: [pin("a", " "), pin("b", " ")], preserveCompText: true, spans: [[1, 2]] })]).run([ask({ storedTrailing: [pin("b", "\n")], full: true })]);
    expect(both.edits).toEqual([ask({ storedTrailing: [pin("a", " "), pin("b", "\n")], full: true, spans: [[1, 2]] })]);
  });
});
