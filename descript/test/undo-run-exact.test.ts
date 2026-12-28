/**
 * undo-run-exact.test.ts — ALL OF A RUN TAKEN BACK GIVES THE DOCUMENT BACK, byte for byte, as one write; that undo
 * undone gives the run back, and so does ⌘Z after it.
 *
 * Runs of two to five writes of any kind, piled up at places a seed picks, on every fixture of the edit table. Planned
 * as the editor's server plans them (lib/fst/write-plan.ts).
 */
import { describe, expect, it } from "vitest";
import { resolveProject } from "../lib/doc-helpers.js";
import { must } from "../lib/maps.js";
import { liveActions, newActionId, type ActionEntry } from "../lib/fst/resolved.js";
import { stampRun } from "../lib/fst/run-check.js";
import { planWrite } from "../lib/fst/write-plan.js";
import { rowsForWrite } from "../lib/fst/write-record.js";
import type { WriteRequest } from "../lib/fst/write-request.js";
import type { ResolvedProject } from "../lib/types.js";
import { FIXTURES, SEQ, type FixtureName } from "./edit-table-fixtures.js";
import { mulberry32 } from "./seeded-rng.js";
import { tick } from "./tick.js";
import { KINDS, parting, settled, write } from "./undo-harness.js";

interface State { p: ResolvedProject; log: ActionEntry[] }
/** An undo as the server makes and records it; its rows are one run where they are several. */
function asked({ p, log }: State, r: WriteRequest): State {
  const plan = planWrite(r, { projectId: "p", project: p, log: () => log, ignores: () => [], labelsFor: () => null });
  expect(plan.stats.notUndone).toBeUndefined();
  const after = must(plan.steps?.at(-1), "an undo of several is made in steps").after;
  const id = newActionId(), rows = rowsForWrite({ op: plan.op, at: "2026-01-02T00:00:00.000Z", pre: p, edits: plan.rowEdits, after, reversed: plan.reversed, rows: plan.rows, via: plan.via, maker: "editor" });
  return { p: after, log: [...log, ...rows.map((e) => ({ ...e, runStamp: { id } }))] };
}
const PILED = KINDS.filter((k) => k !== "remove every clip");

describe.each(Object.keys(FIXTURES) as FixtureName[])("on a small project: %s", (f) => {
  it("a run is undone whole, made again, undone again", async () => {
    const start = settled(resolveProject(FIXTURES[f](), f === "twins" ? { scope: { sequenceRefIds: [SEQ] } } : undefined));
    let made = 0, refused = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const rnd = mulberry32(seed * 104729), run: ActionEntry[] = [];
      let p = start;
      for (let i = 0; i < 2 + (seed % 4); i++) {
        const w = write(p, PILED[Math.floor(rnd() * PILED.length)], rnd, "command");
        if (!w) continue;
        run.push(...w.rows);
        p = w.p;
      }
      if (run.length < 2) continue;
      const id = newActionId(), done: State = { p, log: stampRun(run, start, id).map((e) => ({ ...e, maker: { command: "edit-comp" } })) };
      let back: State;
      try {
        back = asked(done, { kind: "revert", run: id });
      } catch (e) {
        refused++;
        expect((e as Error).message, `seed ${seed}`).toMatch(/^revert: /);
        continue;
      }
      made++;
      const same = (was: ResolvedProject, now: State, what: string) => expect(parting(was, now.p), `${what}, seed ${seed}: ${run.map((e) => e.op).join(", ")}`).toBeNull();
      same(start, back, "undone");
      expect(liveActions(back.log).some((e) => run.some((r) => r.id === e.id))).toBe(false);
      const undoId = must(back.log.at(-1)?.runStamp, "stamp").id;
      if (run.length > 1 && back.log.length - run.length > 1) {
        const pressed = asked(back, { kind: "undo" });
        same(p, pressed, "⌘Z of that");
        same(start, asked(pressed, { kind: "redo" }), "⌘⇧Z");
      }
      const again = asked(back, { kind: "revert", run: undoId });
      same(p, again, "that taken back in History");
      if (seed % 8 === 0) await tick();
    }
    if (process.env.UNDO_SAY) console.log(f, { made, refused });
    expect(made).toBeGreaterThan(refused * 3);
  });
});
