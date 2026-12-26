/**
 * undo-past-later-edits.test.ts — an edit taken back (or made again) from History when it is not the last
 * one: what is heard and said is what the later edits alone would have left. Found by replaying edits on
 * other documents; each case says what a user got instead.
 *
 * The document can hold other clips than it would have (a clip left in two flush pieces), so it is compared
 * by what it plays and says, and the app must take it.
 */
import { describe, expect, it } from "vitest";
import { appProblems } from "../lib/app-validate.js";
import { asComp, asRef, asSeq, asTrack } from "../lib/clock-types.js";
import { pieceOf } from "../lib/clip-piece.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { buildCompRangeDeleteEdits, buildFstEdits, type FstEdit } from "../lib/fst/edits.js";
import { computeEditorRevert } from "../lib/fst/editor-revert.js";
import { reversingRow } from "../lib/fst/recorded-row.js";
import type { ActionEntry } from "../lib/fst/resolved.js";
import { rowsForWrite } from "../lib/fst/write-record.js";
import { asTrackRefId, trackById } from "../lib/id-types.js";
import { must } from "../lib/maps.js";
import { spreadEditsFromPlan, type SpreadPlan } from "../lib/spread-edits.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { Edit } from "../lib/store/types.js";
import type { ResolvedProject } from "../lib/types.js";
import { CUT, FIXTURES, HOST, SEQ, clipsOf } from "./edit-table-fixtures.js";
import { settled } from "./undo-harness.js";

type Write = (p: ResolvedProject) => Edit[];
const op = (e: object): Write => (p) => buildFstEdits(p, e as FstEdit);
const cut = (s0: number, s1: number, tauId = "cut-1") => op({ op: "cut", comp: CUT, tauId, refId: SEQ, s0: asRef(s0), s1: asRef(s1) });
const trim = (tauId: string, edge: "start" | "end", to: number) => op({ op: "trim", comp: CUT, tauId, edge, toSrcTime: asRef(to) });
const silence = (s0: number, s1: number) => op({ op: "redact", clock: "track", track: trackById(asTrackRefId(HOST)), s0: asTrack(s0), s1: asTrack(s1) });
const deleted = (t0: number, t1: number): Write => (p) => buildCompRangeDeleteEdits(p, { comp: CUT, t0: asComp(t0), t1: asComp(t1) });
/** The second speaker is pushed back at `pSecond`, the first at `pFirst`. */
const spread = (pSecond: number, pFirst: number, first = "guest", d = 0.6): Write => (p) => {
  const r = spreadEditsFromPlan(p, { first, second: first === "guest" ? "host" : "guest", pSecond: asSeq(pSecond), pFirst: asSeq(pFirst), d } as SpreadPlan);
  if ("reason" in r) throw new Error(r.reason);
  return r.edits;
};
const strike = (id: string, from: number, to: number): Write => (p) => {
  const t = must(clipsOf(p.doc).find((x) => x.id === id), "clip"), a = must(t.audioSegment, "audio"), end = a.offset + a.duration;
  const piece = (x: number, y: number, isBlocked: boolean) => pieceOf(a, asRef(x), y - x, { ...t, isBlocked });
  return [{ type: "replaceTau", tauId: id, newTaus: [piece(a.offset, from, false), piece(from, to, true), piece(to, end, false)] }];
};

/** A document with its action log. */
class Editing {
  readonly log: ActionEntry[] = [];
  constructor(public p: ResolvedProject) {}
  /** Makes the write and gives its row. */
  write(make: Write): ActionEntry {
    const pre = this.p, edits = make(pre);
    this.p = applyEdits(pre, edits);
    const rows = rowsForWrite({ op: "test" as never, at: "2026-01-01T00:00:00.000Z", pre, edits, after: this.p });
    this.log.push(...rows);
    return rows[0];
  }
  /** Takes back that row: its write, or an undo's (which makes the write again). */
  revert(row: ActionEntry): ActionEntry {
    const pre = this.p, plan = computeEditorRevert(pre, row, this.log);
    if (!plan.ok) throw new Error(plan.reason);
    this.p = applyEdits(pre, plan.edits);
    const back = reversingRow(row, { pre, edits: plan.laneEdits, after: this.p }, { at: "2026-01-01T00:00:00.000Z" });
    this.log.push(back);
    return back;
  }
}
/** What the composition plays and says, and what each track does: flush pieces of one recording are one. */
function heard(p: ResolvedProject): string[] {
  return [clipsOf(p.doc), ...p.tracks.map((t) => t.scene.timeline.superTau.taus)].flatMap((taus) => {
    const runs: { on: string; from: number; to: number; said: string }[] = [];
    for (const { audioSegment: a, isBlocked, text } of taus) {
      if (!a) continue;
      const on = `${a.mediaRefId ?? "silence"}${isBlocked ? " struck" : ""}`, last = runs.at(-1), from = a.mediaRefId ? a.offset : 0;
      if (last?.on === on && (!a.mediaRefId || Math.abs(last.to - from) < 1e-6)) [last.to, last.said] = [last.to + a.duration, last.said + text.string];
      else runs.push({ on, from, to: from + a.duration, said: text.string });
    }
    return runs.map((r) => `${r.on} ${r.from.toFixed(3)}-${r.to.toFixed(3)} ${r.said.replace(/\s+/g, " ").trim()}`);
  });
}
const plain = () => settled(resolveProject(FIXTURES.plain()));
/** `plain`, whose composition goes on to play its second clip and then its first one again. */
function twice(): ResolvedProject {
  const doc = FIXTURES.plain(), clips = clipsOf(doc);
  clips.push({ ...structuredClone(clips[1]), id: "cut-2-again" }, { ...structuredClone(clips[0]), id: "cut-1-again" });
  return settled(resolveProject(doc));
}
const alone = (p: ResolvedProject, ...writes: Write[]) => writes.reduce((q, make) => applyEdits(q, make(q)), p);
function same(now: ResolvedProject, was: ResolvedProject): void {
  expect(heard(now)).toEqual(heard(was));
  expect(appProblems(now.doc).map((x) => x.message)).toEqual([]);
}
/** `first`, then `later`, then `first` taken back: `later` alone. */
function takenBackPast(first: Write, later: Write, p = plain()): void {
  const e = new Editing(p);
  const row = e.write(first);
  e.write(later);
  e.revert(row);
  same(e.p, alone(p, later));
}

describe("a cut taken back after a spread whose two silences stand either side of one of its edges", () => {
  // the row knew the cut by one speaker's recording, and that speaker had moved there before the composition did
  it("gives back all of it: the start, by the speaker the composition moves with (0.6 s of the other stayed out)", () => takenBackPast(cut(1.5, 3.2), spread(1.2, 2)));
  it("gives back all of it: the end", () => takenBackPast(cut(1.5, 3.2), spread(2.9, 4)));
  it("both edges, and whichever speaker is pushed back first", () => {
    takenBackPast(cut(1.5, 3.2), spread(1.2, 4));
    takenBackPast(cut(1.5, 3.2), spread(1.2, 2, "host"));
    takenBackPast(cut(1.5, 3.2), spread(2.9, 4, "host"));
    takenBackPast(cut(1.5, 3.2), spread(1.2, 4, "host"));
  });
  it("and one all inside it, or before it", () => {
    takenBackPast(cut(1.5, 3.2), spread(2, 3));
    takenBackPast(cut(1.5, 3.2), spread(0.9, 1.1));
  });
  it("and one further on in the same clip (it was refused: the clip was longer than the row said)", () => {
    takenBackPast(cut(1.5, 3.2), spread(4, 4.1));
    takenBackPast(cut(0, 1), spread(2, 3));
  });
});

describe("an edit made again in a composition that plays the same stretch twice", () => {
  const back = (make: Write) => {
    const e = new Editing(twice()), row = e.write(make), done = e.p;
    const undo = e.revert(row);
    same(e.p, twice());
    e.revert(undo);
    same(e.p, done);
  };
  it("cuts the clip that was cut, not the first that plays it", () => back(cut(1, 2, "cut-1-again")));
  it("takes away the one that was deleted, not both", () => back(op({ op: "remove-taus", comp: CUT, tauIds: ["cut-1-again"] })));
  it("strikes the one that was struck, not both", () => back(strike("cut-1-again", 1.1, 1.9)));
  it("a trim outward taken back shortens the clip it grew", () => {
    const e = new Editing(alone(twice(), trim("cut-1-again", "end", 3))), was = e.p;
    e.revert(e.write(trim("cut-1-again", "end", 4)));
    same(e.p, was);
  });
});

describe("a clip deleted whole, taken back after a word in it was silenced", () => {
  it("does not say the silenced word (the app refused the document)", () => {
    takenBackPast(deleted(0, 5), silence(2, 3));
    takenBackPast(deleted(0, 5), silence(0.1, 4.9));
  });
});

describe("audio given back to a composition, taken away again after a spread before it", () => {
  it("a cut undone, and made again: the same audio goes (what now stood at its old time went)", () => {
    const e = new Editing(plain()), undo = e.revert(e.write(cut(1.5, 3.2)));
    e.write(spread(0.5, 1));
    e.revert(undo);
    same(e.p, alone(plain(), cut(1.5, 3.2), spread(0.5, 1)));
  });
  it("a trim outward", () => {
    const short = alone(plain(), trim("cut-1", "end", 3)), e = new Editing(short), row = e.write(trim("cut-1", "end", 4));
    e.write(spread(0.5, 1));
    e.revert(row);
    same(e.p, alone(short, spread(0.5, 1)));
  });
  it("a clip deleted, undone, and deleted again", () => {
    const e = new Editing(plain()), undo = e.revert(e.write(deleted(0, 5)));
    e.write(spread(0.5, 1));
    e.revert(undo);
    same(e.p, alone(plain(), deleted(0, 5), spread(0.5, 1)));
  });
});

describe("a clip deleted whole, or a strike, taken back after a spread", () => {
  it("a delete, the spread inside it, before it, and across its edge", () => {
    for (const [a, b] of [[2, 3], [0.5, 1], [4.9, 6], [6, 7]]) takenBackPast(deleted(5, 10), spread(a, b));
    takenBackPast(deleted(5, 10), spread(6, 7, "host"));
    takenBackPast(deleted(5, 10), spread(4, 6, "host"));
  });
  it("an edge at the very place a silence went in at (a clip came back where it was, over the silence)", () => {
    takenBackPast(deleted(15, 18), spread(14.9, 15));
    takenBackPast(cut(1, 2), spread(0.9, 1));
    takenBackPast(cut(1, 2), spread(0.9, 2));
  });
  it("and with the speaker silenced over its edges since", () => {
    const e = new Editing(plain()), row = e.write(cut(1.1, 1.9));
    e.write(silence(0.9, 2.1));
    e.write(spread(0.3, 0.5));
    e.revert(row);
    same(e.p, alone(plain(), silence(0.9, 2.1), spread(0.3, 0.5)));
  });
  it("a strike", () => {
    for (const [a, b] of [[0.3, 0.9], [2, 3], [0.9, 2], [2.9, 4]]) takenBackPast(strike("cut-1", 1.1, 3.1), spread(a, b));
  });
});
