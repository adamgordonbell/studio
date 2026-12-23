/**
 * timing-check.test.ts — the timing invariant (lib/fst/timing-check.ts): after an edit every
 * kept track word plays the same audio at the same sequence time, plus the time a spread
 * declares on every track; the words gone are exactly the ones the rows name.
 *
 * Holds on the track silences of the fixture (word spans, as silence-fillers asks for them, and
 * spans across word edges, as redact-bleeds does) and on a real spread with its shift declared.
 * (The other ops are checked on their own fixtures, in their exactness tests: remove-continuers
 * and the batch silence in undo-continuers-exact, remove-fillers in undo-comp-cut-exact, the
 * composition silence in undo-comp-silence-exact, the track-break strip in
 * track-breaks-cases, reset-sequence-breaks in its own test.)
 *
 * Fails on edits broken on purpose: a spread that inserts more time on one track than on the
 * other, a clip whose offset into the recording moved 0.5 s with its duration and text left
 * alone (the right words over the wrong audio), a silence that shortens its track instead of
 * holding the time, rows that name other words than the edit removed. And a fix run that
 * breaks it is not kept.
 */
import { describe, it, expect } from "vitest";
import { backup } from "./exact-fixtures.js";
import { join } from "node:path";
import { specs, silence, tick } from "./fix-run-helpers.js";
import { sliceRolledUp, tierRolledUp as start } from "./ui-edit-slice.js"; // the edits that hold, on the whole episode in the exact tier; the broken ones on the slice
import { applyEdits } from "../lib/store/apply-edits.js";
import { begin } from "../lib/store/txn.js";
import { buildTrackRedactBatchEdits } from "../lib/fst/edits.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { checkTiming, declaredShifts, describeTiming, trackWordPlacements, type TimeShift } from "../lib/fst/timing-check.js";
import { runFixes } from "../lib/fst/fix-run.js";
import { computeCreateCompositionEdits } from "../lib/create-composition-edits.js";
import { computeSpreadEdits } from "../lib/spread-edits.js";
import { trackMeta } from "../lib/audio/resolve-energy.js";
import { asSeq, asRef } from "../lib/clock-types.js";
import type { Edit } from "../lib/store/types.js";
import type { ActionEntry } from "../lib/fst/resolved.js";
import type { ResolvedProject, Tau } from "../lib/types.js";
import { trackById } from "../lib/id-types.js";

type Replace = Extract<Edit, { type: "replaceTau" }>;
const replaces = (edits: Edit[]): Replace[] => edits.filter((e): e is Replace => e.type === "replaceTau");

/** A long audio clip of track `ti`, well inside the recording. */
function longClip(p: ResolvedProject, ti: number): Tau {
  const tau = p.tracks[ti].scene.timeline.superTau.taus.find((t) => t.audioSegment?.mediaRefId && t.audioSegment.duration > 20 && t.audioSegment.offset > 5);
  expect(tau).toBeDefined();
  return tau!;
}

describe("track silences keep every other word where it was", () => {
  const p0 = start();

  it("word spans (silence-fillers' shape) on both tracks", async () => {
    await tick();
    const { project, rows } = silence(p0, "silence-fillers", [...specs(p0, 0, 5, 300), ...specs(p0, 1, 9, 300)]);
    const t = checkTiming(p0, project, { rows });
    expect(t.violations, describeTiming(t)).toEqual([]);
    expect(t.checked).toBeGreaterThan(1000);
    expect(describeTiming(t)).toMatch(/^timing: ok/);
  }, 120_000);

  it("spans across word edges (redact-bleeds' shape)", async () => {
    await tick();
    const w = p0.tracks[1].formattedWords.filter((_, i) => i % 400 === 21);
    const s = w.map((x) => ({ track: trackById(p0.tracks[1].mediaRef.id), s0: x.startTime + 0.3 * (x.endTime - x.startTime), s1: x.endTime + 0.4 }));
    const { project, rows } = silence(p0, "redact-bleeds", s as Parameters<typeof silence>[2]);
    const t = checkTiming(p0, project, { rows });
    expect(t.violations, describeTiming(t)).toEqual([]);
  }, 120_000);

  it("with no rows, the same silence fails: the words it took are named by nothing", async () => {
    await tick();
    const { project } = silence(p0, "silence-fillers", specs(p0, 0, 5, 300));
    const t = checkTiming(p0, project, {});
    expect(t.ok).toBe(false);
    expect(new Set(t.violations.map((v) => v.kind))).toEqual(new Set(["removed-unnamed"]));
  }, 120_000);
});

describe("edits broken on purpose fail it", () => {
  const p0 = sliceRolledUp();

  it("a clip whose offset into the recording moved 0.5 s, duration and text unchanged: the right words over the wrong audio", async () => {
    await tick();
    const tau = longClip(p0, 0);
    const a = tau.audioSegment!;
    const edits: Edit[] = [{ type: "replaceTau", tauId: tau.id, newTaus: [{ mediaRefId: a.mediaRefId, offset: asRef(a.offset + 0.5), duration: a.duration, gain: a.gain ?? 1, speed: a.speed ?? 1, text: tau.text.string, suppressAutoMerge: true }] }];
    // the rebuild still owed: it would write the sequence and the compositions to match the move
    const p1 = begin(p0).run(edits).sketch;
    // even with the rows the edit itself would record, the words still in the clip moved
    const t = checkTiming(p0, p1, { rows: manualEntriesForEdits(p0, edits, { op: "nudge" }) });
    expect(t.ok).toBe(false);
    const moved = t.violations.filter((v) => v.kind === "moved");
    expect(moved.length).toBeGreaterThan(10);
    expect(moved.every((v) => Math.abs((v.by ?? 0) + 0.5) < 1e-6)).toBe(true);
    const name = trackMeta(p0, p0.tracks[0], 0)!.name;
    expect(describeTiming(t)).toMatch(new RegExp(`^timing: \\d+ word\\(s\\) off: ${name} ".+" at \\d+:\\d\\d\\.\\d\\d: plays 0\\.500 s earlier than it should`));
    expect(describeTiming(t, 3).match(/; /g)?.length).toBe(3); // three words, then "and N more"
  }, 120_000);

  it("a silence that shortens its track instead of holding the time", async () => {
    await tick();
    const w = p0.tracks[0].formattedWords[200];
    const { edits } = buildTrackRedactBatchEdits(p0, [{ track: trackById(p0.tracks[0].mediaRef.id), s0: w.startTime, s1: w.endTime }]);
    const short = edits.map((e) => (e.type === "replaceTau" ? { ...e, newTaus: e.newTaus.filter((n) => n.mediaRefId) } : e));
    expect(replaces(short)[0].newTaus.length).toBeLessThan(replaces(edits)[0].newTaus.length);
    const rows = manualEntriesForEdits(p0, short, { op: "silence-fillers" });
    const p1 = applyEdits(p0, short, { share: true });
    const t = checkTiming(p0, p1, { rows });
    expect(t.ok).toBe(false);
    const moved = t.violations.filter((v) => v.kind === "moved");
    expect(moved.length).toBeGreaterThan(10);
    // every later word on that track plays earlier by the time taken out; the other track is untouched
    const gone = replaces(edits)[0].newTaus.filter((n) => !n.mediaRefId).reduce((s, n) => s + (n.duration ?? 0), 0);
    expect(moved.every((v) => Math.abs((v.by ?? 0) + gone) < 1e-6)).toBe(true);
    expect(new Set(moved.map((v) => v.track)).size).toBe(1);
  }, 120_000);

  it("rows that name other words than the edit removed", async () => {
    await tick();
    const did = silence(p0, "silence-fillers", specs(p0, 0, 5, 300));
    const said = silence(p0, "silence-fillers", specs(p0, 0, 6, 300));
    const t = checkTiming(p0, did.project, { rows: said.rows });
    const kinds = new Set(t.violations.map((v) => v.kind));
    expect(kinds.has("removed-unnamed")).toBe(true);
    expect(kinds.has("named-still-plays")).toBe(true);
  }, 120_000);
});

const NO_LABELS = join(__dirname, "fixtures/120/no-labels");
async function spread() {
  const base = await backup("120/120-sequence-small.debackup");
  const p0 = applyEdits(base, computeCreateCompositionEdits(base, { compositionName: "timing" }).edits);
  const meta = p0.tracks.map((t, i) => trackMeta(p0, t, i)!);
  // the first overlap of the two tracks' words, over 0.2 s
  let span: { s0: number; s1: number } | null = null;
  for (const a of meta[0].words) {
    const b = meta[1].words.find((x) => Math.min(a.e, x.e) - Math.max(a.t, x.t) > 0.2);
    if (b) {
      span = { s0: Math.max(a.t, b.t), s1: Math.min(a.e, b.e) };
      break;
    }
  }
  expect(span).not.toBeNull();
  const [first, second] = [meta[0].name, meta[1].name];
  const { edits, stats } = computeSpreadEdits(p0, { first, second, s0: asSeq(span!.s0), s1: asSeq(span!.s1), labelsDir: NO_LABELS });
  const row = { id: "r1", op: `spread:${first}→${second}`, at: "", manual: true, spread: { first, second, pFirst: stats.plan.pFirst, pSecond: stats.plan.pSecond, d: stats.plan.d } } as ActionEntry;
  return { p0, edits, row, d: stats.plan.d, refs: p0.tracks.map((t) => t.mediaRef.id) };
}

describe("a spread: time declared on every track", () => {
  it("declared, it holds; undeclared, every word after the inserts has moved", async () => {
    const { p0, edits, row, d, refs } = await spread();
    expect(d).toBeGreaterThan(0);
    const p1 = applyEdits(p0, edits);
    const shifts = declaredShifts(p0, [row]);
    expect(shifts).toEqual([{ by: d, at: { [refs[0]]: row.spread!.pFirst, [refs[1]]: row.spread!.pSecond }, label: row.op }]);
    const t = checkTiming(p0, p1, { rows: [row], shifts });
    expect(t.violations, describeTiming(t)).toEqual([]);
    const bare = checkTiming(p0, p1, { rows: [row] });
    expect(bare.ok).toBe(false);
    expect(bare.violations.every((v) => v.kind === "moved" && Math.abs((v.by ?? 0) - d) < 1e-6)).toBe(true);
    expect(new Set(bare.violations.map((v) => v.track)).size).toBe(2);
  }, 120_000);

  it("a spread that inserts more time on one track than on the other fails", async () => {
    const { p0, edits, row, d, refs } = await spread();
    const ids = new Set(p0.tracks[1].scene.timeline.superTau.taus.map((x) => x.id));
    let bumped = 0;
    const unequal = edits.map((e) => {
      if (e.type !== "replaceTau" || !ids.has(e.tauId)) return e;
      return { ...e, newTaus: e.newTaus.map((n) => (!n.mediaRefId && Math.abs((n.duration ?? 0) - d) < 1e-9 ? (bumped++, { ...n, duration: d + 0.1 }) : n)) };
    });
    expect(bumped).toBe(1);
    const p1 = applyEdits(p0, unequal);
    const t = checkTiming(p0, p1, { rows: [row], shifts: declaredShifts(p0, [row]) });
    expect(t.ok).toBe(false);
    expect(t.violations.every((v) => v.kind === "moved" && Math.abs((v.by ?? 0) - 0.1) < 1e-6)).toBe(true);
    const name = trackMeta(p0, p0.tracks[1], 1)!.name;
    expect(t.violations.every((v) => v.track === name)).toBe(true);
    expect(describeTiming(t)).toContain("plays 0.100 s later than it should");
    // and a shift declared on one track only: the other would fall out of step
    const one: TimeShift = { by: d, at: { [refs[0]]: row.spread!.pFirst } };
    const v = checkTiming(p0, applyEdits(p0, edits), { rows: [row], shifts: [one] }).violations;
    expect(v.some((x) => x.kind === "shift-missing")).toBe(true);
  }, 120_000);
});

describe("placements", () => {
  it("each word a track plays is placed once per time it plays", () => {
    const p0 = start();
    const placed = trackWordPlacements(p0);
    for (const [, t] of placed) expect(new Set(t.words.map((w) => w.key)).size).toBe(t.words.length);
  });
});

describe("a fix run that breaks it is not kept", () => {
  it("the shortening silence is taken back, and the step names the words off", async () => {
    const p0 = start();
    const w = p0.tracks[0].formattedWords[200];
    const res = await runFixes(p0, {
      ops: ["silence-fillers"],
      allowUnproven: ["silence-fillers"],
      checker: { evaluate: () => ({ links: [], lint: { total: 0, errors: 0 } }), accept: () => {} },
      apply: async (_op, p) => {
        await tick();
        const { edits } = buildTrackRedactBatchEdits(p, [{ track: trackById(p.tracks[0].mediaRef.id), s0: w.startTime, s1: w.endTime }]);
        const short = edits.map((e) => (e.type === "replaceTau" ? { ...e, newTaus: e.newTaus.filter((n) => n.mediaRefId) } : e));
        return { project: applyEdits(p, short, { share: true }), rows: manualEntriesForEdits(p, short, { op: "silence-fillers" }), edits: short };
      },
    });
    const [step] = res.steps;
    // not kept: taken back, or, where the revert engine cannot take this broken shape back (a
    // track cut), the run stops there; either way nothing after it leans on it
    expect(["undone", "failed"]).toContain(step.verdict);
    expect(step.timing?.ok).toBe(false);
    expect(step.why).toMatch(/timing: \d+ word\(s\) off: .+ plays \d\.\d{3} s earlier than it should/);
    expect(res.project).toBe(p0);
  }, 180_000);
});

describe("a fix run whose op inserts time it does not declare", () => {
  it("is not kept, and the step names the words that moved", async () => {
    const { p0, edits, row } = await spread();
    const res = await runFixes(p0, {
      // an op whose row says it shifts no time, handed a spread
      ops: ["remove-continuers"],
      allowUnproven: ["remove-continuers"],
      checker: { evaluate: () => ({ links: [], lint: { total: 0, errors: 0 } }), accept: () => {} },
      apply: async (_op, p) => ({ project: applyEdits(p, edits), rows: [{ ...row, id: "r-spread" }], edits }),
    });
    const [step] = res.steps;
    // not kept. (Its undo is the spread's own, which leaves the split clips split: the
    // self-check then says so and the run stops, as for any op whose undo is not exact.)
    expect(["undone", "failed"]).toContain(step.verdict);
    expect(step.timing?.violations.every((v) => v.kind === "moved")).toBe(true);
    expect(step.why).toMatch(/^timing: \d+ word\(s\) off: .+ plays \d\.\d{3} s later than it should/);
    expect(res.project).toBe(p0);
  }, 180_000);
});
