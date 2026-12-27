/** silence-fillers-undo.test.ts — several fillers muted as one write (`silence-fillers`): a row for each, any one of them taken
 *  back alone in any order, and all of them in one write. What comes back is what was there, to the byte; only the note of
 *  which clip owns a word (`alignmentSource`) can differ when they go back in another order than newest first, as it does for
 *  mutes made one at a time. */
import { describe, expect, it } from "vitest";
import { asTrack } from "../lib/clock-types.js";
import { liveActions, type ActionEntry } from "../lib/fst/resolved.js";
import { NotPlanned, planWrite, type WritePlan } from "../lib/fst/write-plan.js";
import { rowsForWrite, rowsOfSpans } from "../lib/fst/write-record.js";
import type { WriteRequest } from "../lib/fst/write-request.js";
import { trackById } from "../lib/id-types.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { ResolvedProject } from "../lib/types.js";
import { COMP } from "./fst-commit-fuzz-util.js";
import { parting } from "./undo-harness.js";
import { tierRolledUp } from "./ui-edit-slice.js";

interface State { project: ResolvedProject; log: ActionEntry[] }
function write({ project, log }: State, r: WriteRequest): State & { plan: WritePlan; rows: ActionEntry[] } {
  const plan = planWrite(r, { projectId: "p", project, log: () => log, ignores: () => [], labelsFor: () => null });
  if ("snapshot" in plan) throw new Error("a snapshot undo");
  const after = applyEdits(project, plan.edits, { share: true });
  const rows = rowsForWrite({ op: plan.op, at: "2026-01-01T00:00:00.000Z", comp: COMP, pre: project, edits: plan.rowEdits, after, reversed: plan.reversed, via: plan.via, rows: plan.rows });
  return { project: after, log: [...log, ...rows], plan, rows };
}
/** as any write leaves it: rolled up, and a composition without a card given its first */
const start: State = { project: applyEdits(tierRolledUp(), [], { share: true }), log: [] };
/** One word in the middle of each of four long clips, and two of one clip. */
const spans = (() => {
  const { mediaRef, scene } = start.project.tracks[0], track = trackById(mediaRef.id);
  const long = scene.timeline.superTau.taus.flatMap(({ audioSegment: a }) => (a?.mediaRefId && a.duration > 3 ? [a] : [])).slice(0, 4);
  const at = (t: number) => ({ track, s0: asTrack(t), s1: asTrack(t + 0.23) });
  return [...long.map((a) => at(a.offset + 0.71)), at(long[0].offset + 1.63)];
})();
const muted = write(start, { kind: "silence-fillers", spans });
/** the mutes still made */
const live = (s: State) => liveActions(s.log).filter((e) => e.op === "silence-fillers").map((e) => e.id);
const same = (s: State) => expect(parting(start.project, s.project)).toBeNull();
/** … but for which clip owns each word */
const alike = (s: State) => {
  const but = ({ doc }: ResolvedProject) => ({ comps: doc.compositions, refs: doc.mediaLibrary.mediaRefs.map((m) => ({ ...m, voiceover: { ...m.voiceover, metadata: { ...m.voiceover?.metadata, alignmentSource: [] } } })) });
  expect(but(s.project)).toStrictEqual(but(start.project));
};

describe("several fillers muted in one write", () => {
  it("has a row for each, found by its span", () => {
    expect(muted.plan.stats.fillers).toEqual(spans.map(() => ({})));
    expect(muted.rows).toHaveLength(spans.length);
    expect(rowsOfSpans(start.project, spans, muted.rows).map((id) => muted.rows.findIndex((r) => r.id === id)).sort()).toEqual(spans.map((_, i) => i));
  });
  it.each([[[4, 3, 2, 1, 0], true], [[0, 1, 2, 3, 4], false], [[2, 4, 0, 3, 1], false]])("each is taken back alone, in the order %j", (order, exact) => {
    let s: State = muted;
    order.forEach((k, n) => {
      const id = muted.rows[k].id!;
      s = write(s, { kind: "revert", id });
      expect(live(s)).toHaveLength(spans.length - n - 1);
      expect(live(s)).not.toContain(id);
    });
    (exact ? same : alike)(s);
  });
  it("all are taken back in one write, and what one of them left", () => {
    const [id, ...rest] = muted.rows.map((r) => r.id!);
    const all = write(muted, { kind: "revert", id, with: rest });
    same(all);
    expect([live(all), all.plan.stats.notUndone]).toEqual([[], undefined]);
    const less = write(write(muted, { kind: "revert", id: rest[1] }), { kind: "revert", id, with: [...rest.filter((x) => x !== rest[1]), "nobody"] });
    alike(less);
    expect(less.plan.stats.notUndone).toEqual([{ id: "nobody", why: expect.stringMatching(/not in the log/) as string }]);
  });
  it("one that is silent already is left and said; where all are, nothing is written", () => {
    const again = write(muted, { kind: "revert", id: rowsOfSpans(start.project, spans, muted.rows)[1]! });
    expect(write(again, { kind: "silence-fillers", spans: spans.slice(0, 2) }).plan.stats.fillers).toEqual([{ left: expect.any(String) as string }, {}]);
    expect(() => write(muted, { kind: "silence-fillers", spans })).toThrow(NotPlanned);
  });
});
