/**
 * fix-run-report.test.ts — what `descript fix-run` and `descript revert` say, and what they
 * count as worse, from the first live trial: refused ops shown as refused with the reason, the
 * lint-fix refusal true to the table row, regression rules that must not rise, a sync or pull
 * that would refuse counted as worse, the exit code, one run numbering everywhere.
 */
import { describe, it, expect } from "vitest";
import { checkWorse, fixRunExitCode, fixRunTable, planFixRun, runFixes, FIX_RUN_EXIT, type CheckState, type FixRunStep } from "../lib/fst/fix-run.js";
import { REGRESSION_RULES } from "../lib/fst/fix-ops.js";
import { followFilesChecked, chainLinks, type ChainFiles } from "../lib/episode/chain-check.js";
import { sequenceMarkdown } from "../lib/episode/sequence-markdown.js";
import { pullComposition } from "../lib/episode/comp-plays.js";
import { runNumber, runsOf, runsToUndo } from "../cli/revert.js";
import { silence, tick, type Spec } from "./fix-run-helpers.js";
import { sliceRolledUp as start } from "./ui-edit-slice.js";
import type { ActionEntry } from "../lib/fst/resolved.js";
import { trackById } from "../lib/id-types.js";

const state = (o: Partial<CheckState["lint"]> = {}, follow?: string[]): CheckState => ({
  links: [{ link: "sequence = transcript", verdict: "ok", failing: 0, detail: "" }],
  lint: { total: 10, errors: 0, watch: { "seq-solo-word-dropped": 3 }, ...o },
  ...(follow ? { follow } : {}),
});

describe("worse", () => {
  it("a regression rule's count rising is worse, whatever its severity", () => {
    expect(REGRESSION_RULES).toContain("seq-solo-word-dropped");
    expect(checkWorse(state(), state({ watch: { "seq-solo-word-dropped": 59 } }))).toEqual(["seq-solo-word-dropped: 3 → 59"]);
    expect(checkWorse(state(), state({ total: 80, watch: { "seq-solo-word-dropped": 3 } }))).toEqual([]);
    expect(checkWorse(state(), state({ watch: { "seq-solo-word-dropped": 1 } }))).toEqual([]);
  });

  it("a sync or pull that would refuse is worse: the link cannot be brought back in step", () => {
    const why = checkWorse(state(), state({}, ['sync: the draft of "main" would not be a clean cut after the patch (1 piece(s) out of place)']));
    expect(why).toEqual(['a link could not be brought back in step: sync: the draft of "main" would not be a clean cut after the patch (1 piece(s) out of place)']);
  });
});

describe("refusals", () => {
  it("a lint fix's refusal says what its table row says about undoing it", () => {
    const { refused } = planFixRun(["lint:track-speaker-change-break", "lint:tau-contiguous-split", "lint:comp-shorten-gaps-flag"]);
    expect(refused[0].why).toContain("descript lint --fix --rule track-speaker-change-break");
    expect(refused[0].why).toContain("descript revert --op lint:track-speaker-change-break");
    expect(refused[1].why).toContain("its rows are recorded under lint-fix");
    expect(refused[2].why).toContain("records no History row, so it cannot be undone at all");
  });

  it("in a mixed list a refused op is shown as refused, with the reason; the exit code says not all was kept", async () => {
    const res = await runFixes(start(), {
      ops: ["remove-fillers", "spread-crosstalk"],
      checker: { evaluate: () => state(), accept: () => {} },
      apply: async (_op, p) => ({ project: p, rows: [] }),
    });
    expect(res.steps.map((s) => [s.op, s.verdict])).toEqual([["spread-crosstalk", "refused"], ["remove-fillers", "nothing"]]);
    const table = fixRunTable(res.steps).join("\n");
    expect(table).toMatch(/spread-crosstalk +refused/);
    expect(table).toContain("refused: not automatic");
    expect(table).not.toContain("skipped");
    expect(fixRunExitCode(res)).toBe(FIX_RUN_EXIT.notAllKept);
  });
});

describe("the exit code and the table", () => {
  const step = (verdict: FixRunStep["verdict"], extra: Partial<FixRunStep> = {}): FixRunStep => ({ op: "remove-fillers", verdict, rows: 3, before: state(), after: state(), ...extra });
  it("0 when every op was kept or had nothing to do; 3 when one was undone or refused; 1 when the run stopped", () => {
    expect(FIX_RUN_EXIT).toEqual({ kept: 0, stopped: 1, usage: 2, notAllKept: 3 });
    expect(fixRunExitCode({ steps: [step("applied"), step("nothing")] })).toBe(0);
    expect(fixRunExitCode({ steps: [step("applied"), step("undone")] })).toBe(3);
    expect(fixRunExitCode({ steps: [step("refused")] })).toBe(3);
    expect(fixRunExitCode({ steps: [step("failed")], stopped: "x" })).toBe(1);
  });

  it("shows the regression rules' counts and whether following into the files would go through", () => {
    const t = fixRunTable([
      step("applied"),
      step("undone", { after: state({ watch: { "seq-solo-word-dropped": 59 } }, ["sync: x"]), why: "seq-solo-word-dropped: 3 → 59" }),
    ]);
    expect(t[0]).toContain("seq-solo-word-dropped");
    expect(t[0]).toContain("follow");
    expect(t[1]).toMatch(/applied .* ok .* 3\s*$/);
    expect(t[2]).toMatch(/undone .* REFUSED .* 3 → 59/);
    expect(t.join("\n")).toContain("made it worse: seq-solo-word-dropped: 3 → 59");
  });
});

describe("the simulated follow refuses where the real sync would", () => {
  it("a draft that would not be a clean cut after the patch: the files stay as they were, and the refusal is said", async () => {
    const p0 = start();
    const transcript = sequenceMarkdown(structuredClone(p0.doc), undefined, {});
    const name = p0.compositions[0].composition.name!;
    const draft = pullComposition(structuredClone(p0.doc), undefined, name, transcript, transcript).draft;
    const files: ChainFiles = { transcript, comps: [{ name, draft }] };
    const cw = p0.compositions[0].formattedWords[40];
    const t = p0.tracks.find((tr) => tr.formattedWords.some((w) => w.bare === cw.bare && Math.abs(w.startTime - cw.startTime) < 0.05)) ?? p0.tracks[0];
    const w = t.formattedWords.find((x) => x.bare === cw.bare && Math.abs(x.startTime - cw.startTime) < 0.05) ?? t.formattedWords[40];
    const p1 = silence(p0, "redact-bleeds", [{ track: trackById(t.mediaRef.id), s0: w.startTime, s1: w.endTime } as Spec]).project;
    await tick();
    // the episode-format check stood in for: clean before, out of place after the patch
    const legal = (d: string) => (d === draft ? { ok: true, line: "legal" } : { ok: false, line: "1 piece(s) out of place" });
    const f = followFilesChecked(files, p0.doc, p1.doc, legal);
    expect(f.refused).toEqual([`sync: the draft of "${name}" would not be a clean cut after the patch (1 piece(s) out of place)`]);
    expect(f.files).toBe(files);
    expect(chainLinks(p1.doc, f.files)[0].verdict).toBe("fail");
    // with the check passing, it follows and refuses nothing
    const ok = followFilesChecked(files, p0.doc, p1.doc, () => ({ ok: true, line: "legal" }));
    expect(ok.refused).toEqual([]);
    expect(chainLinks(p1.doc, ok.files).map((l) => l.verdict)).toEqual(["ok", "ok"]);
  }, 180_000);
});

describe("run numbering", () => {
  it("--op labels a run with the number the list and --run give it", () => {
    const row = (op: string, at: string, id: string): ActionEntry => ({ id, op, at, applied: [], runStamp: { id: `run-${id}` } }) as unknown as ActionEntry;
    const rows = [row("redact-bleeds", "2026-12-01T10:00:00Z", "a"), row("remove-continuers", "2026-12-01T10:05:00Z", "b"), row("redact-bleeds", "2026-12-01T10:09:00Z", "c")];
    const listed = runsOf(rows).reverse();
    const byType = runsToUndo(rows, new Set(rows.map((r) => r.id)), "redact-bleeds");
    // newest first, numbered from 1 as the list numbers them (it used to say "run 0")
    expect(byType.map((r) => runNumber(listed, r))).toEqual([1, 3]);
  });
});
