import { describe, it, expect } from "vitest";
import { compositionSource, findCompositionByIdOrName } from "../lib/composition-source.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { FIXTURES, HOST, MUSIC, clipsOf, narrated } from "./edit-table-fixtures.js";
import type { MediaRef, ResolvedComposition, ResolvedSequence } from "../lib/types.js";

const recording = { id: "rec-1", assetGuid: "guid-rec", displayName: "Adam Bell" } as unknown as MediaRef;
const comp = (id: string, name: string, refs: MediaRef[]) =>
  ({
    composition: { id, name },
    taus: refs.map((r) => ({ id: `clip-${r.id}`, audioSegment: { mediaRefId: r.id, offset: 0, duration: 1 } })),
    duration: 0,
    sourceRefs: new Map(refs.map((r) => [r.id, r])),
  }) as unknown as ResolvedComposition;

describe("compositionSource", () => {
  it("a composition cut straight from one recording (no sequence) is that recording, named by displayName", () => {
    const s = compositionSource(comp("c1", "edited", [recording]), []);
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
    const s = compositionSource(comp("c1", "edited", [combined]), [seq]);
    expect(s.kind).toBe("sequence");
    expect(s.tracks.map((t) => t.name)).toEqual(["cam-a"]);
  });

  it("throws when the clips point at nothing downloadable", () => {
    const noFile = { id: "x" } as unknown as MediaRef;
    expect(() => compositionSource(comp("c1", "edited", [noFile]), [])).toThrow(/no source/);
  });
});

describe("a composition of several sources", () => {
  it("is refused, naming them: the narration's times were written as cuts of the interview's files", () => {
    const p = resolveProject(narrated());
    expect(() => compositionSource(p.compositions[0], p.sequences)).toThrow(/more than one source \("seq", "seq-narration"\)/);
  });

  it("is refused for a clip of a file that is not in the sequence, unless it is struck", () => {
    const doc = FIXTURES.plain(), [clip] = clipsOf(doc);
    clip.audioSegment!.mediaRefId = MUSIC;
    const source = () => { const p = resolveProject(doc); return compositionSource(p.compositions[0], p.sequences); };
    expect(source).toThrow(/more than one source .*"music.wav"/);
    clip.isBlocked = true;
    expect(source().tracks.map((t) => t.name)).toEqual(["Host", "Guest"]);
  });

  it("is one source when a clip cites the sequence's own recording", () => {
    const doc = FIXTURES.plain();
    clipsOf(doc)[0].audioSegment!.mediaRefId = HOST;
    const p = resolveProject(doc);
    expect(compositionSource(p.compositions[0], p.sequences).kind).toBe("sequence");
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
