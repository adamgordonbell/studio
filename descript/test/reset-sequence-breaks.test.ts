/**
 * reset-sequence-breaks: the stored sequence text's separators set to our roll-up's rule, the
 * words left exactly as they are, the composition text citing them changed with them, and the
 * History row's stored inverse giving the document back exactly.
 *
 * Measured on the fixture project, whose stored sequence text the Descript app wrote: its
 * separators differ from ours in 20 places (the two deliberate differences of
 * docs/document-format.md "Paragraph breaks", plus one spacing), and its word picks from ours in
 * one place.
 */
import { describe, it, expect } from "vitest";
import { loadDoc } from "./fst-commit-fuzz-util.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { computeResetBreakEdits, sequenceBreakChanges } from "../lib/sequence-breaks.js";
import { seqBreaksNotOursRule } from "../lib/lint/rules/seq-breaks-not-ours.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { undoRows } from "../lib/fst/undo-rows.js";
import { computeEditorRevert } from "../lib/fst/editor-revert.js";
import { checkTiming, describeTiming } from "../lib/fst/timing-check.js";
import type { ResolvedProject } from "../lib/types.js";

const text = (ws: { formatted: string; trailing: string }[]) => ws.map((w) => w.formatted + w.trailing).join("");
const seqText = (p: ResolvedProject) => text(p.sequences[0].formattedWords);
const seqWords = (p: ResolvedProject) => p.sequences[0].formattedWords.map((w) => [w.formatted, w.startTime, w.endTime, w.speaker?.speakerId]);
const compTexts = (p: ResolvedProject) => p.compositions.map((c) => text(c.formattedWords));
const lint = (p: ResolvedProject) => seqBreaksNotOursRule.check({ project: p } as never);

function measure() {
  // through one empty apply first: any apply adds the composition's card boundary, undo or not
  const p0 = applyEdits(resolveProject(loadDoc()), []);
  const docBefore = JSON.stringify(p0.doc);
  const { edits, stats } = computeResetBreakEdits(p0);
  const rows = manualEntriesForEdits(p0, edits, { op: "reset-sequence-breaks" });
  const p1 = applyEdits(p0, edits);
  return { p0, docBefore, edits, stats, rows, p1 };
}

describe("reset-sequence-breaks", () => {
  const m = measure();

  it("detects the app's separators, and the dry run counts them by kind", () => {
    const issues = lint(m.p0);
    expect(issues).toHaveLength(1);
    expect(issues[0].data.byKind).toEqual({ "break added": 15, "break removed": 4, spacing: 1 });
    expect(m.stats.byKind).toEqual({ "break added": 15, "break removed": 4, spacing: 1 });
    expect(m.stats.changed).toBe(20);
    // the app's signature: its two deliberate departures from our rule, and word picks the reset leaves alone
    expect(issues[0].message).toMatch(/^stored sequence text looks re-rolled by the Descript app: 4 breaks at clip changes on one track, 15 track breaks dropped where another track's silence interrupts, 1 other separator difference; 1 word-pick difference \(0 words only in the stored text, 1 only in ours\)/);
    // Our rule honours the Filler flag (ROLLUP_VERSION 2), as the app that re-rolled this text
    // did: the picks then agree everywhere but one word, "that" at 6539.441, which the app's
    // float sums started a hair inside the other track's silent placeholder (so it was
    // swallowed) and our microsecond clock starts exactly at its end. Under the old rule
    // (no Filler flag) it was 39 places, 58 words only stored and 52 only ours.
    expect(m.stats.words).toEqual({ onlyStored: 0, onlyOurs: 1, places: 1 });
  });

  it("changes separators only: the stored words, their times and the alignment stay as they were", () => {
    expect(seqWords(m.p1)).toStrictEqual(seqWords(m.p0));
    expect(sequenceBreakChanges(m.p1.sequences[0]).words).toEqual(m.stats.words); // word picks not touched
    expect(m.p1.sequences[0].mediaRef.voiceover?.metadata?.alignment).toStrictEqual(m.p0.sequences[0].mediaRef.voiceover?.metadata?.alignment);
    expect(seqText(m.p1)).not.toBe(seqText(m.p0));
    expect(seqText(m.p1).split("\n").length - seqText(m.p0).split("\n").length).toBe(15 - 4);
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
    const { edits, stats } = computeResetBreakEdits(m.p0, { range: [0, 300] });
    expect(stats.changed).toBe(3);
    const p = applyEdits(m.p0, edits);
    const left = sequenceBreakChanges(p.sequences[0]).changes;
    expect(left).toHaveLength(17);
    expect(left.every((c) => c.seqStart >= 300)).toBe(true);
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
