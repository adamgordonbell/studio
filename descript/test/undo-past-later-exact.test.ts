/**
 * undo-past-later-exact.test.ts — the law of test/undo-past-later-edits.test.ts at places a seed picks.
 *
 * A composition's edit of every kind, then a spread or a silence on the tracks, which is the same edit
 * whatever the composition holds. The first one taken back leaves what the later one alone leaves; taken back
 * before the later one and made again after it, what the two leave. Heard the same, and the app takes it; or it is refused, which few are.
 */
import { describe, expect, it } from "vitest";
import { appProblems } from "../lib/app-validate.js";
import { asSeq } from "../lib/clock-types.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { computeEditorRevert } from "../lib/fst/editor-revert.js";
import { reversingRow } from "../lib/fst/recorded-row.js";
import type { ActionEntry } from "../lib/fst/resolved.js";
import { spreadEditsFromPlan, type SpreadPlan } from "../lib/spread-edits.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { ResolvedProject } from "../lib/types.js";
import { FIXTURES, SEQ, type FixtureName } from "./edit-table-fixtures.js";
import { mulberry32 } from "./seeded-rng.js";
import { tick } from "./tick.js";
import { halved, heard, playsTwice, settled, silenced, write, type WriteKind } from "./undo-harness.js";

/** `UNDO_SEEDS=40` runs more places than the time budget holds for. */
const SEEDS = Number(process.env.UNDO_SEEDS ?? 8);
type Later = (p: ResolvedProject) => ResolvedProject;
const ON_A_COMPOSITION: WriteKind[] = ["cut", "cut a batch", "trim", "trim outward", "delete a range", "remove clips", "remove every clip", "strike"];
const ON_A_TRACK: WriteKind[] = ["redact", "redact a batch", "silence a range", "restore"];

/** Two silences in at two points, neither in a word; null when it would lay words over one another. */
function spreadAt(p: ResolvedProject, rnd: () => number): Later | null {
  const words = (q: ResolvedProject) => q.sequenceWordsById.get(SEQ) ?? [];
  const clear = (t: number) => { for (const w of words(p)) if (w.startTime < t && t < w.endTime) t = w.endTime; return Math.ceil(t * 10 - 1e-6) / 10; };
  const pSecond = clear(rnd() * 17), pFirst = clear(pSecond + 0.1 + rnd() * 2), [first, second] = rnd() < 0.5 ? ["guest", "host"] : ["host", "guest"];
  const plan = { first, second, pSecond: asSeq(pSecond), pFirst: asSeq(pFirst), d: 0.3 + Math.floor(rnd() * 5) / 10 } as SpreadPlan;
  const make: Later = (q) => { const r = spreadEditsFromPlan(q, plan); if ("reason" in r) throw new Error(r.reason); return applyEdits(q, r.edits); };
  return pFirst > pSecond && words(make(p)).length === words(p).length ? make : null;
}
function silenceAt(p: ResolvedProject, rnd: () => number): Later | null {
  const w = write(p, ON_A_TRACK[Math.floor(rnd() * ON_A_TRACK.length)], rnd, "editor");
  return w && ((q) => applyEdits(q, w.edits));
}

describe.each([...(Object.keys(FIXTURES) as FixtureName[]), "twice" as const])("on a small project: %s", (f) => {
  it("a composition's edit taken back, or made again, past a later one on the tracks", async () => {
    const whole = settled(resolveProject(f === "twice" ? playsTwice() : FIXTURES[f](), f === "twins" ? { scope: { sequenceRefIds: [SEQ] } } : undefined));
    const wrong: string[] = [];
    let same = 0, refused = 0;
    for (const [as, p] of [["", whole], ["quiet", settled(silenced(whole))], ["halves", settled(halved(whole))]] as const) {
      for (let seed = 1; seed <= SEEDS; seed++) for (const kind of ON_A_COMPOSITION) {
        const rnd = mulberry32(seed * 7919 + kind.length * 31), a = write(p, kind, rnd, "editor");
        const later = a && (rnd() < 0.6 ? spreadAt(p, rnd) : silenceAt(p, rnd));
        if (!a || !later || a.rows.length !== 1) continue;
        const press = (q: ResolvedProject, row: ActionEntry, log: ActionEntry[]) => {
          const plan = computeEditorRevert(q, row, log);
          return plan.ok ? { edits: plan.laneEdits, after: applyEdits(q, plan.edits) } : null;
        };
        const holds = (what: string, now: { after: ResolvedProject } | null, was: ResolvedProject) => {
          if (!now) { refused++; return; }
          const [got, want] = [heard(now.after), heard(was)], app = appProblems(now.after.doc).length > appProblems(was.doc).length;
          if (app || got.join() !== want.join()) wrong.push(`${as} ${kind}, seed ${seed}, ${what}${app ? ": the app refuses it" : ""}\n  got ${got.filter((x) => !want.includes(x)).join(" / ")}\n  not ${want.filter((x) => !got.includes(x)).join(" / ")}`);
          else same++;
        };
        const [row] = a.rows, undone = press(a.p, row, a.rows);
        if (!undone) continue;
        holds("taken back", press(later(a.p), row, a.rows), later(p));
        const back = reversingRow(row, { pre: a.p, ...undone }, { at: row.at });
        holds("made again", press(later(undone.after), back, [row, back]), later(a.p));
      }
      await tick();
    }
    if (process.env.UNDO_SAY) console.log(f, { same, refused, wrong: wrong.length });
    expect(wrong).toEqual([]);
    expect(same).toBeGreaterThan(refused * 5);
  });
});
