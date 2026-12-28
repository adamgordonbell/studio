/**
 * undo-cases.test.ts — the writes test/undo-exact.test.ts found an undo (or a redo) wrong on, by name
 * and at their smallest. Each says what a user saw. The law is that file's: the bytes come back.
 */
import { describe, expect, it } from "vitest";
import { asComp, asRef, asSeq, asTrack } from "../lib/clock-types.js";
import { pieceOf } from "../lib/clip-piece.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { buildCompCutBatchEdits, buildCompRangeDeleteEdits, buildFstEdits, buildTrackRedactBatchEdits, buildTrackRedactRangeEdits, type FstEdit } from "../lib/fst/edits.js";
import type { ActionEntry } from "../lib/fst/resolved.js";
import { undoRows } from "../lib/fst/undo-rows.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { rowsForWrite } from "../lib/fst/write-record.js";
import { asTrackRefId, trackById } from "../lib/id-types.js";
import { anchoredComponents } from "../lib/store/anchors.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { Edit } from "../lib/store/types.js";
import type { ResolvedProject } from "../lib/types.js";
import { FIXTURES, SEQ, type FixtureName } from "./edit-table-fixtures.js";
import { rebuildsForTracks } from "../lib/track-sequences.js";
import { must } from "../lib/maps.js";
import { halved, history, one, parting, press, revert, settled, uneven } from "./undo-harness.js";

const HOST = trackById(asTrackRefId("rec-host")), GUEST = trackById(asTrackRefId("rec-guest"));
const on = (f: FixtureName) => settled(resolveProject(FIXTURES[f](), f === "twins" ? { scope: { sequenceRefIds: [SEQ] } } : undefined));
const op = (e: object) => (p: ResolvedProject): Edit[] => buildFstEdits(p, e as FstEdit);
const silence = (track: typeof HOST, s0: number, s1: number) => op({ op: "redact", clock: "track", track, s0: asTrack(s0), s1: asTrack(s1) });
const cut = (s0: number, s1: number) => op({ op: "cut", comp: "cut", tauId: "cut-1", refId: "seq", s0: asRef(s0), s1: asRef(s1) });
const deleted = (t0: number, t1: number) => (p: ResolvedProject) => buildCompRangeDeleteEdits(p, { comp: "cut", t0: asComp(t0), t1: asComp(t1) });
const clips = (p: ResolvedProject) => p.compositions[0].composition.timeline.superTau.taus;
const strike = (id: string, from: number, to: number) => (p: ResolvedProject): Edit[] => {
  const t = must(clips(p).find((x) => x.id === id), "clip"), a = must(t.audioSegment, "audio"), end = a.offset + a.duration;
  const piece = (x: number, y: number, isBlocked: boolean) => pieceOf(a, asRef(x), y - x, { ...t, isBlocked });
  return [{ type: "replaceTau", tauId: id, newTaus: [piece(a.offset, from, false), piece(from, to, true), piece(to, end, false)] }];
};

/** The writes one on another, taken back and done again, the document as it was at each step. */
function backAndOn(p: ResolvedProject, ...writes: ((p: ResolvedProject) => Edit[])[]) {
  const at = [p], log: ActionEntry[] = [];
  for (const make of writes) {
    const pre = at[at.length - 1], edits = make(pre), after = applyEdits(pre, edits);
    expect(edits.length).toBeGreaterThan(0);
    log.push(...rowsForWrite({ op: "test" as never, at: "2026-01-01T00:00:00.000Z", pre, edits, after, maker: "editor" }));
    at.push(after);
  }
  let q = at[at.length - 1];
  const same = (i: number, key: "undo" | "redo") => expect(parting(at[i], (q = press(q, log, key))), `${key} to ${i}`).toBeNull();
  for (let i = writes.length - 1; i >= 0; i--) same(i, "undo");
  for (let i = 1; i <= writes.length; i++) same(i, "redo");
  return at;
}

describe("a merge taken back when its clip was edited since", () => {
  it("is refused (what was silenced or cut out of the merged clip came back)", () => {
    const halves = settled(halved(on("plain"))), merge = op({ op: "merge", comp: "cut", headTauId: clips(halves)[0].id });
    for (const since of [silence(HOST, 1.1, 1.9), op({ op: "cut", comp: "cut", tauId: clips(halves)[0].id, refId: "seq", s0: asRef(1.1), s1: asRef(1.9) })]) {
      const log: ActionEntry[] = [], step = (p: ResolvedProject, make: (p: ResolvedProject) => Edit[], maker: ActionEntry["maker"]) => {
        const edits = make(p), after = applyEdits(p, edits);
        log.push(...rowsForWrite({ op: "test" as never, at: "2026-01-01T00:00:00.000Z", pre: p, edits, after, maker }));
        return after;
      };
      const p = step(step(halves, merge, "editor"), since, { command: "edit-comp" });
      expect(() => press(p, log, "undo")).toThrow(/edited since/);
    }
  });
});

describe("a heading, a card or a layer", () => {
  const places = (p: ResolvedProject) => anchoredComponents(p.compositions[0].composition.timeline).map((c) => [c.id, c.tauAnchor.tauId, c.tauAnchor.location]);
  it("stays on its word when another word of its clip is silenced (it went to the clip's first word)", () => {
    const p = on("cards");
    expect(places(p)).toContainEqual(["cut-early", "cut-1", 6]);
    expect(places(applyEdits(p, silence(HOST, 3.2, 3.8)(p)))).toContainEqual(["cut-early", "cut-1", 6]);
  });
  it("goes back to its word when the undo brings that word back (it stayed on the next one)", () => void backAndOn(on("cards"), cut(1.1, 1.9)));
  it("stays on its word when that is struck, and when another word of the struck clip is silenced (it went to the clip's first word)", () => {
    const at = backAndOn(on("cards"), strike("cut-1", 0.1, 4.9), silence(HOST, 2.1, 2.9));
    expect(at.map((p) => places(p).find(([id]) => id === "cut-early")?.[2])).toEqual([6, 6, 6]);
  });
  it("standing after a clip's last word goes back there (it went before the word)", () => {
    const tail = (s0: number, s1: number) => op({ op: "cut", comp: "cut", tauId: "cut-3", refId: "seq", s0: asRef(s0), s1: asRef(s1) });
    backAndOn(on("pinned"), tail(11.2, 13), tail(10.8, 11.2));
  });
  it("whose word is cut goes to the next word of its clip, though the clip before is cut in the same write (it went to that one's end)", () => {
    const p = on("cards"), both = buildCompCutBatchEdits(p, "cut", [{ s0: asRef(6.3), s1: asRef(6.8) }, { s0: asRef(10), s1: asRef(11.8) }], "seq").edits;
    expect(places(applyEdits(p, both))).toContainEqual(["cut-middle", "cut-3", 0]);
  });
});

describe("a composition's clip", () => {
  it("that is all filler is taken out by the filler's cut, and comes back as itself (the cut was refused)", () => {
    const p = on("plain"), t = clips(p)[1], a = must(t.audioSegment, "audio");
    const all = (from: number, to: number) => op({ op: "cut", comp: "cut", tauId: t.id, refId: a.mediaRefId, s0: a.offset + from, s1: a.offset + a.duration - to });
    for (const make of [all(0, 0), all(0.01, 0.015)]) {
      const [, after] = backAndOn(p, make);
      expect(clips(after).map((x) => x.id)).toEqual(clips(p).filter((x) => x !== t).map((x) => x.id));
    }
  });
  it("whose edge moves by less than a band is long comes back (nothing was recorded of the move)", () => {
    const p = on("cards"), a = must(clips(p)[0].audioSegment, "audio");
    const edge = (e: "start" | "end", to: number) => op({ op: "trim", comp: "cut", tauId: clips(p)[0].id, edge: e, toSrcTime: asRef(to) });
    backAndOn(p, edge("end", a.offset + a.duration - 0.01), edge("start", a.offset + 0.012), cut(1.1, 1.9), edge("start", a.offset));
  });
  it("deleted whole, comes back as itself (the clip beside it grew over its time)", () => {
    const [p, after] = backAndOn(on("plain"), op({ op: "remove-taus", comp: "cut", tauIds: ["cut-2"] }));
    expect([clips(p).length, clips(after).length]).toEqual([4, 3]);
  });
  it("deleted whole as the one beside it is trimmed: a delete, not a merge", () =>
    void backAndOn(on("plain"), (p) => buildCompCutBatchEdits(p, "cut", [{ s0: asRef(16.4), s1: asRef(16.8) }]).edits, deleted(12.8, 17)));
  it("struck, undone, is struck again by a redo (it was refused: part of a larger clip)", () => void backAndOn(on("plain"), strike("cut-2", 6.2, 6.8)));
  it("struck, undone and struck again has its pieces to the last bit", () => {
    backAndOn(on("plain"), strike("cut-3", 12.259911023918539, 12.8));
    backAndOn(on("plain"), (p) => buildCompCutBatchEdits(p, "cut", [{ s0: asRef(1.9738619262934662), s1: asRef(5) }], "seq").edits, strike("cut-1", 0.6036108659351066, 1.8));
  });
  it("deleted whole where its speaker plays from a hair after its start comes back whole (a hundredth of a second stayed out)", () =>
    void backAndOn(on("plain"), silence(HOST, 10.3, 12.81), (p) => buildCompCutBatchEdits(p, "cut", [{ s0: asRef(11), s1: asRef(12.803) }], "seq").edits, deleted(11, 11.197)));
  it("trimmed outward and back has the flags it had", () => void backAndOn(on("plain"), op({ op: "trim", comp: "cut", tauId: "cut-3", edge: "end", toSrcTime: asRef(13.6) })));
  it("grown past its last word and back ends its paragraph again (the break was lost)", () =>
    void backAndOn(on("plain"), op({ op: "remove-taus", comp: "cut", tauIds: ["cut-2"] }), op({ op: "trim", comp: "cut", tauId: "cut-1", edge: "end", toSrcTime: asRef(6.9) })));
  it("merged is one row to a command too, with what stands on it", () => {
    const p = settled(halved(on("cards")));
    expect(manualEntriesForEdits(p, op({ op: "merge", comp: "cut", headTauId: "cut-2" })(p), { op: "merge" })).toHaveLength(1);
  });
  it("merged, unmerged, is merged again by a redo (there was nothing to redo)", () => void backAndOn(settled(halved(on("plain"))), op({ op: "merge", comp: "cut", headTauId: "cut-1" })));
});

describe("a silence", () => {
  it("that touches one made before is taken back alone (it was refused)", () => void backAndOn(on("plain"), silence(GUEST, 5.2, 5.8), silence(GUEST, 5.8, 6.8)));
  it("laid over an earlier one from both sides gives both sides back (one was lost, and the track grew)", () =>
    void backAndOn(on("plain"), silence(GUEST, 5.2, 5.9), (p) => buildTrackRedactRangeEdits(p, { track: GUEST, s0: asSeq(4.1), s1: asSeq(7.4) }).edits));
  it("over a whole short clip between two that are not as long as the recording there gives it back in its place (it came back 1.3 s off)", () => {
    const p = settled(uneven(on("plain"))), track = trackById(p.tracks[0].mediaRef.id);
    backAndOn(p, silence(track, 5.1, 6));
    backAndOn(p, silence(track, 5.1, 5.7));
  });
  it("up to the very middle of a word gives the word back once (it was said twice)", () => void backAndOn(on("plain"), silence(HOST, 1.2, 1.5)));
  it("inside a word, most of the word on neither side, gives back its capital and its comma (they were lost)", () => {
    const [p] = backAndOn(on("plain"), silence(HOST, 4.49, 4.59)), t = p.tracks[0].scene.timeline.superTau.taus[0];
    expect(t.text.string).toContain("delta echo.\n");
    backAndOn(on("plain"), silence(HOST, 1.44, 1.56));
  });
  it("over a whole clip beside another that is not as long as the recording there gives it back (it was refused)", () => {
    const p = settled(uneven(on("plain"))), track = trackById(p.tracks[0].mediaRef.id);
    backAndOn(p, silence(track, 0, 3.8), silence(track, 3.8, 4));
  });
  it("given back in part, and that undone, is the silence it was, between the clips that were there (their ids were others)", () => {
    const given = (s0: number, s1: number) => op({ op: "restore", track: GUEST, s0: asSeq(s0), s1: asSeq(s1) });
    for (const [s0, s1] of [[6, 8.4], [6, 7], [7.5, 8.4]]) backAndOn(on("plain"), silence(GUEST, 6, 8.4), given(s0, s1));
  });
  it("given back in part, and that undone, leaves the clip beside it its paragraph's end (it became a space)", () =>
    void backAndOn(on("plain"), silence(GUEST, 15.2, 16.8), op({ op: "restore", track: GUEST, s0: asSeq(15.2), s1: asSeq(16) })));
  it("given back in part, undone and done again, has the space it had there, but not in place of a break set since", () => {
    const given = op({ op: "restore", track: GUEST, s0: asSeq(15.2), s1: asSeq(16) });
    const [, , p] = backAndOn(on("plain"), silence(GUEST, 15.2, 19.9), given);
    const said = (q: ResolvedProject) => q.tracks[1].scene.timeline.superTau.taus[0].text.string;
    expect(said(p)).toContain("juliet. papa");
    const p0 = on("plain"), log: ActionEntry[] = [];
    const wrote = (pre: ResolvedProject, make: (p: ResolvedProject) => Edit[]) => { const edits = make(pre), after = applyEdits(pre, edits); log.push(...rowsForWrite({ op: "test" as never, at: "2026-01-01T00:00:00.000Z", pre, edits, after, maker: "editor" })); return after; };
    const undone = press(wrote(wrote(p0, silence(GUEST, 15.2, 19.9)), given), log, "undo");
    const t = undone.tracks[1].scene.timeline.superTau.taus[0];
    expect(t.text.string).toMatch(/juliet\.\n$/);
    const a = must(t.audioSegment, "audio");
    const since = applyEdits(undone, [{ type: "replaceTau", tauId: t.id, newTaus: [{ ...pieceOf(a, a.offset, a.duration, t), text: t.text.string.replace("\n", "\n\n") }] }, ...rebuildsForTracks(undone, new Set([undone.tracks[1].mediaRef.id]))]);
    expect(said(since)).toMatch(/juliet\.\n\n$/);
    expect(said(press(since, log, "redo"))).toContain("juliet.\n\npapa");
  });
  it("of every word there is gives the transcript back (it stayed empty, with the words on the tracks)", () => {
    const [, gone] = backAndOn(on("plain"), (p) => buildTrackRedactBatchEdits(p, [HOST, GUEST].map((track) => ({ track, s0: asTrack(0.1), s1: asTrack(19.9) }))).edits);
    expect(gone.sequences.map((s) => s.formattedWords.length)).toEqual([0]);
  });
  it("in a clip that grew when another was given back leaves that one as it grew (it stayed in two)", () =>
    void backAndOn(on("plain"), silence(HOST, 4, 5.2), op({ op: "restore", track: HOST, s0: asSeq(4), s1: asSeq(5.2) }), silence(HOST, 2.2, 2.8), silence(HOST, 1.2, 1.8)));
  it("on two tracks at once is done again as it was", () =>
    void backAndOn(on("plain"), (p) => buildTrackRedactBatchEdits(p, [{ track: HOST, s0: asTrack(1.2), s1: asTrack(1.8) }, { track: GUEST, s0: asTrack(6.2), s1: asTrack(6.8) }]).edits));
});

describe("a composition's last clip, taken and put back", () => {
  const removed = (...ids: string[]) => op({ op: "remove-taus", comp: "cut", tauIds: ids });
  const ALL = ["cut-1", "cut-2", "cut-3", "cut-4"];
  it.each(Object.keys(FIXTURES) as FixtureName[])("%s: its cards, headings, layers and cues come back with it (they were gone)", (f) => {
    backAndOn(on(f), removed(...ALL));
    backAndOn(on(f), ...ALL.map((id) => removed(id)));
    for (const by of ["editor", "command"] as const) one(on(f), "remove every clip", 1, by);
  });
  it("a clip put in since keeps what stands on it", () => {
    const p = on("cards"), edits = removed(...ALL)(p), after = applyEdits(p, edits), log = rowsForWrite({ op: "test" as never, at: "2026-01-01T00:00:00.000Z", pre: p, edits, after, maker: "editor" });
    const t = must(clips(p)[0], "clip"), a = must(t.audioSegment, "audio");
    const { text, ...rest } = structuredClone(t);
    const since = applyEdits(after, [{ type: "restoreTaus", compositionId: p.compositions[0].composition.id, beforeTauId: null, newTaus: [{ mediaRefId: must(a.mediaRefId, "ref"), offset: asRef(1), duration: 1, text: text.string, clip: { ...rest, id: "since" } }] }]);
    const mine = anchoredComponents(since.compositions[0].composition.timeline).map((c) => c.id);
    expect(mine).toHaveLength(1);
    const back = anchoredComponents(press(since, log, "undo").compositions[0].composition.timeline);
    expect(back.map((c) => c.id).sort()).toEqual([...mine, ...anchoredComponents(p.compositions[0].composition.timeline).map((c) => c.id)].sort());
  });
});

describe("two clips a command deleted with a range, undone", () => {
  const byCommand = (p: ResolvedProject, t0: number, t1: number) => {
    const edits = buildCompRangeDeleteEdits(p, { comp: "cut", t0: asComp(t0), t1: asComp(t1) }), rows = manualEntriesForEdits(p, edits, { op: "cut" });
    const undone = revert(applyEdits(p, edits), rows, [...rows]);
    expect(parting(p, undone)).toBeNull();
    return undone;
  };
  it("play in the order they did (the second came first)", () =>
    expect(clips(byCommand(on("plain"), 3, 14)).map((t) => t.id)).toEqual(["cut-1", "cut-2", "cut-3", "cut-4"]));
  it("leave the cards on them in the order they were", () => void byCommand(on("cards"), 4.83, 10.57));
});

describe("the places a wide sweep of seeds found", () => {
  it("a break the undo of audio given back made is a space again when it is done again", () => history(on("cards"), "cards 206411", 2 + (206411 % 3)));
  const halvesOf = (f: FixtureName) => settled(halved(on(f)));
  it("a silenced clip redone is as long as it was, to the last bit", () => {
    history(halvesOf("trackRef"), "trackRef 2436", 2);
    history(halvesOf("twins"), "twins 4232", 4);
  });
  it("a card on a clip with no words left has one place in it", () => history(on("struck"), "struck 5351", 4));
  it("a card on a word the track's clip starts inside", () => history(halvesOf("cards"), "cards 6176", 4));
  it("a silence and the clip beside it that have each other's ids get their own back", () => void one(settled(uneven(on("plain"))), "redact a batch", 36, "command"));
});

// A pause that was all of a clip is a silence and a sliver both, and its cut clears both rows. A piece's id comes from the clip it
// was cut from: where that clip is cut again by the same write, its new piece has the id of the one that went, which came back twice.
it("a clip taken out whole that cleared two findings comes back once", () => {
  const begun = on("plain"), comp = must(begun.compositions[0].composition.name, "a name"), first = clips(begun)[0], a = must(first.audioSegment, "audio");
  const cuts = (...pieces: [number, number][]): Edit[] => [{ type: "replaceTau", tauId: first.id, newTaus: pieces.map(([at, long]) => pieceOf(a, asRef(a.offset + at), long, first)) }];
  const start = settled(applyEdits(begun, cuts([0, 3], [3.85, 0.3]))), pause = clips(start)[1];
  const whole: Edit[] = [{ type: "replaceTau", tauId: pause.id, newTaus: [] }], split = cuts([0, 0.9], [1.1, 1.9]);
  const row = (edits: Edit[]) => manualEntriesForEdits(start, edits, { op: "trim-silence", comp }), log: ActionEntry[] = [...row(whole), ...row(split), ...row(whole)];
  const after = applyEdits(start, [...whole, ...split]); // the last clip first, as a trim plans them
  expect(clips(after)[1].id).toBe(pause.id);
  const { project } = undoRows(after, log, { live: new Set(log.map((r) => r.id)), log });
  expect(clips(project).map((t) => t.audioSegment?.duration)).toEqual(clips(start).map((t) => t.audioSegment?.duration));
});
