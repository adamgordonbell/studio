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
import { asRef, asSeq } from "../lib/clock-types.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { buildFstEdits, type FstEdit } from "../lib/fst/edits.js";
import { computeEditorRevert } from "../lib/fst/editor-revert.js";
import { reversingRow } from "../lib/fst/recorded-row.js";
import type { ActionEntry } from "../lib/fst/resolved.js";
import { rowsForWrite } from "../lib/fst/write-record.js";
import { spreadEditsFromPlan, type SpreadPlan } from "../lib/spread-edits.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { Edit } from "../lib/store/types.js";
import type { ResolvedProject } from "../lib/types.js";
import { CUT, FIXTURES, SEQ, clipsOf } from "./edit-table-fixtures.js";
import { settled } from "./undo-harness.js";

type Write = (p: ResolvedProject) => Edit[];
const op = (e: object): Write => (p) => buildFstEdits(p, e as FstEdit);
const cut = (s0: number, s1: number, tauId = "cut-1") => op({ op: "cut", comp: CUT, tauId, refId: SEQ, s0: asRef(s0), s1: asRef(s1) });
/** The second speaker is pushed back at `pSecond`, the first at `pFirst`. */
const spread = (pSecond: number, pFirst: number, first = "guest", d = 0.6): Write => (p) => {
  const r = spreadEditsFromPlan(p, { first, second: first === "guest" ? "host" : "guest", pSecond: asSeq(pSecond), pFirst: asSeq(pFirst), d } as SpreadPlan);
  if ("reason" in r) throw new Error(r.reason);
  return r.edits;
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
