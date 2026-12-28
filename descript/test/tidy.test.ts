/** tidy.test.ts — the plans of `descript tidy` (lib/tidy.ts): which mutes go, which pauses are shortened and which are the talk's
 *  own, the page to judge from; and that what they do is undone whole. */
import { describe, expect, it } from "vitest";
import { notWhollyUndone } from "../cli/live-edit.js";
import type { EnergyMap } from "../lib/audio/audio-energy.js";
import { asTrack } from "../lib/clock-types.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { stampRun } from "../lib/fst/run-check.js";
import { planWrite } from "../lib/fst/write-plan.js";
import { rowsForWrite } from "../lib/fst/write-record.js";
import type { OpLabel } from "../lib/fst/write-request.js";
import type { ToMute } from "../lib/filler-mutes.js";
import type { IdRow } from "../lib/problem-loop.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { Edit } from "../lib/store/types.js";
import { beforeTrims, judgePage, madeOrWorse, planMutes, planTrims, rateLines, TOO_LONG } from "../lib/tidy.js";
import type { ResolvedProject } from "../lib/types.js";
import { compOf, FIXTURES, LENGTH, SAID } from "./edit-table-fixtures.js";

const start = applyEdits(resolveProject(FIXTURES.plain()), [], { share: true }), COMP = compOf(start.doc).name ?? "";
const words = SAID.map((w) => ({ formatted: w.text, startTime: asTrack(w.start), endTime: asTrack(w.end) }));
const row = (id: string, text: string, s0: number, s1: number): IdRow => ({ id, rule: "tau-filler", message: "", text, speaker: "host", spanClock: "track", srcStart: s0, srcEnd: s1, compTime: s0, compTimeEnd: s1 }) as unknown as IdRow;
/** the level of everything the composition can play: loud in each word but these */
const mixWithout = (...gone: string[]): EnergyMap => {
  const rms = new Float64Array(LENGTH * 100).fill(0.0001);
  for (const w of SAID) if (!gone.includes(w.bare)) rms.fill(0.3, Math.round(w.start * 100), Math.round(w.end * 100));
  return new Map(start.doc.mediaLibrary.mediaRefs.map((m) => [m.id, { rms, hz: 100 }]));
};
/** `edits` made, and what History keeps of them */
const made = (pre: ResolvedProject, op: OpLabel, edits: Edit[]) => {
  const after = applyEdits(pre, edits, { share: true });
  return { after, rows: stampRun(rowsForWrite({ op, at: "2026-01-01T00:00:00.000Z", comp: COMP, pre, edits, after }), pre) };
};

describe("the mutes", () => {
  it("run by the quiet where the row has it, and leave out one that takes another word", () => {
    const wide = { ...row("a", "bravo", 1.2, 1.8), quiet: { t0: asTrack(1.1), t1: asTrack(1.9) } }, takes = row("b", "delta", 3.1, 4.7);
    const { go, not } = planMutes([wide, takes], () => words);
    expect(go.map((g) => [g.row.id, g.span.s0, g.span.s1])).toEqual([["a", 1.1, 1.9]]);
    expect(not.map((n) => [n.row.id, n.why])).toEqual([["b", expect.stringMatching(/also take “echo/)]]);
  });
});

describe("a mute beside one made before", () => {
  it("whose quiet runs on into the silence is kept to its own clip, not left out", () => {
    const run = (p: ResolvedProject, s0: number, s1: number) => planWrite({ kind: "silence-fillers", spans: [{ track: planMutes([row("a", "bravo", 1.1, 1.9)], () => words).go[0].span.track, s0: asTrack(s0), s1: asTrack(s1) }] }, { projectId: "p", project: p, comp: COMP, log: () => [], ignores: () => [], labelsFor: () => null });
    const one = run(start, 2.1, 2.9), first = applyEdits(start, "snapshot" in one ? [] : one.edits, { share: true }), two = run(first, 1.1, 2.12);
    expect("snapshot" in two ? undefined : two.stats.fillers).toEqual([{}]);
    const { rows } = made(first, "silence-fillers", "snapshot" in two ? [] : two.edits);
    expect(rows).not.toHaveLength(0);
    expect(rows[0].applied?.flatMap((l) => l.bands ?? []).every(([, to]) => to <= 2.1 + 1e-6)).toBe(true);
  });
});

describe("the pauses they leave", () => {
  const { go } = planMutes([row("a", "bravo", 1.1, 1.9), row("b", "charlie", 2.1, 2.9)], () => words);
  const plan = planWrite({ kind: "silence-fillers", spans: go.map((g) => g.span) }, { projectId: "p", project: start, comp: COMP, log: () => [], ignores: () => [], labelsFor: () => null });
  const muted = made(start, "silence-fillers", "snapshot" in plan ? [] : plan.edits);
  // golf and hotel are as quiet, and nobody muted them
  const mix = mixWithout("bravo", "charlie", "golf", "hotel"), at = [{ from: 1.1, to: 2.9 }];
  it("one over the limit is a second long after; one that was there before stays", () => {
    const { items, saved } = planTrims(muted.after, COMP, mix, at);
    expect(items.map((i) => i.region.duration > TOO_LONG)).toEqual([true]);
    expect(items[0].region.start).toBeLessThan(1.1);
    expect(items[0].keep).toBeCloseTo(1, 1);
    expect(beforeTrims(4, items)).toBeCloseTo(4 + saved, 5);
    expect(beforeTrims(0.5, items)).toBe(0.5);
    expect(planTrims(muted.after, COMP, mix, at, () => true)).toEqual({ items: [], edits: [], saved: 0 });
  });
  it("each step is undone whole", () => {
    expect(muted.rows).not.toHaveLength(0);
    expect(notWhollyUndone(muted.after, muted.rows)).toBeUndefined();
    const trimmed = made(muted.after, "trim-silence", planTrims(muted.after, COMP, mix, at).edits);
    expect(trimmed.rows).not.toHaveLength(0);
    expect(notWhollyUndone(trimmed.after, trimmed.rows)).toBeUndefined();
  });
});

describe("the rows it answers for", () => {
  const talk = (id: string, at: number, more: Partial<IdRow> = {}): IdRow => ({ ...row(id, "", at, at + 0.3), rule: "tau-crosstalk", tier: "check", ...more }) as IdRow;
  const ids = (before: IdRow[], after: IdRow[]) => madeOrWorse(before, after).map((r) => r.id);
  it("one that was not there, and one that has come up to the fix tier; not one that is as it was, or answered", () => {
    const was = [talk("a", 1), talk("b", 3)];
    expect(ids(was, [talk("a", 1), talk("b", 3, { tier: "fix" }), talk("c", 6)])).toEqual(["c", "b"]);
    expect(ids(was, [talk("a", 1), talk("b", 3, { tier: "fix", ignored: true })])).toEqual([]);
    expect(ids([talk("b", 3, { tier: "fix" })], [talk("b", 3, { tier: "fix" })])).toEqual([]);
  });
});

describe("what is said", () => {
  it("a speaker's rate stands beside their usual one", () => {
    const rate = { words: 1000, minutes: 5, fillers: 60, windows: [] }, usual = { episodes: 3, words: 9000, per100: 4 };
    expect(rateLines(new Map([["ann", rate], ["bob", rate], ["narrator", { ...rate, fillers: 0 }]]), (s) => (s === "ann" ? usual : undefined))).toEqual([
      "ann: 60 fillers, 6.0 per 100 words (usual 4.0, from 3 episode(s): 20 fewer would be usual)", "bob: 60 fillers, 6.0 per 100 words",
    ]);
  });
  it("the page has the rubric, then each candidate with its id, its words and what is known of it", () => {
    const m: ToMute = { id: "1a2b3", at: 61, time: "1:01.0", speaker: "ann", text: "like", sentence: "", context: "ann: so [like] we", under: false, joined: true, keep: "may be quoting" };
    expect(judgePage({ title: "T", rubric: "RUBRIC\n", rates: ["ann: 6"], judge: [m], back: "BACK" })).toBe("# T\n\n- ann: 6\n\nRUBRIC\n\n## The 1 to judge\n\nBACK\n\n- `1a2b3` 1:01.0 ann: so [like] we — *joined to the word before; keep? may be quoting*\n");
  });
});
