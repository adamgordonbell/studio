/** Which edits a write makes (lib/fst/write-plan.ts) and which History rows it owes (lib/fst/write-record.ts). */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { asTrack, asRef, plus } from "../lib/clock-types.js";
import { pieceOf } from "../lib/clip-piece.js";
import { buildFstEdits } from "../lib/fst/edits.js";
import { deriveViewSegments } from "../lib/fst/derive-segments.js";
import { newestUndoable, type ActionEntry } from "../lib/fst/resolved.js";
import { noWayBack } from "../lib/fst/recorded-row.js";
import { NotPlanned, planWrite, slowInputOf, type PlanInputs, type WritePlan } from "../lib/fst/write-plan.js";
import { unitsToUndo } from "../lib/fst/runs.js";
import { rowsForWrite, type RecordedWrite } from "../lib/fst/write-record.js";
import type { WriteRequest } from "../lib/fst/write-request.js";
import { compositionSubject } from "../lib/lint/subject.js";
import type { Issue } from "../lib/lint/types.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { isAudioTau, type ResolvedProject } from "../lib/types.js";
import { asTrackName, trackByName } from "../lib/id-types.js";
import { tierEdit as uiEdit } from "./ui-edit-slice.js";
import { COMP } from "./fst-commit-fuzz-util.js";

process.env.FST_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "fst-plan-"));

const AT = "2026-01-01T00:00:00.000Z";
const redact: WriteRequest = { kind: "edit", edit: { op: "redact", clock: "track", track: trackByName(asTrackName("adam")), s0: asTrack(5665), s1: asTrack(5665.4) } };
const inputs = (project: ResolvedProject, log: ActionEntry[] = [], more: Partial<PlanInputs> = {}): PlanInputs => ({
  projectId: "p",
  project,
  log: () => log,
  ignores: () => [],
  labelsFor: () => null,
  ...more,
});
const planned: (r: WriteRequest, at: PlanInputs) => WritePlan = planWrite;
const refusal = (r: WriteRequest, at: PlanInputs): NotPlanned => {
  try {
    planWrite(r, at);
  } catch (e) {
    if (e instanceof NotPlanned) return e;
    throw e;
  }
  throw new Error("it was planned");
};
/** Make a write as the server does: plan, apply, and its rows. */
function made(project: ResolvedProject, r: WriteRequest, log: ActionEntry[] = [], more: Partial<PlanInputs> = {}, findings?: { before: Issue[]; after: Issue[] }) {
  const plan = planned(r, inputs(project, log, more));
  const after = applyEdits(project, plan.edits, { share: true });
  const write: RecordedWrite = { op: plan.op, at: AT, comp: COMP, pre: project, edits: plan.rowEdits, after, spread: plan.spread, reversed: plan.reversed, via: plan.via, rows: plan.rows, maker: "editor" };
  const rows = rowsForWrite(write, findings);
  return { plan, after, rows, log: [...log, ...rows] };
}
/** The one write most of these start from. */
let first: ReturnType<typeof made> | undefined;
const redacted = () => (first ??= made(uiEdit(), redact));
const comp = () => uiEdit().compositions.find((c) => c.composition.name === COMP)!;

describe("planWrite", () => {
  it("names the slow input each write reads, so that it is fetched before the head is", () => {
    expect([slowInputOf({ kind: "resolve-slivers", comp: COMP }), slowInputOf({ kind: "trim-silence", comp: COMP, gaps: { scope: "all" } }), slowInputOf(redact)]).toEqual(["tiles", "mix", null]);
    expect(refusal({ kind: "trim-silence", comp: COMP, gaps: { scope: "all" } }, inputs(uiEdit())).message).toBe("trim-silence: no energy for this project");
  });

  it("undo, redo and revert reverse one row each, by the log, under the name of what they reverse", () => {
    const one = redacted();
    expect(one.rows).toMatchObject([{ op: "redact", comp: COMP, at: AT }]);
    const undo = made(one.after, { kind: "undo" }, one.log);
    expect(undo.rows).toMatchObject([{ op: "revert:redact", reverts: one.rows[0].id, via: "undo" }]);
    expect(undo.after.doc.sequenceScenes).toEqual(uiEdit().doc.sequenceScenes);
    const redo = made(undo.after, { kind: "redo" }, undo.log);
    expect(redo.rows).toMatchObject([{ op: "revert:revert:redact", reverts: undo.rows[0].id, via: "redo" }]);
    const revert = made(one.after, { kind: "revert", id: one.rows[0].id! }, one.log);
    expect(revert.rows).toMatchObject([{ op: "revert:redact", reverts: one.rows[0].id }]);
    expect(revert.rows[0].via).toBeUndefined();
    const again = refusal({ kind: "revert", id: one.rows[0].id! }, inputs(undo.after, undo.log));
    expect([again.op, again.message]).toEqual(["revert:redact", expect.stringContaining("already undone")]);
  });

  it("nothing in the log: an undo and a redo do nothing", () => {
    for (const kind of ["undo", "redo"] as const) expect(planned({ kind }, inputs(uiEdit()))).toMatchObject({ did: false, edits: [] });
  });

  it("undo and redo pass over a command's row, and one that does not say who made it", () => {
    const { after, rows: [own] } = redacted();
    for (const maker of [{ command: "mute" }, undefined]) {
      const theirs = { ...own, id: "theirs", maker }, back = { ...theirs, id: "back", reverts: "theirs", via: "undo" as const };
      expect(planned({ kind: "undo" }, inputs(after, [theirs]))).toMatchObject({ did: false, edits: [] });
      expect(planned({ kind: "redo" }, inputs(after, [theirs, back]))).toMatchObject({ did: false, edits: [] });
      expect(planned({ kind: "undo" }, inputs(after, [own, { ...theirs, applied: [] }])).reversed?.id).toBe(own.id);
    }
  });

  it("a row that cannot be reversed is refused by name, never answered with the document before", () => {
    const { after, rows } = redacted();
    // the clip it silenced is gone from the document the row is now read against
    const gone = { ...rows[0], id: "another", applied: rows[0].applied!.map((l) => ({ ...l, refId: "no-such-ref" })) } as ActionEntry;
    const r = refusal({ kind: "undo" }, inputs(after, [gone]));
    expect([r.op, r.message]).toEqual(["undo", expect.stringContaining(`[row ${gone.id} · redact]`)]);
  });

  it("over twins, the other one's rows are not undone, and a revert of one says where to go", () => {
    const { after, rows } = redacted();
    const other = [{ ...rows[0], sequence: ["b"] }];
    const twin = { ...after, scope: { sequenceRefIds: ["a"] } };
    expect(planned({ kind: "undo" }, inputs(twin, other)).did).toBe(false);
    expect(refusal({ kind: "revert", id: rows[0].id! }, inputs(twin, other)).message).toMatch(/made in the other sequence/);
    expect(refusal({ kind: "revert", id: "none" }, inputs(twin, other)).message).toMatch(/entry not found/);
  });

  it("a sweep over a composition with nothing to sweep does nothing, and says so in numbers", () => {
    expect(planned({ kind: "resolve-slivers", comp: COMP }, inputs(uiEdit()))).toMatchObject({ did: false, edits: [], stats: { slivers: { absorbed: 0, deleted: 0 } } });
  });
});

describe("rowsForWrite", () => {
  const issue = (at: number, compName: string, text: string): Issue =>
    ({ rule: "tau-filler", severity: "warning", message: text, subject: compositionSubject(compName === COMP ? comp().composition.id : compName), data: { compName, speaker: "adam", srcStart: asRef(at), srcEnd: asRef(at + 0.2), text } }) as unknown as Issue;
  const kept = () => deriveViewSegments(comp(), { threshold: 5 }).find((s) => s.type === "kept" && s.sourceEnd - s.sourceStart > 3)! as { sourceStart: number; sourceEnd: number };

  it("a write that resolved findings is a row for each, in its own composition; one still there elsewhere is another", () => {
    const at = kept().sourceStart;
    const [a, twin, b] = [issue(at + 1, COMP, "um"), issue(at + 1, "other", "um"), issue(at + 2, COMP, "uh")];
    const { plan, after } = redacted();
    const rows = rowsForWrite({ op: "redact", at: AT, comp: COMP, pre: uiEdit(), edits: plan.rowEdits, after }, { before: [a, a, twin, b], after: [twin] });
    expect(rows.map((r) => [r.op, r.comp, "s0" in r && r.s0])).toEqual([
      ["redact", COMP, at + 1],
      ["redact", COMP, at + 2],
      ["redact", COMP, false], // neither is where this fixture's redact is: what it did has a row of its own (below)
    ]);
  });

  it("one that resolved none, or was not linted, is one row with everything it changed", () => {
    const a = issue(kept().sourceStart + 1, COMP, "um");
    const { plan, after } = redacted();
    for (const findings of [undefined, { before: [a], after: [a] }, { before: [], after: [a] }]) {
      const rows = rowsForWrite({ op: "redact", at: AT, comp: COMP, pre: uiEdit(), edits: plan.rowEdits, after }, findings);
      expect(rows).toHaveLength(1);
      expect(rows[0]).not.toHaveProperty("rule");
      expect(rows[0].applied!.length).toBeGreaterThan(0);
    }
  });

  it("what it changed away from every finding it resolved has a row of its own, so that some row takes all of it back", () => {
    const { plan, after } = redacted(), write = { op: "redact" as const, at: AT, comp: COMP, pre: uiEdit(), edits: plan.rowEdits, after, maker: "editor" as const };
    const far = issue(kept().sourceStart + 1e4, COMP, "um"), [whole] = rowsForWrite(write);
    const rows = rowsForWrite(write, { before: [far], after: [] });
    expect(rows.map((r) => "rule" in r)).toEqual([true, false]);
    expect(rows[1].applied).toEqual(whole.applied);
    expect([noWayBack(rows), newestUndoable(rows)?.id]).toEqual([undefined, rows[1].id]);
    // `revert --run` undoes that one, and does not count the other as refused
    const run = rows.map((r) => ({ ...r, runStamp: { id: "0123456789" } })) as ActionEntry[];
    expect(unitsToUndo(run, new Set(run.map((r) => r.id)), { run: "01234567" })).toMatchObject({ units: [{ rows: [{ id: rows[1].id }] }] });
  });

  it("a reversal is one row whatever findings came back or went", () => {
    const one = redacted();
    const a = issue(kept().sourceStart + 1, COMP, "um");
    expect(made(one.after, { kind: "undo" }, one.log, {}, { before: [a], after: [] }).rows).toMatchObject([{ op: "revert:redact", via: "undo" }]);
  });

  it("a space or a split is one row of its own, whatever findings it cleared elsewhere", () => {
    const cleared = { before: [issue(100, COMP, "gone")], after: [] };
    const pre = uiEdit(), edits = buildFstEdits(pre, { op: "space", comp: COMP, at: { before: comp().taus.filter(isAudioTau)[1].id }, seconds: 0.5 });
    const after = applyEdits(pre, edits, { share: true });
    for (const op of ["space:0.50 s put in", "split"] as const) {
      const rows = rowsForWrite({ op, at: AT, comp: COMP, pre, edits, after }, cleared);
      expect(rows.map((r) => ({ op: r.op, finding: "message" in r }))).toEqual([{ op, finding: false }]);
    }
  });

  it("a merge that cleared findings is undone by one ⌘Z, whichever of its rows it takes", () => {
    const clip = comp().taus.find((t) => (t.audioSegment?.duration ?? 0) > 3)!;
    const { offset, duration } = clip.audioSegment!;
    const split = applyEdits(uiEdit(), [{ type: "replaceTau", tauId: clip.id, newTaus: [pieceOf(clip.audioSegment!, offset, 1), pieceOf(clip.audioSegment!, plus(offset, 1), duration - 1)] }]);
    const merge = made(split, { kind: "edit", edit: { op: "merge", comp: COMP, headTauId: clip.id } }, [], {}, { before: [issue(1, COMP, "um"), issue(2, COMP, "uh")], after: [] });
    expect(merge.rows.map((r) => "rule" in r)).toEqual([true, true]);
    const undo = made(merge.after, { kind: "undo" }, merge.log);
    expect(undo.after.doc.compositions).toEqual(split.doc.compositions);
    expect(newestUndoable(undo.log)).toBeUndefined();
  });

  it("over twins a row names the sequence it was made in", () => {
    const twin = { ...uiEdit(), scope: { sequenceRefIds: ["a"] } };
    const w = rowsForWrite({ op: "redact", at: AT, pre: twin, edits: [], after: twin });
    expect(w[0].sequence).toEqual(["a"]);
  });
});
