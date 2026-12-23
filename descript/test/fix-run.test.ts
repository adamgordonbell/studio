/**
 * fix-run.test.ts — automatic fix runs on the fixture project in memory (no Descript, no files):
 * what may run and in what order, what "worse" means, a run whose second fix type makes the
 * check worse (undone at once, self-check passes, the document is the one after the first),
 * and the in-memory chain check with the episode files carried along.
 */
import { describe, it, expect } from "vitest";
import { clips, seqText, silence, specs, tick, type Spec } from "./fix-run-helpers.js";
import { sliceRolledUp as start, tierRolledUp } from "./ui-edit-slice.js"; // one case takes the whole episode in the exact tier
import { textPrints } from "../lib/fst/run-check.js";
import { checkWorse, planFixRun, runFixes, type Checker, type CheckState } from "../lib/fst/fix-run.js";
import { chainLinks, chainWorse, followFiles, type ChainFiles } from "../lib/episode/chain-check.js";
import { sequenceMarkdown } from "../lib/episode/sequence-markdown.js";
import { pullComposition } from "../lib/episode/comp-plays.js";
import { interviewOnly } from "../lib/episode/sources.js";
import type { ResolvedProject } from "../lib/types.js";
import { trackById } from "../lib/id-types.js";

const clean = (errors = 0): CheckState => ({ links: [{ link: "sequence = transcript", verdict: "ok", failing: 0, detail: "" }], lint: { total: 0, errors } });

describe("planFixRun: what may run, in what order", () => {
  it("takes the table's order, refuses unproven ops unless named, never a lint fix", () => {
    const named = ["redact-bleeds", "remove-continuers"];
    const { order, refused } = planFixRun([...named, "spread-crosstalk", "lint:seq-stored-vs-rebuilt", "nope"], named);
    expect(order.map((o) => o.name)).toEqual(["remove-continuers", "redact-bleeds"]);
    expect(refused.map((r) => r.op)).toEqual(["spread-crosstalk", "lint:seq-stored-vs-rebuilt", "nope"]);
    expect(refused[0].why).toContain("--allow-unproven spread-crosstalk");
    expect(planFixRun(["spread-crosstalk"], ["spread-crosstalk"]).order.map((o) => o.name)).toEqual(["spread-crosstalk"]);
    // the composition cuts are automatic
    const auto = planFixRun(["silence", "remove-fillers"]);
    expect(auto.order.map((o) => o.name)).toEqual(["remove-fillers", "silence"]);
    expect(auto.refused).toEqual([]);
  });

  it("worse is precise: a held link failing, more failing places, or more lint errors", () => {
    const fail = (n: number): CheckState => ({ links: [{ link: "sequence = transcript", verdict: n ? "fail" : "ok", failing: n, detail: `${n}` }], lint: { total: 9, errors: 0 } });
    expect(checkWorse(clean(), fail(1))).toHaveLength(1);
    expect(checkWorse(fail(2), fail(3))).toHaveLength(1);
    expect(checkWorse(fail(3), fail(2))).toEqual([]);
    expect(checkWorse(clean(), clean(1))).toEqual(["lint errors: 0 → 1"]);
    expect(checkWorse(clean(1), clean(0))).toEqual([]);
  });
});

describe("a fix run whose second fix type makes the check worse", () => {
  it("undoes the second at once, the self-check passes, the document is the one after the first", async () => {
    const p0 = tierRolledUp();
    // the fixes: continuers on track 0, bleeds on track 1
    const plan: Record<string, Spec[]> = { "remove-continuers": specs(p0, 0, 7, 500), "redact-bleeds": specs(p0, 1, 11, 500) };
    // the check: a link that fails once the second fix's first word is gone from the sequence
    const marker = p0.tracks[1].formattedWords[11];
    const has = (p: ResolvedProject) => p.sequences[0].formattedWords.some((w) => Math.abs(w.startTime - marker.startTime) < 1e-3 && w.bare === marker.bare);
    const checker: Checker = {
      evaluate: (p) => ({ links: [{ link: "composition = draft (main)", verdict: has(p) ? "ok" : "fail", failing: has(p) ? 0 : 1, detail: "" }], lint: { total: 0, errors: 0 } }),
      accept: () => {},
    };
    let afterFirst: ResolvedProject | null = null;
    const committed: string[] = [];
    const res = await runFixes(p0, {
      ops: ["redact-bleeds", "remove-continuers"],
      allowUnproven: ["redact-bleeds", "remove-continuers"],
      checker,
      apply: async (op, p) => {
        await tick();
        const r = silence(p, op.name, plan[op.name]);
        if (op.name === "remove-continuers") afterFirst = r.project;
        return r;
      },
      commit: async (op, p, rows) => {
        committed.push(`${op.name}:${rows.length}`);
        expect(rows.every((r) => r.runStamp?.id === rows[0].runStamp?.id)).toBe(true);
        expect(rows[0].runStamp?.pre).toBeDefined();
        return p;
      },
    });
    expect(res.stopped).toBeUndefined();
    expect(res.steps.map((s) => [s.op, s.verdict])).toEqual([["remove-continuers", "applied"], ["redact-bleeds", "undone"]]);
    expect(committed).toEqual([`remove-continuers:${res.steps[0].rows}`]);
    const undone = res.steps[1];
    expect(undone.why).toContain("composition = draft (main): held, now fails");
    expect(undone.selfCheck?.status).toBe("ok");
    // the run goes on from the document after the first fix, and the undo gave exactly that back
    expect(res.project).toBe(afterFirst);
    expect(clips(undone.undone!)).toStrictEqual(clips(afterFirst!));
    expect(seqText(undone.undone!)).toBe(seqText(afterFirst!));
    expect(textPrints(undone.undone!)).toStrictEqual(textPrints(afterFirst!));
  }, 180_000);

  it("an unproven op runs only by name, and the step says its undo is not guaranteed", async () => {
    const p0 = start();
    const checker: Checker = { evaluate: () => clean(), accept: () => {} };
    const res = await runFixes(p0, {
      ops: ["spread-crosstalk"],
      allowUnproven: ["spread-crosstalk"],
      checker,
      apply: async (_op, p) => ({ project: p, rows: [] }),
    });
    expect(res.steps).toEqual([expect.objectContaining({ op: "spread-crosstalk", verdict: "nothing", unproven: true })]);
  });
});

describe("the chain check in memory", () => {
  it("a track silence, followed into the files, leaves the links holding; unfollowed it would not", async () => {
    const p0 = start();
    const transcript = sequenceMarkdown(structuredClone(p0.doc), undefined, {});
    const name = p0.compositions[0].composition.name!;
    // a draft that says what the composition plays: its own pull from the transcript
    const draft = (await pullComposition(structuredClone(p0.doc), interviewOnly(transcript), name, transcript)).draft;
    const files: ChainFiles = { sources: interviewOnly(transcript), comps: [{ name, draft }] };
    const l0 = await chainLinks(p0.doc, files);
    expect(l0.map((l) => l.verdict)).toEqual(["ok", "ok"]);

    // silence a word the composition plays
    const cw = p0.compositions[0].formattedWords[40];
    const t = p0.tracks.find((tr) => tr.formattedWords.some((w) => w.bare === cw.bare && Math.abs(w.startTime - cw.startTime) < 0.05)) ?? p0.tracks[0];
    const w = t.formattedWords.find((x) => x.bare === cw.bare && Math.abs(x.startTime - cw.startTime) < 0.05) ?? t.formattedWords[40];
    const p1 = silence(p0, "redact-bleeds", [{ track: trackById(t.mediaRef.id), s0: w.startTime, s1: w.endTime } as Spec]).project;
    await tick();
    const stale = await chainLinks(p1.doc, files);
    await tick();
    expect(stale[0].verdict).toBe("fail");
    expect(chainWorse(l0, stale).length).toBeGreaterThan(0);
    const followed = await chainLinks(p1.doc, await followFiles(files, p0.doc, p1.doc));
    expect(followed.map((l) => l.verdict)).toEqual(["ok", "ok"]);
    expect(chainWorse(l0, followed)).toEqual([]);
  }, 180_000);
});
