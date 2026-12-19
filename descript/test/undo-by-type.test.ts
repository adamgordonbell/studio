/**
 * undo-by-type.test.ts — `descript revert --op <type>`: every run of that fix type still in
 * effect is taken back, newest first, and nothing of another type; the other type's run stays
 * and still undoes exactly. On the fixture project in memory.
 */
import { describe, it, expect } from "vitest";
import { clips, seqText, silence, specs, start, tick, type Spec } from "./fix-run-helpers.js";
import { liveActions, type ActionEntry } from "../lib/fst/resolved.js";
import { undoRows } from "../lib/fst/undo-rows.js";
import { selfCheckRun, stampRun } from "../lib/fst/run-check.js";
import { runsToUndo } from "../cli/revert.js";
import type { ResolvedProject } from "../lib/types.js";

describe("undo by type", () => {
  it("takes back every run of the type, newest first, and nothing of the other type", async () => {
    const p0 = start();
    const log: ActionEntry[] = [];
    const run = (p: ResolvedProject, op: string, s: Spec[]) => {
      const r = silence(p, op, s);
      log.push(...stampRun(r.rows, p));
      return r.project;
    };
    await tick();
    const p1 = run(p0, "redact-bleeds", specs(p0, 0, 5, 600));
    await tick();
    const p2 = run(p1, "remove-continuers", specs(p1, 1, 9, 600));
    await tick();
    const p3 = run(p2, "redact-bleeds", specs(p2, 0, 305, 600));
    // the reference: the other type alone
    await tick();
    const only = silence(p0, "remove-continuers", specs(p0, 1, 9, 600)).project;

    const live = () => new Set(liveActions(log).map((e) => e.id));
    const runs = runsToUndo(log, live(), "redact-bleeds");
    expect(runs.map((r) => r.rows[0].runStamp?.id)).toEqual([log.at(-1)!.runStamp?.id, log[0].runStamp?.id]); // newest first
    let p = p3;
    for (const r of runs) {
      await tick();
      const u = undoRows(p, r.rows, { live: live(), log });
      expect(u.refused).toEqual([]);
      p = u.project;
      log.push(...u.done.map((d) => d.entry));
    }
    expect(runsToUndo(log, live(), "redact-bleeds")).toEqual([]);
    expect(runsToUndo(log, live(), "remove-continuers")).toHaveLength(1);
    // what is left is the other type's work (its clips minted new ids, so compared without)
    expect(clips(p, false)).toStrictEqual(clips(only, false));
    expect(seqText(p)).toBe(seqText(only));
    // the newest bleeds run was undone with the older one still applied: track 0 still had it,
    // so that check could not be fair. The older one's undo left the continuers in effect on
    // track 1: skipped too, and saying why.
    const first = log[0].runStamp!.id;
    expect(selfCheckRun(p, log, first)).toEqual(expect.objectContaining({ status: "skipped" }));
    // and the continuers still come out exactly: everything is back as it started
    await tick();
    const rest = runsToUndo(log, live(), "remove-continuers")[0];
    const u = undoRows(p, rest.rows, { live: live(), log });
    log.push(...u.done.map((d) => d.entry));
    expect(clips(u.project)).toStrictEqual(clips(p0));
    expect(seqText(u.project)).toBe(seqText(p0));
    // its fingerprint was taken with the first bleeds run applied, and that run's undo came
    // after it: not comparable, so the check stands aside rather than crying wolf
    expect(selfCheckRun(u.project, log, rest.rows[0].runStamp!.id)).toEqual(expect.objectContaining({ status: "skipped" }));
  }, 180_000);
});

