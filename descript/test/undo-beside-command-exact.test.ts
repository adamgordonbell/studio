/**
 * undo-beside-command-exact.test.ts — ⌘Z of the editor's own edit where a command has edited since: beside it,
 * on it, or in the same clip.
 *
 * Every pair of writes, at places a seed picks. The key reaches the editor's write and not the command's; then
 * either it is refused, or what the command took away stays away and what it gave back stays there, and the app
 * takes the document. The command's own rows are still live, whichever it was.
 */
import { describe, expect, it } from "vitest";
import { appProblems } from "../lib/app-validate.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { computeEditorRevert } from "../lib/fst/editor-revert.js";
import { liveActions, newestUndoable, type ActionEntry } from "../lib/fst/resolved.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { ResolvedProject } from "../lib/types.js";
import { FIXTURES, SEQ, type FixtureName } from "./edit-table-fixtures.js";
import { mulberry32 } from "./seeded-rng.js";
import { tick } from "./tick.js";
import { KINDS, playsTwice, settled, write } from "./undo-harness.js";

const SEEDS = Number(process.env.UNDO_SEEDS ?? 3);
const STEP = 0.05;

/** How many clips of each timeline play each step of each recording. */
function plays(p: ResolvedProject): Map<string, number> {
  const n = new Map<string, number>();
  const lists = [...p.doc.compositions.map((c) => [c.id, c.timeline.superTau.taus] as const), ...p.tracks.map((t) => [t.scene.id, t.scene.timeline.superTau.taus] as const)];
  for (const [on, taus] of lists) for (const { audioSegment: a, isBlocked } of taus) {
    if (!a?.mediaRefId || isBlocked) continue;
    for (let i = Math.ceil(a.offset / STEP - 0.37); (i + 0.37) * STEP < a.offset + a.duration; i++) n.set(`${on} ${a.mediaRefId} ${i}`, (n.get(`${on} ${a.mediaRefId} ${i}`) ?? 0) + 1);
  }
  return n;
}
/** Where the command's edit no longer holds, past what the editor's own took or gave (a stretch can play twice). */
function undid(start: ResolvedProject, before: ResolvedProject, after: ResolvedProject, now: ResolvedProject): string[] {
  const all = [start, before, after, now].map(plays);
  return [...new Set(all.slice(1, 3).flatMap((m) => [...m.keys()]))].flatMap((k) => {
    const [first, was, is, left] = all.map((m) => m.get(k) ?? 0), mine = first - was;
    return is < was && left > is + Math.max(0, mine) ? [`${k}: taken away, and back`] : is > was && left < is + Math.min(0, mine) ? [`${k}: given back, and gone`] : [];
  });
}

describe.each([...(Object.keys(FIXTURES) as FixtureName[]), "twice" as const])("on a small project: %s", (f) => {
  it("⌘Z takes back the editor's edit, or says why not, and leaves the command's", async () => {
    const start = settled(resolveProject(f === "twice" ? playsTwice() : FIXTURES[f](), f === "twins" ? { scope: { sequenceRefIds: [SEQ] } } : undefined));
    const wrong: string[] = [];
    let made = 0, refused = 0;
    for (const mine of KINDS) for (const theirs of KINDS) {
      for (let seed = 1; seed <= SEEDS; seed++) {
        const rnd = mulberry32(seed * 7919 + mine.length * 31 + theirs.length * 1009);
        const a = write(start, mine, rnd, "editor"), b = a && write(a.p, theirs, rnd, "command");
        if (!a || !b) continue;
        const commands = b.rows.map((r): ActionEntry => ({ ...r, maker: { command: "edit-comp" } })), log = [...a.rows, ...commands];
        const target = newestUndoable(log);
        if (!target) continue; // a row that nothing takes back
        expect(a.rows).toContain(target);
        expect(liveActions(log)).toEqual(expect.arrayContaining(commands));
        const plan = computeEditorRevert(b.p, target, log);
        let now: ResolvedProject;
        try {
          if (!plan.ok) throw new Error(plan.reason);
          now = applyEdits(b.p, plan.edits, { share: true }); // an edit refuses too, as over a heading changed since
        } catch (e) {
          refused++;
          expect((e as Error).message).not.toBe("");
          continue;
        }
        const lost = undid(start, a.p, b.p, now), app = appProblems(now.doc).length > appProblems(b.p.doc).length;
        made++;
        if (lost.length || app) wrong.push(`${mine}, then a command's ${theirs}, seed ${seed}: ${app ? "the app refuses it" : `${lost.length} × ${lost[0]}`}`);
      }
      await tick();
    }
    if (process.env.UNDO_SAY) console.log(f, { made, refused, wrong: wrong.length }, [...new Set(wrong.map((w) => w.replace(/, seed.*/, "")))]);
    expect(wrong).toEqual([]);
    expect(made).toBeGreaterThan(refused);
  });
});
