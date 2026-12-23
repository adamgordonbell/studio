import { describe, it, expect } from "vitest";
import { compositionCuts, cutFile, findCompositionByIdOrName, notCarried, recordedTrack, type SourceCut } from "../lib/composition-source.js";
import { asRef } from "../lib/clock-types.js";
import { keepLines } from "../cli/sync-edits.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { keptClips } from "../lib/extract-edits.js";
import { backupProject } from "./fixture-docs.js";
import { FIXTURES, HOST, MUSIC, clipsOf, narrated } from "./edit-table-fixtures.js";
import type { DescriptDocument, MediaRef, ResolvedComposition, ResolvedSequence } from "../lib/types.js";

const recording = { id: "rec-1", assetGuid: "guid-rec", displayName: "Adam Bell" } as unknown as MediaRef;
const comp = (id: string, name: string, refs: MediaRef[]) =>
  ({
    composition: { id, name },
    taus: refs.map((r) => ({ id: `clip-${r.id}`, audioSegment: { mediaRefId: r.id, offset: 0, duration: 1 } })),
    duration: 0,
    sourceRefs: new Map(refs.map((r) => [r.id, r])),
  }) as unknown as ResolvedComposition;

const cutsOf = (doc: DescriptDocument) => { const p = resolveProject(doc); return compositionCuts(p.compositions[0], p.sequences); };
const ranges = (c: SourceCut) => c.keeps.map((k) => [k.sourceStartMs / 1000, k.sourceEndMs / 1000, k.compStartMs / 1000]);

describe("compositionCuts of one source", () => {
  it("a composition cut straight from one recording (no sequence) is that recording, named by displayName", () => {
    const { cuts: [s, ...more] } = compositionCuts(comp("c1", "edited", [recording]), []);
    expect(more).toEqual([]);
    expect(s.kind).toBe("recording");
    expect(s.tracks.map((t) => t.name)).toEqual(["Adam Bell"]);
    expect(s.tracks[0].mediaRef.id).toBe("rec-1");
  });

  it("a composition over a sequence is that sequence's tracks", () => {
    const combined = { id: "seq-ref", audio: { trackSceneIds: ["s1"] } } as unknown as MediaRef;
    const seq = {
      mediaRef: combined,
      transcript: { name: "Sequence 1" },
      tracks: [{ scene: { name: "cam-a" }, mediaRef: recording }],
    } as unknown as ResolvedSequence;
    const { cuts: [s] } = compositionCuts(comp("c1", "edited", [combined]), [seq]);
    expect(s.kind).toBe("sequence");
    expect(s.tracks.map((t) => t.name)).toEqual(["cam-a"]);
  });

  it("throws when the clips point at nothing downloadable", () => {
    const noFile = { id: "x" } as unknown as MediaRef;
    expect(() => compositionCuts(comp("c1", "edited", [noFile]), [])).toThrow(/no source/);
  });

  it("holds the clips that cite the sequence's own recording", () => {
    const doc = FIXTURES.plain();
    clipsOf(doc)[0].audioSegment!.mediaRefId = HOST;
    const { cuts } = cutsOf(doc);
    expect(cuts.map((c) => c.label)).toEqual(["seq"]);
    expect(ranges(cuts[0])).toEqual([[0, 13, 0], [15, 20, 13]]);
  });

  it("writes the list without places: nothing plays between its keeps", () => {
    const all = cutsOf(FIXTURES.plain());
    expect(keepLines(cutFile(all.cuts[0], all, {}, "Host.edits.msm"))).toEqual(["0-13000", "15000-20000"]);
  });
});

describe("compositionCuts of several sources", () => {
  it("each has its own list, and each keep says when it plays: the narration was written as cuts of the interview", () => {
    const all = cutsOf(narrated());
    expect(all.cuts.map((c) => [c.label, c.tracks.map((t) => t.name)])).toEqual([["seq", ["Host", "Guest"]], ["seq-narration", ["Narration"]]]);
    const [talk, narration] = all.cuts;
    expect(ranges(narration)).toEqual([[0, 5, 0], [10, 13, 10], [5, 10, 23], [15, 20, 28]]);
    expect(ranges(talk)).toEqual([[5, 10, 5], [15, 20, 13], [0, 5, 18]]);
    expect(keepLines(cutFile(narration, all, {}, "Narration.edits.msm"))[1]).toBe("10000-13000 # at 10000");
  });

  it("clips that carry on from each other are two keeps when another source plays between them", () => {
    const doc = narrated();
    clipsOf(doc).splice(3);
    clipsOf(doc)[2].audioSegment!.offset = asRef(5); // narration 0-5, talk 5-10, narration 5-8
    expect(ranges(cutsOf(doc).cuts[1])).toEqual([[0, 5, 0], [5, 8, 10]]);
  });

  it("a file beside the sequence is a source of its own; with nothing behind it, its clips are named and left out", () => {
    const doc = FIXTURES.plain(), [clip] = clipsOf(doc);
    clip.audioSegment!.mediaRefId = MUSIC;
    const bare = cutsOf(doc);
    expect(bare.cuts.map((c) => c.label)).toEqual(["seq"]);
    expect(notCarried(bare, new Set(bare.cuts))).toEqual([`"music.wav" has no recording behind it: 1 clip left out`]);
    doc.mediaLibrary.mediaRefs.find((r) => r.id === MUSIC)!.assetGuid = "guid-music";
    const all = cutsOf(doc);
    expect(all.cuts.map((c) => [c.label, ranges(c)])).toEqual([["seq", [[5, 13, 5], [15, 20, 13]]], ["music.wav", [[0, 5, 0]]]]);
    expect(notCarried(all, new Set([all.cuts[0]]))).toEqual([`"music.wav" also plays, 5.0 s in 1 pieces: no track of it is in this project`]);
    clip.isBlocked = true;
    expect(cutsOf(doc).cuts.map((c) => c.label)).toEqual(["seq"]);
  });

  it("two tracks of one name are told apart, and a project's record finds its own by the recording", () => {
    const take = (n: number) => ({ id: `rec-${n}`, assetGuid: `guid-${n}`, displayName: "take" }) as unknown as MediaRef;
    const { cuts } = compositionCuts(comp("c1", "raw", [take(1), take(2)]), []);
    const names = cuts.flatMap((c) => c.tracks.map((t) => t.name));
    expect(new Set(names).size).toBe(2);
    expect(recordedTrack(cuts, { name: "take", assetGuid: "guid-2" })?.cut).toBe(cuts[1]);
    expect(recordedTrack(cuts, { name: "take", assetGuid: "gone" })?.cut).toBe(cuts[0]);
    expect(recordedTrack(cuts, { name: "other", assetGuid: "gone" })).toBeUndefined();
  });
});

describe.each([
  ["112/112.debackup", "draft2", 6],
  ["112/112.debackup", "draft1", 4],
  ["116/116.debackup", "draft1", 3],
  ["116/116.debackup", "narration raw", 3],
])("%s %s", (file, name, sources) => {
  it("every clip it plays is in one source's list, in order, where it plays, and the lists hold nothing else", async () => {
    const p = await backupProject(file);
    const c = p.compositions.find((x) => x.composition.name === name)!;
    const { cuts, leftOut } = compositionCuts(c, p.sequences);
    expect(leftOut).toEqual([]);
    expect(cuts).toHaveLength(sources);
    // the lists as written, played back: pieces of a recording, each at its time in the composition
    const all = { cuts, leftOut };
    const played = cuts
      .flatMap((cut) => keepLines(cutFile(cut, all, {}, "x")).map((l) => { const [from, to, at] = l.match(/\d+/g)!.map(Number); return { ref: cut.refId, from, to, at }; }))
      .sort((a, b) => a.at - b.at);
    let i = 0, into = 0;
    for (const { tau: { audioSegment: s }, atMs } of keptClips(c)) {
      const k = played[i], from = Math.round(s.offset * 1000), ms = Math.round((s.offset + s.duration) * 1000) - from;
      expect(k.ref).toBe(s.mediaRefId);
      expect(Math.abs(k.from + into - from)).toBeLessThanOrEqual(2);
      if (into === 0) expect(k.at).toBe(atMs);
      into = from + ms - k.from;
      if (into >= k.to - k.from) { i++; into = 0; }
    }
    expect(i).toBe(played.length);
  });
});

describe("findCompositionByIdOrName", () => {
  const comps = [comp("id-a", "delivery cut", []), comp("id-b", "other", [])];
  it("prefers the id, so a rename in Descript still finds it", () => {
    expect(findCompositionByIdOrName(comps, { id: "id-a", name: "edited" }).composition.name).toBe("delivery cut");
  });
  it("falls back to the name, case-insensitive", () => {
    expect(findCompositionByIdOrName(comps, { name: "OTHER" }).composition.id).toBe("id-b");
  });
  it("throws listing what exists", () => {
    expect(() => findCompositionByIdOrName(comps, { name: "nope" })).toThrow(/"delivery cut", "other"/);
  });
});
