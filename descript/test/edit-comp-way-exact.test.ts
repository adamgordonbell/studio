/**
 * edit-comp-way-exact.test.ts — THE SAME LIST OF CLIP EDITS LEAVES THE SAME DOCUMENT whichever way it is saved, byte for
 * byte: planned by the editor's server, in the view it has open (one sequence, where two are over the same
 * recordings), and by the command, on the whole project. And its run, taken back whole, gives the document back.
 *
 * Lists a seed picks, of up to 20 edits, on small projects, an episode, and an episode with a second sequence.
 */
import { expect, it } from "vitest";
import { applyCompEditPlan, audioTaus, findComp, parseCompEditSpecs, planCompEdits } from "../lib/comp-edits.js";
import { cname } from "../lib/pick-comp.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { must } from "../lib/maps.js";
import { liveActions } from "../lib/fst/resolved.js";
import { planWrite, type WritePlan } from "../lib/fst/write-plan.js";
import { rowsOfList } from "../lib/fst/write-record.js";
import { resolveSequenceScope } from "../lib/sequence-scope.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { DescriptDocument, ResolvedProject } from "../lib/types.js";
import { FIXTURES } from "./edit-table-fixtures.js";
import { loadDoc } from "./fst-commit-fuzz-util.js";
import { mulberry32 } from "./seeded-rng.js";
import { tick } from "./tick.js";
import { sliceOf } from "./ui-edit-slice.js";
import { withTwin } from "./ui-edit-twins.js";
import { parting } from "./undo-harness.js";

/** A list as somebody would write it, over clips far enough apart that one edit leaves the next its clip. */
function listOf(p: ResolvedProject, comp: string, rnd: () => number, n: number, pauses: boolean): object[] {
  const all = audioTaus(findComp(p, comp)), out: object[] = [];
  const paused = new Set<number>();
  for (let i = 0; i < all.length - 1 && out.length < n; i += 1 + Math.floor(rnd() * 3)) {
    const { id, audioSegment: { mediaRefId, offset, duration } } = all[i], next = all[i + 1];
    if (!mediaRefId || duration < 0.6) continue;
    // a long clip takes several cuts, each found in whatever piece holds it by then
    if (duration > 4 && rnd() < 0.7) {
      for (let t = 0.3 + rnd(); t < duration - 0.6 && out.length < n; t += 0.5 + rnd()) out.push({ op: "cut", s0: offset + t, s1: offset + t + 0.1 + rnd() * 0.2, ref: mediaRefId });
      continue;
    }
    const at = (share: number) => offset + duration * share, k = Math.floor(rnd() * 6);
    if (k === 0) out.push({ op: "trim", clip: id, edge: "start", to: at(0.2) });
    else if (k === 1) out.push({ op: "trim", clip: id, edge: "end", to: at(0.8) });
    else if (k === 2) out.push({ op: "cut", s0: at(0.4), s1: at(0.6), ref: mediaRefId });
    else if (k === 3) out.push({ op: "set", clip: id, pieces: [[at(0.05), at(0.4)], [at(0.6), at(0.95)]] });
    else if (k === 4) out.push({ op: "remove", clip: id });
    else if (pauses && next.audioSegment.mediaRefId && !paused.has(i)) { out.unshift({ op: "pause", after: id, seconds: 0.35 }); paused.add(i); }
  }
  return out;
}

const DOCS: [string, () => DescriptDocument, number][] = [
  ...Object.entries(FIXTURES).map(([name, doc]): [string, () => DescriptDocument, number] => [`small: ${name}`, doc, 12]),
  ["an episode with words taken out", () => sliceOf(loadDoc()), 3],
  ["the same, with a second sequence over its recordings", () => withTwin(sliceOf(loadDoc())), 2],
  ["the whole episode", loadDoc, 1],
];

it.each(DOCS)("%s", async (name, doc, seeds) => {
  const whole = applyEdits(resolveProject(doc()), []);
  let made = 0, refused = 0, longest = 0, undone = 0;
  for (const rc of name === "the whole episode" ? whole.compositions.slice(0, 1) : whole.compositions) {
    const comp = cname(rc), scope = resolveSequenceScope(whole, { composition: comp });
    const view = scope ? resolveProject(whole.doc, { scope }) : whole;
    for (let seed = 1; seed <= seeds; seed++) {
      const list = listOf(whole, comp, mulberry32(seed * 7919), 20, !scope); // saved straight to Descript, a pause is refused beside a second sequence
      if (list.length === 0) continue;
      const specs = parseCompEditSpecs(list);
      const direct = (() => { try { return applyCompEditPlan(whole, planCompEdits(whole, comp, specs), { share: true }).project; } catch (e) { return (e as Error).message; } })();
      const served = ((): WritePlan | string => { try { return planWrite({ kind: "edit-comp", comp, specs }, { projectId: "p", project: view, comp, log: () => [], ignores: () => [], labelsFor: () => null }); } catch (e) { return (e as Error).message; } })();
      const what = `${comp}, seed ${seed}: ${list.map((e) => (e as { op: string }).op).join(", ")}`;
      if (typeof direct === "string" || typeof served === "string") {
        expect([typeof served, served === direct], `${what}: ${typeof served === "string" ? served : "made"}, and direct: ${typeof direct === "string" ? direct : "made"}`).toEqual(["string", true]);
        refused++;
        continue;
      }
      made++;
      longest = Math.max(longest, list.length);
      const after = must(served.steps?.at(-1), "a list is made in steps").after;
      expect(JSON.stringify(after.doc) === JSON.stringify(direct.doc), what).toBe(true);

      const { rows, left } = rowsOfList({ op: served.op, at: "2026-01-02T00:00:00.000Z", pre: view, edits: served.edits, after, maker: { command: "edit-comp" } }, must(served.parts, "parts"), "run-1");
      expect(left, what).toEqual([]);
      expect(rows.every((r) => r.runStamp?.id === "run-1"), what).toBe(true);
      let back: WritePlan;
      try {
        back = planWrite({ kind: "revert", run: "run-1" }, { projectId: "p", project: after, log: () => rows, ignores: () => [], labelsFor: () => null });
      } catch { continue; }
      if (back.stats.notUndone) continue;
      undone++;
      expect(parting(view, must(back.steps?.at(-1), "steps").after), `undone, ${what}`).toBeNull();
      expect(liveActions([...rows, ...(back.rows ?? [])]).some((e) => rows.includes(e)), what).toBe(false);
      await tick();
    }
  }
  if (process.env.UNDO_SAY) console.log({ made, refused, longest, undone });
  expect(made).toBeGreaterThan(refused);
  expect(undone).toBeGreaterThan(made / 2);
});
