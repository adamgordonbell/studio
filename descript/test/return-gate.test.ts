/**
 * The return gate (lib/episode/return-gate.ts): its decision table row by row, then on a real
 * fixture whose stored text the app re-rolled (simulated with the app's own truncating energy
 * layout over a text we had just written), against fabricated commit logs.
 */
import { describe, it, expect } from "vitest";
import { backup, sharedAsync } from "./exact-fixtures.js";
import { sliceEdit, WHOLE } from "./ui-edit-slice.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { sequenceRollup, rollupTracksOf, ROLLUP_VERSION } from "../lib/resolve-formatted-words.js";
import { writeSequenceAlignment } from "../lib/store/sequence-alignment.js";
import { renderFormattedWords } from "../lib/text/formatted-word.js";
import { formatCommitNote } from "../lib/commit-note.js";
import { returnLogState, rollupNoteOp, RETURN_GATE_OP, type ReturnLogState } from "../lib/episode/rollup-version.js";
import { compareWithRollup, decideReturnGate, needsComparison, returnGateOn, type RollupComparison } from "../lib/episode/return-gate.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { undoRows } from "../lib/fst/undo-rows.js";
import { computeEditorRevert } from "../lib/fst/editor-revert.js";
import type { LogCommit } from "../lib/transport/history.js";
import { foreignChange } from "../lib/fst/head-poll.js";
import { compositionStage } from "../lib/episode/stage.js";
import type { DescriptDocument, ResolvedProject } from "../lib/types.js";

// ─── the table ───────────────────────────────────────────────────────────────

const equal: RollupComparison = { sequence: "s", equal: true, stretches: 0, separators: 0, places: [] };
const differs: RollupComparison = { sequence: "s", equal: false, stretches: 2, separators: 3, places: [{ at: 75.2, stored: "um", ours: "no" }] };
const broken: RollupComparison = { ...differs, error: "the stored sequence text is not its words rendered" };
const st = (o: Partial<ReturnLogState>): ReturnLogState => ({ rollupVersion: ROLLUP_VERSION, appTouchedTracksOrSequenceSince: "no", appTouchedSinceOurLast: "no", ...o });

describe("decideReturnGate", () => {
  it("equal: proceed silently, whatever the log says", () => {
    for (const log of [st({}), st({ appTouchedSinceOurLast: "yes" }), st({ appTouchedSinceOurLast: "unknown" }), "unreadable" as const]) {
      expect(decideReturnGate([equal], log)).toEqual({ action: "proceed", proceed: true, message: "" });
    }
    expect(decideReturnGate("skipped", st({}))).toMatchObject({ action: "proceed", proceed: true });
  });

  it("differs, an app or server commit since our last: reset automatically, one line", () => {
    const v = decideReturnGate([differs], st({ appTouchedSinceOurLast: "yes", appTouchedTracksOrSequenceSince: "yes" }));
    expect(v).toMatchObject({ action: "reset", proceed: true });
    expect(v.message.split("\n")).toHaveLength(1);
    expect(v.message).toMatch(/2 word stretches, 3 separators\); reset to ours, words then breaks/);
  });

  it("differs, nothing but our own commits since the text was ours: ALARM, with the places", () => {
    const v = decideReturnGate([differs], st({}));
    expect(v).toMatchObject({ action: "alarm", proceed: false });
    expect(v.message).toMatch(/regression or bug in our tools/);
    expect(v.message).toContain("1:15  stored: um  |  ours: no");
  });

  it("differs, log unreadable or unknown: stop, do not guess", () => {
    expect(decideReturnGate([differs], "unreadable")).toMatchObject({ action: "stop", proceed: false });
    expect(decideReturnGate([differs], st({ appTouchedSinceOurLast: "unknown" }))).toMatchObject({ action: "stop", proceed: false });
    expect(decideReturnGate([differs], st({ appTouchedSinceOurLast: "unknown" })).message).toMatch(/Not guessing/);
  });

  it("differs only under an older roll-up rule: a notice naming adopt-rollup, not an alarm, no reset", () => {
    const v = decideReturnGate([differs], st({ rollupVersion: 1, appTouchedTracksOrSequenceSince: "yes" }));
    expect(v).toMatchObject({ action: "notice", proceed: true });
    expect(v.message).toMatch(/descript edit adopt-rollup \S+ --apply/);
    expect(v.message).toMatch(/not done automatically/);
  });

  it("differs, an app commit only before our last commit: stop (cannot tell the app's text carried along from a bug)", () => {
    for (const before of ["yes", "unknown"] as const) {
      const v = decideReturnGate([differs], st({ appTouchedTracksOrSequenceSince: before }));
      expect(v).toMatchObject({ action: "stop", proceed: false });
      expect(v.message).toMatch(/reset-sequence-words,reset-sequence-breaks/);
    }
  });

  it("a comparison that could not be made: stop", () => {
    expect(decideReturnGate([broken], st({ appTouchedSinceOurLast: "yes" }))).toMatchObject({ action: "stop", proceed: false });
  });

  it("cheap path: no app commit since ours and the current rule skip the comparison, unless --full", () => {
    expect(needsComparison(st({}))).toBe(false);
    expect(needsComparison(st({}), { full: true })).toBe(true);
    expect(needsComparison(st({ appTouchedSinceOurLast: "yes" }))).toBe(true);
    expect(needsComparison(st({ appTouchedSinceOurLast: "unknown" }))).toBe(true);
    expect(needsComparison(st({ rollupVersion: 1 }))).toBe(true);
    expect(needsComparison("unreadable")).toBe(true);
  });
});

// ─── the reader's half ───────────────────────────────────────────────────────

const touched = (sections: string[]) => ({ comps: [], whole: [], sections });
const ours = (ops: string[], sections = ["sequenceScenes"]): LogCommit => ({ edit: { message: formatCommitNote({ ops }) }, server: { main: true }, touched: touched(sections) });
const app = (sections: string[]): LogCommit => ({ edit: { actionType: "EDITOR/UPDATE_SCENE" }, server: { main: true }, touched: touched(sections) });
const log = (...cs: LogCommit[]) => ({ commits: cs.map((c, i) => ({ ...c, server: { ...c.server, index: i } })), partial: false });
const adopt = () => ours([rollupNoteOp(ROLLUP_VERSION)], ["sequenceScenes", "mediaLibrary", "compositions"]);

describe("returnLogState", () => {
  it("since our last commit: an app track edit after it is yes; a composition-only app edit is no", () => {
    expect(returnLogState(log(adopt(), ours(["build"]), app(["sequenceScenes"]))).appTouchedSinceOurLast).toBe("yes");
    expect(returnLogState(log(adopt(), ours(["build"]), app(["compositions"]))).appTouchedSinceOurLast).toBe("no");
    // before our last commit: not since it, but still since the text was last made ours
    const s = returnLogState(log(adopt(), app(["sequenceScenes"]), ours(["build"])));
    expect(s).toMatchObject({ appTouchedSinceOurLast: "no", appTouchedTracksOrSequenceSince: "yes" });
  });

  it("the gate's own reset makes the text ours again: the window restarts after it", () => {
    const s = returnLogState(log(adopt(), app(["sequenceScenes"]), ours(["reset-sequence-words", "reset-sequence-breaks", RETURN_GATE_OP])));
    expect(s).toMatchObject({ appTouchedSinceOurLast: "no", appTouchedTracksOrSequenceSince: "no" });
  });

  it("the editor's reset (note fst:return-gate) restarts the window too", () => {
    expect(returnLogState(log(adopt(), app(["sequenceScenes"]), ours([`fst:${RETURN_GATE_OP}`]))).appTouchedTracksOrSequenceSince).toBe("no");
  });

  it("without a replay, a commit's sections come from its own delta; an unreadable one is unknown", () => {
    const raw = (delta: string): LogCommit => ({ edit: { actionType: "EDITOR/UPDATE_SCENE" }, server: { main: true }, delta });
    expect(returnLogState(log(adopt(), raw(`jdp1:${JSON.stringify({ compositions: { 0: {} } })}`))).appTouchedSinceOurLast).toBe("no");
    expect(returnLogState(log(adopt(), raw(`jdp1:${JSON.stringify({ sequenceScenes: { 0: {} } })}`))).appTouchedSinceOurLast).toBe("yes");
    expect(returnLogState(log(adopt(), { edit: { actionType: "EDITOR/X" }, server: { main: true } })).appTouchedSinceOurLast).toBe("unknown");
    expect(returnLogState({ ...log(adopt()), partial: true }).appTouchedSinceOurLast).toBe("unknown");
  });
});

describe("the gate's reset and a composition's stage", () => {
  it("leaves a built composition rebuildable: the reset only re-cites its text", () => {
    for (const ops of [["reset-sequence-words", "reset-sequence-breaks", RETURN_GATE_OP], [`fst:${RETURN_GATE_OP}`]]) {
      const build: LogCommit = { ...ours(["build"], ["compositions"]), touched: { comps: ["draft"], whole: ["draft"], sections: ["compositions"] } };
      const reset: LogCommit = { ...ours(ops), touched: { comps: ["draft"], whole: [], sections: ["sequenceScenes", "compositions"] } };
      expect(compositionStage(log(build, reset), "draft")).toMatchObject({ state: "rebuildable" });
    }
  });
});

describe("foreignChange (the editor's \"changed in Descript\" notice)", () => {
  it("says tracks or sequence, compositions only, or unknown, from the commits after ours", () => {
    const l = log(ours(["build"]), app(["compositions"]), app(["sequenceScenes"]));
    expect(foreignChange(l, 0)).toBe("tracks-or-sequence");
    const compsOnly = { ...l, commits: l.commits.slice(0, 2) };
    expect(foreignChange(compsOnly, 0)).toBe("compositions-only");
    expect(foreignChange({ ...compsOnly, partial: true }, 0)).toBe("unknown"); // what is missing may be on the tracks
    expect(foreignChange(l, 2)).toBe("unknown"); // nothing after ours in the log yet
    expect(foreignChange(log(ours(["build"]), { edit: { actionType: "EDITOR/X" }, server: { main: true } }), 0)).toBe("unknown");
  });
});

// ─── on a fixture ────────────────────────────────────────────────────────────

const docJson = (d: DescriptDocument) => JSON.stringify({ ...d, validity: undefined });
const seqOf = (p: ResolvedProject) => p.sequences.find((s) => s.tracks.length > 0)!;
const storedText = (p: ResolvedProject) => { const s = seqOf(p); return s.transcript.timeline!.superTau!.taus!.find((t) => t.audioSegment?.mediaRefId === s.mediaRef.id)!.text.string; };
const oursText = (p: ResolvedProject) => renderFormattedWords(sequenceRollup(rollupTracksOf(seqOf(p))));

/** The project with our text (a full rebuild), then the app's re-roll of the same tracks: its
 *  own merge with the truncating energy layout, written as the stored text. */
async function appReRolled(raw: ResolvedProject): Promise<{ ours: ResolvedProject; app: ResolvedProject }> {
  const oursP = applyEdits(raw, raw.sequences.filter((s) => s.tracks.length > 0).map((s) => ({ type: "rebuildSequenceAlignment" as const, sequenceMediaRefId: s.mediaRef.id, full: true })));
  const p = resolveProject(structuredClone(oursP.doc));
  const seq = seqOf(p);
  const appWords = sequenceRollup(rollupTracksOf(seq), undefined, "app-truncating");
  writeSequenceAlignment(p, seq, appWords); // the app re-renders the composition text too
  return { ours: oursP, app: applyEdits(resolveProject(p.doc), []) };
}

// whole-document work on the larger fixtures: 10-25 s alone, past 30 s under full-suite load
describe("on a fixture the app re-rolled", { timeout: 90_000 }, () => {
  /** The ui-edit slice; what the reset does, in the exact tier, on episode 116 too. */
  const get = (name = "slice") => sharedAsync(`re-rolled:${name}`, async () => appReRolled(name === "slice" ? sliceEdit() : await backup(name)), (x) => [x.ours.doc, x.app.doc]);
  // Not run on 116: the next case, which is, resets only a text that differs and compares it again after.
  it("the simulated re-roll differs from ours, and ours after a full rebuild does not (slice)", async () => {
    const { ours: o, app: a } = await get();
    expect(compareWithRollup(o).every((c) => c.equal)).toBe(true);
    const c = compareWithRollup(a);
    expect(c.some((x) => !x.equal && !x.error)).toBe(true);
  });

  it.each(["slice", ...(WHOLE ? ["116/116.debackup"] : [])])("an app commit since ours: reset automatically; the text is ours after; both undo paths give the re-rolled document back (%s)", async (name) => {
    const { app: a } = await get(name);
    const before = docJson(a.doc);
    const r = returnGateOn(a, returnLogState(log(adopt(), app(["sequenceScenes"]))));
    expect(r.verdict.action).toBe("reset");
    const after = r.reset!.project;
    expect(compareWithRollup(after).every((c) => c.equal)).toBe(true);
    expect(storedText(after)).toBe(oursText(after));
    expect(docJson(a.doc)).toBe(before); // the input is not touched
    const rows = r.reset!.steps.flatMap((s) => manualEntriesForEdits(s.pre, s.edits, { op: s.op }));
    expect(rows.map((x) => x.op)).toEqual(r.reset!.steps.map((s) => s.op));
    const cli = undoRows(after, rows, { live: new Set(rows.map((x) => x.id)), log: rows });
    expect(cli.refused.map((x) => x.why)).toEqual([]);
    expect(docJson(cli.project.doc) === before, "command-line undo").toBe(true);
    let q = after;
    for (const row of [...rows].reverse()) {
      const plan = computeEditorRevert(q, row, rows);
      if (!plan.ok) throw new Error(plan.reason);
      q = applyEdits(q, plan.edits, { share: true });
    }
    expect(docJson(q.doc) === before, "editor undo").toBe(true);
  });

  it("no app commit since the text was ours: ALARM, nothing written", async () => {
    const { app: a } = await get();
    const before = docJson(a.doc);
    const r = returnGateOn(a, returnLogState(log(adopt(), ours(["remove-fillers"], ["compositions"]))), { full: true });
    expect(r.verdict).toMatchObject({ action: "alarm", proceed: false });
    expect(r.reset).toBeUndefined();
    expect(r.verdict.message).toMatch(/\d+:\d\d {2}stored: .+ {2}\| {2}ours: /);
    expect(docJson(a.doc)).toBe(before);
  });

  it("the cheap path does not look: without --full, the same log proceeds", async () => {
    const { app: a } = await get();
    const r = returnGateOn(a, returnLogState(log(adopt(), ours(["remove-fillers"], ["compositions"]))));
    expect(r.comparison).toBe("skipped");
    expect(r.verdict.action).toBe("proceed");
  });

  it("a log that cannot be read: stop, nothing written", async () => {
    const { app: a } = await get();
    for (const l of ["unreadable" as const, returnLogState({ ...log(adopt(), app(["sequenceScenes"])), partial: true })]) {
      const r = returnGateOn(a, l);
      expect(r.verdict).toMatchObject({ action: "stop", proceed: false });
      expect(r.reset).toBeUndefined();
    }
  });

  it("text under the old rule and no app commit: a notice, nothing written", async () => {
    const { app: a } = await get();
    const r = returnGateOn(a, returnLogState(log(ours(["build"], ["compositions"]))));
    expect(r.verdict).toMatchObject({ action: "notice", proceed: true });
    expect(r.reset).toBeUndefined();
  });
});
