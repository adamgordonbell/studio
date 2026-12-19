/**
 * reset-sequence-words: the stretches where the stored sequence text's words differ from our
 * roll-up's set to ours, nothing else, and the History row's stored inverse giving the document
 * back exactly. Then the combined path, words then breaks: the stored text is our roll-up byte
 * for byte (the alignment entry for entry, times to the microsecond, the roll-up's clock), and
 * undoing both rows gives the document back.
 *
 * On app-written fixtures (ui-edit, 112, 116), without a full rebuild first.
 *
 * One field is left out of the document comparisons: `validity`. The word reset changes the
 * sequence's alignment, so it sets `isAlignmentValid` to false for the app to recompute, as
 * every alignment edit does (docs/validity-and-drift.md); the undo does not claim it back.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import JSZip from "jszip";
import { resolveProject } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { computeResetWordEdits } from "../lib/sequence-words.js";
import { computeResetBreakEdits } from "../lib/sequence-breaks.js";
import { appRollupForSequence } from "../lib/resolve-formatted-words.js";
import { renderFormattedWords } from "../lib/text/formatted-word.js";
import { sliceFormattedWords, wordsToAlignment } from "../lib/text/resolve-formatted-words.js";
import { storedWordKey } from "../lib/store/sequence-alignment.js";
import { compClipWords } from "../lib/comp-words.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { undoRows } from "../lib/fst/undo-rows.js";
import { computeEditorRevert } from "../lib/fst/editor-revert.js";
import type { DescriptDocument, ResolvedProject, ResolvedSequence } from "../lib/types.js";

const FIX = join(__dirname, "fixtures");
async function load(name: string): Promise<ResolvedProject> {
  if (name === "ui-edit") return resolveProject(JSON.parse(gunzipSync(readFileSync(join(FIX, "ui-edit/document.json.gz"))).toString("utf-8")));
  const zip = await JSZip.loadAsync(readFileSync(join(FIX, `${name}/${name}.debackup`)));
  return resolveProject(JSON.parse(await zip.file("document.json")!.async("string")));
}
const docJson = (d: DescriptDocument) => JSON.stringify({ ...d, validity: undefined });
const seqOf = (p: ResolvedProject) => p.sequences.find((s) => s.tracks.length > 0)!;
const ours = (seq: ResolvedSequence) => appRollupForSequence(seq.tracks.map((t) => ({ taus: t.scene.timeline.superTau.taus, alignment: t.alignment, energies: t.mediaRef.audio?.energies })));
const storedText = (seq: ResolvedSequence) => seq.transcript.timeline!.superTau!.taus!.find((t) => t.audioSegment?.mediaRefId === seq.mediaRef.id)!.text.string;

/** Undo `rows` (oldest first, as the log holds them) both ways; each must give `before` back. */
function undoBoth(p: ResolvedProject, rows: ReturnType<typeof manualEntriesForEdits>, before: string) {
  const cli = undoRows(p, rows, { live: new Set(rows.map((r) => r.id)), log: rows });
  expect(cli.refused.map((r) => r.why)).toEqual([]);
  expect(docJson(cli.project.doc) === before, "command-line undo").toBe(true);
  let q = p;
  for (const row of [...rows].reverse()) {
    const plan = computeEditorRevert(q, row, rows);
    if (!plan.ok) throw new Error(plan.reason);
    q = applyEdits(q, plan.edits);
  }
  expect(docJson(q.doc) === before, "editor undo").toBe(true);
}

/** Measured under roll-up rule 2 (ROLLUP_VERSION 2): stretches, stored words → ours written
 *  (kept words the resolve's end-time clamp would trim beside ours included), composition clips
 *  re-rendered, stretches with nothing stored (ours only) and with a clip edge inside. */
const PINNED: Record<string, { stretches: number; onlyStored: number; onlyOurs: number; comps: number; emptyFrom: number; edgeInside: number }> = {
  "ui-edit": { stretches: 1, onlyStored: 0, onlyOurs: 1, comps: 0, emptyFrom: 1, edgeInside: 0 },
  "112": { stretches: 37, onlyStored: 53, onlyOurs: 68, comps: 33, emptyFrom: 6, edgeInside: 6 },
  "116": { stretches: 24, onlyStored: 40, onlyOurs: 47, comps: 22, emptyFrom: 4, edgeInside: 0 },
};

describe.each(["ui-edit", "112", "116"])("reset-sequence-words on %s", (name) => {
  let run: Awaited<ReturnType<typeof setup>> | undefined;
  async function setup() {
    const p0 = applyEdits(await load(name), []); // any apply settles the composition's card boundary
    const before = docJson(p0.doc);
    const { edits, stats } = computeResetWordEdits(p0);
    const rows = manualEntriesForEdits(p0, edits, { op: "reset-sequence-words" });
    const p1 = applyEdits(p0, edits);
    return { p0, before, edits, stats, rows, p1 };
  }
  const get = async () => (run ??= await setup());

  it("finds the stretches measured under rule 2; a clip with an edge inside a stretch still pairs with its words after", async () => {
    const { p0, p1, stats, edits } = await get();
    const sts = edits[0]?.stretches ?? [];
    const seq = seqOf(p0);
    const clips = p0.compositions.flatMap((c) => c.composition.timeline.superTau.taus.filter((t) => t.audioSegment?.mediaRefId === seq.mediaRef.id && !t.isScriptClip));
    const span = (st: (typeof sts)[number]) => {
      const ts = [...st.from, ...st.to].map((e) => e.align);
      return [Math.min(...ts.map((a) => a.startTime)), Math.max(...ts.map((a) => a.endTime))];
    };
    const edgeIn = (t0: number, t1: number) => clips.filter((c) => { const a = c.audioSegment!; return (a.offset > t0 && a.offset < t1) || (a.offset + a.duration > t0 && a.offset + a.duration < t1); });
    expect({ stretches: stats.stretches, onlyStored: stats.onlyStored, onlyOurs: stats.onlyOurs, comps: stats.comps, emptyFrom: sts.filter((st) => st.from.length === 0).length, edgeInside: sts.filter((st) => edgeIn(span(st)[0], span(st)[1]).length > 0).length }).toEqual(PINNED[name]);
    // every clip with an edge inside a stretch pairs with the new words (re-rendered when they changed)
    for (const st of sts) for (const c of edgeIn(span(st)[0], span(st)[1])) {
      const t = p1.compositions.flatMap((x) => x.composition.timeline.superTau.taus).find((x) => x.id === c.id)!;
      const a = t.audioSegment!;
      if (sliceFormattedWords(seqOf(p1).formattedWords, a.offset, a.duration).length === 0) expect(t.text.string.trim(), `clip ${c.id} has no words`).toBe("");
      else expect(compClipWords(t, seqOf(p1).formattedWords), `clip ${c.id}`).toBeDefined();
    }
  });

  it("sets the differing stretches to ours and leaves every other word, entry and clip as it was", async () => {
    const { p0, p1, stats, edits } = await get();
    expect(stats.stretches).toBeGreaterThan(0);
    const s0 = seqOf(p0), s1 = seqOf(p1), o = ours(s0);
    // the words are now ours, key for key
    expect(s1.formattedWords.map(storedWordKey)).toEqual(o.map(storedWordKey));
    // a stored word kept is kept exactly: its alignment entry, formatting and separator
    const a0 = s0.mediaRef.voiceover!.metadata!.alignment!, a1 = s1.mediaRef.voiceover!.metadata!.alignment!;
    const touched = new Set(edits[0].stretches.flatMap((st) => st.from.map((e) => storedWordKey({ bare: e.align.word, startTime: e.align.startTime, endTime: e.align.endTime }))));
    const kept0 = s0.formattedWords.map((w, i) => ({ k: storedWordKey(w), j: JSON.stringify([a0[i], w.formatted, w.trailing]) })).filter((x) => !touched.has(x.k));
    const by1 = new Map(s1.formattedWords.map((w, i) => [storedWordKey(w), JSON.stringify([a1[i], w.formatted, w.trailing])]));
    expect(kept0.filter((x) => by1.get(x.k) !== x.j).map((x) => x.k)).toEqual([]);
    // composition clips: only those over a stretch change
    const changed = p0.compositions.flatMap((c, ci) => c.composition.timeline.superTau.taus.filter((t, ti) => p1.compositions[ci].composition.timeline.superTau.taus[ti].text.string !== t.text.string).map((t) => t.id));
    expect(changed.sort()).toEqual((edits[0].comps ?? []).map((c) => c.tauId).sort());
  });

  it("one History row whose inverse gives the document back exactly (command line and editor)", async () => {
    const { p1, rows, before } = await get();
    expect(rows).toHaveLength(1);
    expect(rows[0].inverse?.[0].type).toBe("setSequenceWords");
    undoBoth(p1, rows, before);
  });

  it("words then breaks: the stored text and alignment are our roll-up byte for byte; both undone exactly", async () => {
    const { p1, rows, before } = await get();
    const b = computeResetBreakEdits(p1);
    const rowsB = manualEntriesForEdits(p1, b.edits, { op: "reset-sequence-breaks" });
    const p2 = applyEdits(p1, b.edits);
    const s2 = seqOf(p2), o = ours(s2);
    expect(storedText(s2)).toBe(renderFormattedWords(o));
    // the alignment: ours entry for entry, times to the microsecond (the roll-up's clock; a word
    // kept from the stored text keeps the track's own float time, 221.62099999999998 for 221.621)
    const us = (ws: { startTime: number; endTime: number }[]) => JSON.stringify(ws.map((w) => ({ ...w, startTime: Math.round(w.startTime * 1e6) / 1e6, endTime: Math.round(w.endTime * 1e6) / 1e6 })));
    expect(us(s2.mediaRef.voiceover!.metadata!.alignment!)).toBe(us(wordsToAlignment(o)));
    undoBoth(p2, [...rows, ...rowsB], before);
  });

  it("a time range resets only the stretches starting inside it", async () => {
    const { p0, edits } = await get();
    const all = edits[0].stretches;
    const t = (st: (typeof all)[number]) => Math.min(...[...st.from, ...st.to].map((e) => e.align.startTime));
    const mid = t(all[Math.floor(all.length / 2)]);
    const part = computeResetWordEdits(p0, { range: [0, mid] }).edits[0]?.stretches ?? [];
    expect(part.length).toBe(all.filter((st) => t(st) < mid).length);
  });

  it("refuses a stretch whose stored words changed since, naming them, and writes nothing", async () => {
    const { p0, edits } = await get();
    const st = edits[0].stretches[0];
    const stale = { ...edits[0], stretches: [{ ...st, from: st.to.length ? st.to : [{ ...st.from[0], formatted: "zzz" }] }] };
    expect(() => applyEdits(p0, [stale])).toThrow(/setSequenceWords: not reset.*expected "/);
  });
});
