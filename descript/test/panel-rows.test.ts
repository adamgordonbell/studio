/**
 * panel-rows.test.ts — the rows of the Problems panel and of History (lib/fst/panel-rows.ts), on
 * the saved fixture project, with findings and log rows made here. No server, no audio.
 */
import { describe, it, expect } from "vitest";
import { sequencesOf } from "../lib/audio/sequence-of.js";
import { asComp, asRef, asSeq } from "../lib/clock-types.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { deriveViewSegments } from "../lib/fst/derive-segments.js";
import { placeAt } from "../lib/place.js";
import { historyRows, lintRows, type LintRowsInput } from "../lib/fst/panel-rows.js";
import { buildFstEdits } from "../lib/fst/edits.js";
import { splitSpot } from "../lib/fst/space-edits.js";
import { opLabel } from "../lib/fst/write-request.js";
import { rowsForWrite } from "../lib/fst/write-record.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { probKey } from "../lib/fst/row-list.js";
import { buildActionRow, type ActionEntry } from "../lib/fst/resolved.js";
import { rowKey } from "../lib/lint/finding-time.js";
import { knownOf, recheck, seenOf, type IdRow, type Seen } from "../lib/problem-loop.js";
import { clipSubject, compositionSubject } from "../lib/lint/subject.js";
import type { Issue } from "../lib/lint/types.js";
import { cname } from "../lib/pick-comp.js";
import { COMP, loadDoc } from "./fst-commit-fuzz-util.js";

const project = resolveProject(loadDoc());
const comp = project.compositions.find((c) => cname(c) === COMP)!;
const clocks = sequencesOf(project).clocks(sequencesOf(project).of({ compositionId: comp.composition.id, compTime: 0 }));
const kept = deriveViewSegments(comp, { threshold: 5 }).filter((s) => s.type === "kept");
/** A clip long enough to hold the findings below, and a sequence time inside it. */
const clip = kept.find((s) => s.sourceEnd - s.sourceStart > 3)!;
const inClip = (dt: number) => clip.sourceStart + dt;

/** A crosstalk finding of this comp, `dt` seconds into the clip, stamped as the server stamps it. */
const crosstalk = (dt: number, data: object = {}, more: object = {}): Issue => {
  const [srcStart, srcEnd] = [inClip(dt), inClip(dt + 0.3)];
  return {
    rule: "tau-crosstalk", severity: "warn", message: `crosstalk at ${dt}`, fixable: false, subject: compositionSubject(comp.composition.id),
    data: { compTime: clip.outStart + dt, speaker: "both", spanClock: "seq", srcStart, srcEnd, raw: placeAt(clocks, asSeq(srcStart), asSeq(srcEnd)), ...data },
    ...more,
  } as unknown as Issue;
};
/** The log row of an edit that cleared that finding. */
const cleared = (i: Issue, at: string, op = "redact", compName = COMP): ActionEntry => {
  const d = i.data as unknown as { speaker: string; srcStart: number; srcEnd: number; raw?: ReturnType<typeof placeAt> };
  return buildActionRow({ op, at, comp: compName, lanes: [] }, { rule: i.rule, speaker: d.speaker, s0: asRef(d.srcStart), s1: asRef(d.srcEnd), raw: d.raw, message: i.message, said: i.message });
};

const input = (over: Partial<LintRowsInput>): LintRowsInput => ({
  project, comp, compName: COMP, issues: [], absorbTiles: {}, ignores: [], log: [], questions: null, revertPlan: () => ({ ok: true, edits: [] }), ...over,
});
const messages = (r: { issues: { said?: string }[] }) => r.issues.map((i) => i.said);

describe("the Problems panel's rows", () => {
  it("shows this comp's findings by comp time, then the document's; another comp's are left out", () => {
    const late = crosstalk(2);
    const other = crosstalk(1, {}, { subject: compositionSubject("another") });
    const doc = crosstalk(0, { compTime: undefined }, { subject: { is: "document" }, message: "about the document" });
    expect(messages(lintRows(input({ issues: [doc, late, other, crosstalk(0.5)] })))).toEqual(["crosstalk at 0.5", "crosstalk at 2", "about the document"]);
  });

  it("an error on a clip outside the comp is the document's; a warning there is not shown", () => {
    const outside = { compTime: undefined, tauId: "a-track-clip" };
    const subject = clipSubject("a-track-clip", { is: "track", id: "scene" });
    const r = lintRows(input({ issues: [crosstalk(0, outside, { severity: "error", message: "bad", subject }), crosstalk(1, outside, { subject })] }));
    expect(r.issues.map((i) => [i.said, i.scope])).toEqual([["bad", "global"]]);
  });

  it("a row about the sequence is placed where it plays in the comp", () => {
    const i = { rule: "track-sync", severity: "warn", message: "drift", fixable: false, subject: { is: "document" }, at: { clock: "seq", t: inClip(1) }, data: { seqStart: inClip(1), seqEnd: inClip(2) } } as unknown as Issue;
    const [row] = lintRows(input({ issues: [i] })).issues;
    expect(row.compTime).toBeCloseTo(clip.outStart + 1, 6);
    expect(row.compTimeEnd).toBeCloseTo(clip.outStart + 2, 6);
    expect(row.at?.clock).toBe("comp");
  });

  it("a row about one sequence is placed by that sequence's clips, whatever its payload names", () => {
    const own = project.sequences[0].mediaRef.id;
    const at = (subject: object) => lintRows(input({ issues: [{ rule: "alignment-suspect-gap", severity: "warn", message: "gap", fixable: false, subject, at: { clock: "seq", t: inClip(1) }, data: { seqStart: inClip(1) } } as unknown as Issue] })).issues[0].compTime;
    expect(at({ is: "sequence", id: own })).toBeCloseTo(clip.outStart + 1, 6);
    expect(at({ is: "sequence", id: "a sequence this comp does not play" })).toBeNull();
  });

  it("a row without a span is known by what it is about, not by its sentence or its time in the comp", () => {
    const row = (more: object) => {
      const i = { rule: "comp-draft-missing", severity: "warn", message: "3 words", fixable: false, subject: compositionSubject(comp.composition.id), which: "a [b] c", at: { clock: "comp", t: 4 }, data: { compTime: 4 }, ...more } as unknown as Issue;
      return { ...lintRows(input({ issues: [i] })).issues[0], id: "x" } as IdRow;
    };
    const was = row({});
    expect(probKey(row({ message: "4 words", at: { clock: "comp", t: 9 } }))).toBe(probKey(was));
    expect(probKey(row({ which: "c [d] e" }))).not.toBe(probKey(was));
    // what `problems` remembered of it, in the form of before too
    const old: Seen = { compTime: null, rule: was.rule, message: was.said!, key: rowKey(was) };
    for (const seen of [old, seenOf(was, undefined, 1)]) expect(recheck("a", asComp(4), [{ ...was, compTime: asComp(4) }], knownOf([["gone", seen]])).join("\n")).not.toMatch(/NEW/);
    expect(recheck("a", asComp(4), [{ ...row({ message: "4 words" }), compTime: asComp(4) }], knownOf([["gone", seenOf(was, undefined, 1)]])).join("\n")).not.toMatch(/NEW/);
  });

  it("an ignored finding is marked, not dropped, and not counted", () => {
    const i = crosstalk(1);
    const d = i.data as unknown as { srcStart: number; srcEnd: number; raw?: ReturnType<typeof placeAt> };
    const r = lintRows(input({ issues: [i, crosstalk(2)], ignores: [{ rule: "tau-crosstalk", speaker: "both", s0: asRef(d.srcStart), s1: asRef(d.srcEnd), raw: d.raw, at: "2026-01-01" }] }));
    expect(r.issues.map((x) => x.ignored)).toEqual([true, false]);
    expect([r.count, r.ignored]).toEqual([1, 1]);
  });

  it("lists a cleared finding once, at its newest row; one that is open again only as open", () => {
    const [a, b] = [crosstalk(1), crosstalk(2)];
    const log = [cleared(a, "2026-01-01"), cleared(a, "2026-01-02", "cut"), cleared(b, "2026-01-03"), cleared(crosstalk(0), "2026-01-04", "redact", "another comp")];
    const r = lintRows(input({ issues: [b], log }));
    expect(r.issues.map((x) => [x.said, x.resolvedOp])).toEqual([["crosstalk at 1", "cut"], ["crosstalk at 2", undefined]]);
    expect(r.issues[0].compTime).toBeCloseTo(clip.outStart + 1, 2);
    expect(log.map((e) => e.at), "the log it was handed is left in its order").toEqual(["2026-01-01", "2026-01-02", "2026-01-03", "2026-01-04"]);
  });

  it("a question sits on its finding's row; one whose finding is gone gets a row at its own point", () => {
    const i = crosstalk(1);
    const d = i.data as unknown as { srcStart: number; srcEnd: number };
    const [track, segs] = [...clocks][0];
    const seg = segs.find((g) => g.outStart <= inClip(1) && inClip(1) < g.outStart + (g.srcEnd - g.srcStart) / g.speed)!;
    const start = (seg.srcStart + (inClip(1) - seg.outStart) * seg.speed) as never;
    const set = { set: "qa", title: "QA", marks: [
      { id: "on", text: "on the row", finding: { rule: "tau-crosstalk", speaker: "both", s0: d.srcStart, s1: d.srcEnd } },
      { id: "gone", text: "by itself", track, start, finding: { rule: "tau-crosstalk", speaker: "both", s0: 1, s1: 2 } },
    ] };
    const r = lintRows(input({ issues: [i], questions: [{ set: set as never, answers: {} }] }));
    expect(r.issues.map((x) => [x.rule, x.questions?.map((q) => q.id)])).toEqual([["tau-crosstalk", ["on"]], ["mark-qa", ["gone"]]]);
    expect(r.questions).toMatchObject([{ set: "qa", items: 2, placed: 2, answered: 0 }]);
    expect(lintRows(input({ issues: [i] })), "not asked for").not.toHaveProperty("questions");
  });

  it("every row carries its place, a cleared one too: what a Trim sends back, and what the row is known by", () => {
    const r = lintRows(input({ issues: [crosstalk(1), { ...crosstalk(2.5), rule: "tau-suspect-seam" } as unknown as Issue], log: [cleared(crosstalk(2), "2026-01-01")] }));
    expect(r.issues.map((x) => [x.rule, !!x.resolved, x.raw !== undefined])).toEqual([["tau-crosstalk", false, true], ["tau-crosstalk", true, true], ["tau-suspect-seam", false, true]]);
  });

  it("a cleared finding whose tape is gone from the comp has no time in it, in either list", () => {
    const far = { ...cleared(crosstalk(1), "2026-01-01"), raw: Object.fromEntries([...clocks.keys()].map((k) => [k, [90000, 90001]])) } as unknown as ActionEntry;
    expect([lintRows(input({ log: [far] })).issues[0].compTime, historyRows(input({ log: [far] }))[0].compTime]).toEqual([null, null]);
  });

  it("a continuer cleared when it was its own rule is drawn as tau-crosstalk's continuer; an old crosstalk row as crosstalk", () => {
    const old = { ...cleared(crosstalk(1), "2026-01-01"), rule: "tau-continuer" as const, speaker: "don" };
    const r = lintRows(input({ log: [old, cleared(crosstalk(2), "2026-01-02")] }));
    expect(r.issues.map((x) => [x.rule, x.category]).sort()).toEqual([["tau-crosstalk", "continuer"], ["tau-crosstalk", "crosstalk"]]);
  });

  it("a cleared finding whose edit was undone is not offered for revert again, as in History", () => {
    const row = cleared(crosstalk(1), "2026-01-01");
    const undo = buildActionRow({ op: "revert:redact", at: "2026-01-02", comp: COMP }, null, { reverts: row.id, via: "undo" });
    const log = [row, undo];
    const inHistory = historyRows(input({ log })).find((r) => r.entryId === row.id)?.revert;
    expect(inHistory?.ok).toBe(false);
    expect(lintRows(input({ log })).issues.map((r) => r.revert)).toEqual([inHistory]);
  });
});

describe("History's rows", () => {
  it("newest first: this comp's log rows and ignores, each with whether it can be reverted", () => {
    const manual = buildActionRow({ op: "trim", at: "2026-01-03", comp: COMP }, null);
    const log = [cleared(crosstalk(1), "2026-01-01"), manual, cleared(crosstalk(2), "2026-01-04", "cut", "another comp")];
    const ignores = [{ rule: "tau-filler" as const, s0: asRef(1), s1: asRef(2), text: "um", comp: COMP, at: "2026-01-02" }];
    const rows = historyRows(input({ log, ignores, revertPlan: (e) => (e === manual ? { ok: false, reason: "no" } : { ok: true, edits: [] }) }));
    expect(rows.map((r) => [r.kind, r.op, r.revert])).toEqual([
      ["manual", "trim", { ok: false, reason: "no" }],
      ["ignore", "ignore", undefined],
      ["resolve", "redact", { ok: true }],
    ]);
    expect(rows[2].compTime).toBeCloseTo(clip.outStart + 1, 2);
  });

  it("a row the log has already undone is not offered again, whatever the document would allow", () => {
    const row = cleared(crosstalk(1), "2026-01-01");
    const undo = buildActionRow({ op: "revert:redact", at: "2026-01-02", comp: COMP }, null, { reverts: row.id, via: "undo" });
    expect(historyRows(input({ log: [row, undo] })).find((r) => r.entryId === row.id)?.revert).toMatchObject({ ok: false, reason: expect.stringMatching(/^already undone/) });
  });
});

describe("the rows of a space and of a split", () => {
  const at = "2026-01-01T00:00:00.000Z", next = kept[3];
  const row = (edit: Parameters<typeof buildFstEdits>[1], pre = project) => {
    const edits = buildFstEdits(pre, edit), after = applyEdits(pre, edits);
    const [entry] = rowsForWrite({ op: opLabel({ kind: "edit", edit }), at, pre, edits, after, comp: COMP });
    return { after, entry, shown: historyRows(input({ project: after, comp: after.compositions.find((c) => cname(c) === COMP)!, log: [entry] }))[0] };
  };
  it("say what was done, and go to where it was", () => {
    const put = row({ op: "space", comp: COMP, at: { before: next.tauId }, seconds: 0.5 });
    expect(put.shown).toMatchObject({ message: "space:0.50 s put in", compTime: next.outStart });
    const gap = deriveViewSegments(put.after.compositions.find((c) => cname(c) === COMP)!, { threshold: 5 }).find((s) => s.type === "silence")!;
    expect(row({ op: "space", comp: COMP, at: { gap: gap.tauId }, seconds: 0 }, put.after).shown).toMatchObject({ message: "space:taken out", compTime: next.outStart });
    const mid = splitSpot(project, COMP, clip.tauId, asRef(inClip(1)));
    if (typeof mid !== "number") throw new Error(mid.why);
    const cutAt = row({ op: "split", comp: COMP, tauId: clip.tauId, toSrcTime: mid }).shown;
    expect(cutAt.message).toBe("split");
    expect(cutAt.compTime).toBeCloseTo(clip.outStart, 6);
  });
});
