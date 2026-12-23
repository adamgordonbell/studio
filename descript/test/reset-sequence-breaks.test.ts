/**
 * reset-sequence-breaks: the stored sequence text's separators set to our roll-up's rule, the
 * words left exactly as they are, the composition text citing them changed with them, and the
 * History row's stored inverse giving the document back exactly.
 *
 * Measured on the fixture project (all of it in the exactness tier, its slice by default), whose stored sequence text the Descript app wrote: its
 * separators differ from ours in 20 places (the two deliberate differences of
 * docs/document-format.md "Paragraph breaks", plus one spacing), and its word picks from ours in
 * one place.
 */
import { describe, it, expect } from "vitest";
import { shared } from "./exact-fixtures.js";
import { tierEdit, WHOLE } from "./ui-edit-slice.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { computeResetBreakEdits, sequenceBreakChanges } from "../lib/sequence-breaks.js";
import { seqBreaksNotOursRule } from "../lib/lint/rules/seq-breaks-not-ours.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { undoRows } from "../lib/fst/undo-rows.js";
import { computeEditorRevert } from "../lib/fst/editor-revert.js";
import { checkTiming, describeTiming } from "../lib/fst/timing-check.js";
import { asSeq } from "../lib/clock-types.js";
import type { ResolvedProject } from "../lib/types.js";

const text = (ws: { formatted: string; trailing: string }[]) => ws.map((w) => w.formatted + w.trailing).join("");
const seqText = (p: ResolvedProject) => text(p.sequences[0].formattedWords);
const seqWords = (p: ResolvedProject) => p.sequences[0].formattedWords.map((w) => [w.formatted, w.startTime, w.endTime, w.speaker?.speakerId]);
const compTexts = (p: ResolvedProject) => p.compositions.map((c) => text(c.formattedWords));
const lint = (p: ResolvedProject) => seqBreaksNotOursRule.check({ project: p } as never);

const measure = () => shared("measured", makeMeasure, (m) => [m.p0.doc, m.p1.doc]);
function makeMeasure() {
  // through one empty apply first: any apply adds the composition's card boundary, undo or not
  const p0 = applyEdits(tierEdit(), []);
  const docBefore = JSON.stringify(p0.doc);
  const { edits, stats } = computeResetBreakEdits(p0);
  const rows = manualEntriesForEdits(p0, edits, { op: "reset-sequence-breaks" });
  const p1 = applyEdits(p0, edits);
  return { p0, docBefore, edits, stats, rows, p1 };
}

/** What the stored text of the whole fixture holds, and of the slice of it the default tier runs on. */
const HELD = WHOLE
  ? { byKind: { "break added": 14, "break removed": 4, spacing: 1 } as Record<string, number>, words: { onlyStored: 0, onlyOurs: 100, places: 86 }, until: 300, early: 3 }
  : { byKind: { "break added": 3, "break removed": 3 } as Record<string, number>, words: { onlyStored: 0, onlyOurs: 9, places: 8 }, until: 4000, early: 2 };
const CHANGES = Object.values(HELD.byKind).reduce((a, b) => a + b);

describe("reset-sequence-breaks", () => {
  const m = measure();

  it("detects the app's separators, and the dry run counts them by kind", () => {
    const issues = lint(m.p0);
    expect(issues).toHaveLength(1);
    expect(issues[0].data.byKind).toEqual(HELD.byKind);
    expect(m.stats.byKind).toEqual(HELD.byKind);
    expect(m.stats.changed).toBe(CHANGES);
    // the app's signature: its two deliberate departures from our rule, and word picks the reset leaves alone
    expect(issues[0].message).toMatch(WHOLE
      ? /^stored sequence text looks re-rolled by the Descript app: 4 breaks at clip changes on one track, 14 track breaks dropped where another track's silence interrupts, 1 other separator difference; 86 word-pick differences \(0 words only in the stored text, 100 only in ours\)/
      : /^stored sequence text looks re-rolled by the Descript app: 2 breaks at clip changes on one track, 4 other separator differences; 8 word-pick differences \(0 words only in the stored text, 9 only in ours\)/);
    // Our rule honours the Filler flag, as the app that re-rolled this text did, so it keeps
    // every word the app kept. It has 100 more: words the app's merge let a silent placeholder
    // swallow, which rule 3 never does (ROLLUP_VERSION 3; under rule 2 it was 1, "that" at
    // 6539.441, swallowed only through the app's float sums).
    expect(m.stats.words).toEqual(HELD.words);
  });

  it("changes separators only: the stored words, their times and the alignment stay as they were", () => {
    expect(seqWords(m.p1)).toStrictEqual(seqWords(m.p0));
    expect(sequenceBreakChanges(m.p1.sequences[0]).words).toEqual(m.stats.words); // word picks not touched
    expect(m.p1.sequences[0].mediaRef.voiceover?.metadata?.alignment).toStrictEqual(m.p0.sequences[0].mediaRef.voiceover?.metadata?.alignment);
    expect(seqText(m.p1)).not.toBe(seqText(m.p0));
    expect(seqText(m.p1).split("\n").length - seqText(m.p0).split("\n").length).toBe(HELD.byKind["break added"] - HELD.byKind["break removed"]);
    expect(lint(m.p1)).toEqual([]);
    expect(sequenceBreakChanges(m.p1.sequences[0]).changes).toEqual([]);
    expect(JSON.stringify(m.p0.doc)).toBe(m.docBefore); // the input project is not touched
  });

  it("the composition text citing those words changes with them, and still pairs", () => {
    const [a, b] = [compTexts(m.p0), compTexts(m.p1)];
    expect(b.filter((t, i) => t !== a[i]).length).toBeGreaterThan(0);
    // the same words, only separators differ
    const bare = (s: string) => s.split(/\s+/).filter(Boolean);
    expect(b.map(bare)).toStrictEqual(a.map(bare));
    for (const c of m.p1.compositions) expect(c.formattedWords.length).toBe(m.p0.compositions.find((x) => x.composition.id === c.composition.id)!.formattedWords.length);
  });

  it("one History row, holding the old separators; both undo paths give the document back exactly", () => {
    expect(m.rows).toHaveLength(1);
    expect(m.rows[0].inverse?.[0].type).toBe("setSequenceBreaks");
    const cli = undoRows(m.p1, m.rows, { live: new Set(m.rows.map((r) => r.id)), log: m.rows });
    expect(cli.refused.map((r) => r.why)).toEqual([]);
    expect(JSON.stringify(cli.project.doc)).toBe(m.docBefore);

    const plan = computeEditorRevert(m.p1, m.rows[0], m.rows);
    if (!plan.ok) throw new Error(plan.reason);
    const editor = applyEdits(m.p1, plan.edits);
    expect(JSON.stringify(editor.doc)).toBe(m.docBefore);
  });

  it("no track word moves: it changes separators only", () => {
    const t = checkTiming(m.p0, m.p1, { rows: m.rows });
    expect(t.violations, describeTiming(t)).toEqual([]);
    expect(t.checked).toBeGreaterThan(1000);
  });

  it("a time range resets only the separators after words starting inside it", () => {
    const { edits, stats } = computeResetBreakEdits(m.p0, { range: [asSeq(0), asSeq(HELD.until)] });
    expect(stats.changed).toBe(HELD.early);
    const p = applyEdits(m.p0, edits);
    const left = sequenceBreakChanges(p.sequences[0]).changes;
    expect(left).toHaveLength(CHANGES - HELD.early);
    expect(left.every((c) => c.seqStart >= HELD.until)).toBe(true);
  });

  it("finds a word whose time rounds the other way since the edit was made", () => {
    const off = (key: string) => { const [bare, s0, s1] = key.split("|"); return `${bare}|${(Number(s0) + 0.001).toFixed(3)}|${s1}`; };
    const edits = m.edits.map((e) => ({ ...e, breaks: e.breaks.map((b) => ({ ...b, at: off(b.at) })) }));
    expect(seqText(applyEdits(m.p0, edits))).toBe(seqText(m.p1));
  });

  it("refuses a separator the stored text no longer has, naming the pair, and writes nothing", () => {
    const [edit] = m.edits;
    const b = edit.breaks[0];
    // already applied: the stored separator is `to`, not `from`
    expect(() => applyEdits(m.p1, [{ ...edit, breaks: [b] }])).toThrow(/setSequenceBreaks: not reset, the stored text changed since: after ".+" at [\d.]+s: /);
    // a pair no longer side by side
    expect(() => applyEdits(m.p0, [{ ...edit, breaks: [{ ...b, next: "nosuchword|0.000|0.001" }] }])).toThrow(/after .+ at [\d.]+s: no longer followed by nosuchword/);
    expect(JSON.stringify(m.p0.doc)).toBe(m.docBefore);
  });

  it("nothing to reset on a sequence our roll-up wrote", () => {
    expect(computeResetBreakEdits(m.p1).edits).toEqual([]);
  });
});

describe("a composition that plays the same words twice, with different separators", () => {
  /** The fixture with a copy of the first clip the reset changes put at the end of its composition,
   *  the copy's separator there set to `own`. */
  function twice(own: string) {
    const m = measure();
    const comp = m.p0.compositions.findIndex((_, i) => compTexts(m.p0)[i] !== compTexts(m.p1)[i]);
    const taus = (p: ResolvedProject) => p.compositions[comp].composition.timeline.superTau.taus;
    const i = taus(m.p0).findIndex((t, k) => t.text.string !== taus(m.p1)[k].text.string);
    const [was, now] = [taus(m.p0)[i].text.string, taus(m.p1)[i].text.string];
    let at = 0;
    while (was[at] === now[at]) at++;
    while (/\s/.test(was[at - 1])) at--;
    const gap = /^\s+/.exec(was.slice(at))![0];
    const doc = structuredClone(m.p0.doc);
    const list = doc.compositions.find((c) => c.id === m.p0.compositions[comp].composition.id)!.timeline.superTau.taus;
    list.push({ ...structuredClone(list[i]), id: "c0c0c0c0-0000-4000-8000-000000000001", text: { ...list[i].text, string: was.slice(0, at) + own + was.slice(at + gap.length) } });
    const p0 = applyEdits(resolveProject(doc), []);
    const { edits } = computeResetBreakEdits(p0);
    return { p0, before: JSON.stringify(p0.doc), rows: manualEntriesForEdits(p0, edits, { op: "reset-sequence-breaks" }), p1: applyEdits(p0, edits, { share: true }), texts: [taus(m.p0)[i].text.string, list.at(-1)!.text.string] };
  }

  it.each([{ own: " " }, { own: " \n" }])("undo and redo are exact with $own on the second", ({ own }) => {
    const t = twice(own);
    const after = JSON.stringify(t.p1.doc);
    const cli = undoRows(t.p1, t.rows, { live: new Set(t.rows.map((r) => r.id)), log: t.rows });
    expect(cli.refused.map((r) => r.why)).toEqual([]);
    expect(JSON.stringify(cli.project.doc)).toBe(t.before);
    const plan = computeEditorRevert(t.p1, t.rows[0], t.rows);
    if (!plan.ok) throw new Error(plan.reason);
    const back = applyEdits(t.p1, plan.edits, { share: true });
    expect(JSON.stringify(back.doc)).toBe(t.before);
    // and the undo undone
    const redo = manualEntriesForEdits(t.p1, plan.edits, { op: "reset-sequence-breaks" });
    expect(JSON.stringify(applyEdits(back, redo[0].inverse!, { share: true }).doc)).toBe(after);
  });
});
