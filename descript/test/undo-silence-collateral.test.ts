/**
 * undo-silence-collateral: one ordinary track silence (the redact batch builder) on an episode
 * whose stored text the Descript app wrote, WITHOUT a full rebuild first, then undo.
 *
 * The silence's partial rebuild must change only what the silence touches: composition clips
 * whose words under their span changed, alignment entries around the removed word (each new
 * entry carrying its source word's flags, `attrs`/`tag`/`extra`), and the `alignmentSource`
 * runs around the removed word and in the split clip. The undo (the command line's and the
 * editor's) must then give the document back byte for byte.
 *
 * One field is left out of the comparison: `validity`. Every edit sets `isAlignmentValid` to
 * false on purpose so the app recomputes it (docs/validity-and-drift.md); an undo puts the
 * document back but must not claim validity for the app.
 *
 * The other exactness tests start from `ui-edit` after a full rebuild, which has already
 * rewritten the composition text, the flags and `alignmentSource` into our own form; on these
 * app-written fixtures a silence used to rewrite 1,726 composition clips (112) and hundreds of
 * `alignmentSource` entries far from the edit, and drop the restored word's flags.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import JSZip from "jszip";
import { resolveProject } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { buildTrackRedactBatchEdits } from "../lib/fst/edits.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { undoRows } from "../lib/fst/undo-rows.js";
import { computeEditorRevert } from "../lib/fst/editor-revert.js";
import { formattedWordsForTrack, remapToSequenceTime } from "../lib/resolve-formatted-words.js";
import type { DescriptDocument, ResolvedProject, Tau } from "../lib/types.js";
import type { TrackRefId } from "../lib/id-types.js";

const FIX = join(__dirname, "fixtures");
async function load(name: string): Promise<ResolvedProject> {
  if (name === "ui-edit") return resolveProject(JSON.parse(gunzipSync(readFileSync(join(FIX, "ui-edit/document.json.gz"))).toString("utf-8")));
  const rel = name === "120-full" ? "120/120-full.debackup" : `${name}/${name}.debackup`;
  const zip = await JSZip.loadAsync(readFileSync(join(FIX, rel)));
  return resolveProject(JSON.parse(await zip.file("document.json")!.async("string")));
}

/** The document as JSON, without `validity` (see the header). */
const docJson = (d: DescriptDocument) => JSON.stringify({ ...d, validity: undefined });
/** The first place two JSON documents differ, as a path and both values (undefined when equal). */
function firstDiff(a: string, b: string): string | undefined {
  if (a === b) return "none";
  const walk = (x: unknown, y: unknown, path: string): string | undefined => {
    if (JSON.stringify(x) === JSON.stringify(y)) return undefined;
    if (typeof x !== "object" || x === null || typeof y !== "object" || y === null) return `${path}: ${JSON.stringify(x)?.slice(0, 120)} vs ${JSON.stringify(y)?.slice(0, 120)}`;
    const xo = x as Record<string, unknown>, yo = y as Record<string, unknown>;
    const keys = [...new Set([...Object.keys(xo), ...Object.keys(yo)])];
    if (JSON.stringify(Object.keys(xo)) !== JSON.stringify(Object.keys(yo)) && !Array.isArray(x)) return `${path}: keys ${Object.keys(xo).join(",")} vs ${Object.keys(yo).join(",")}`;
    for (const k of keys) { const r = walk(xo[k], yo[k], `${path}.${k}`); if (r) return r; }
    return `${path}: differs`;
  };
  return walk(JSON.parse(a), JSON.parse(b), "doc");
}

type Entry = { offset: number; duration: number; sceneId: string; tauId: string };
const seqOf = (p: ResolvedProject, ref: string) => p.sequences.find((s) => s.mediaRef.id === ref)!;
const alignmentOf = (p: ResolvedProject, ref: string) => seqOf(p, ref).mediaRef.voiceover!.metadata!.alignment!;
const sourceOf = (p: ResolvedProject, ref: string) => (seqOf(p, ref).mediaRef.voiceover!.metadata!.alignmentSource ?? []) as Entry[];

/** A word in the middle of the episode on one track, inside a composition clip citing the
 *  sequence, away from the clip's edges. */
function pickWord(p: ResolvedProject) {
  const seq = p.sequences.find((s) => s.tracks.length > 0)!;
  const comps = p.compositions.flatMap((c) =>
    c.composition.timeline.superTau.taus.filter((t) => t.audioSegment?.mediaRefId === seq.mediaRef.id && !t.isBlocked && !t.isScriptClip && t.audioSegment.duration > 3),
  );
  const mid = (seq.mediaRef.audio?.duration ?? 0) / 2;
  let best: { d: number; ref: TrackRefId; s0: number; s1: number; seq0: number; seq1: number; taus: Tau[] } | undefined;
  for (const t of seq.tracks) {
    const taus = t.scene.timeline.superTau.taus;
    const tw = formattedWordsForTrack(taus, t.alignment);
    const ts = remapToSequenceTime(tw, taus);
    for (let i = 0; i < tw.length; i++) {
      const s = ts[i];
      if (s.bare.length < 4) continue;
      if (!comps.some((c) => c.audioSegment!.offset + 1 < s.startTime && c.audioSegment!.offset + c.audioSegment!.duration - 1 > s.endTime)) continue;
      const d = Math.abs(s.startTime - mid);
      if (!best || d < best.d) best = { d, ref: t.mediaRef.id as TrackRefId, s0: tw[i].startTime, s1: tw[i].endTime, seq0: s.startTime, seq1: s.endTime, taus };
    }
  }
  return { seq, w: best! };
}

const FIXTURES = ["112", "116", "ui-edit", "120-full"];

describe.each(FIXTURES)("one track silence on %s, no full rebuild first", (name) => {
  let run: Awaited<ReturnType<typeof setup>> | undefined;
  async function setup() {
    const p0 = applyEdits(await load(name), []); // any apply settles the composition's card boundary
    const before = docJson(p0.doc);
    const { seq, w } = pickWord(p0);
    const { edits, skipped } = buildTrackRedactBatchEdits(p0, [{ trackMediaRefId: w.ref, s0: w.s0, s1: w.s1 }]);
    expect(skipped).toEqual([]);
    const rows = manualEntriesForEdits(p0, edits, { op: "silence-fillers" });
    const p1 = applyEdits(p0, edits, { share: true });
    return { p0, before, seq, w, rows, p1, ref: seq.mediaRef.id };
  }
  const get = async () => (run ??= await setup());

  it("changes composition text only in clips whose words changed", async () => {
    const { p0, p1, ref } = await get();
    const w0 = seqOf(p0, ref).formattedWords, w1 = seqOf(p1, ref).formattedWords;
    const key = (x: { bare: string; formatted: string; trailing: string; startTime: number; endTime: number }) => `${x.bare}|${x.formatted}|${x.trailing}|${x.startTime.toFixed(6)}|${x.endTime.toFixed(6)}`;
    const k1 = new Set(w1.map(key)), k0 = new Set(w0.map(key));
    const changed = [...w0.filter((x) => !k1.has(key(x))), ...w1.filter((x) => !k0.has(key(x)))];
    expect(changed.length).toBeGreaterThan(0);
    const lo = Math.min(...changed.map((x) => x.startTime)), hi = Math.max(...changed.map((x) => x.endTime));
    let n = 0;
    p0.compositions.forEach((c, i) => c.composition.timeline.superTau.taus.forEach((t, j) => {
      const u = p1.compositions[i].composition.timeline.superTau.taus[j];
      if (u.text.string === t.text.string) return;
      n++;
      const a = t.audioSegment!;
      expect(a.mediaRefId === ref && a.offset < hi && a.offset + a.duration > lo, `clip ${t.id} changed outside the changed words`).toBe(true);
    }));
    expect(n).toBeGreaterThan(0);
    expect(n).toBeLessThanOrEqual(3);
  });

  it("keeps alignment entries and alignmentSource runs away from the silence as they were, flags included", async () => {
    const { p0, p1, ref, w } = await get();
    const pad = 5;
    const far = (a: number, b: number) => b < w.seq0 - pad || a > w.seq1 + pad;
    const a0 = alignmentOf(p0, ref).filter((x) => far(x.startTime, x.endTime));
    const a1 = alignmentOf(p1, ref).filter((x) => far(x.startTime, x.endTime));
    expect(firstDiff(JSON.stringify(a1), JSON.stringify(a0))).toBe("none");
    // the split clip's later words belong to a new clip id: those runs change, nothing else
    const seq = seqOf(p0, ref);
    const host = seq.tracks.flatMap((t) => t.scene.timeline.superTau.taus).find((t) => t.audioSegment && t.audioSegment.offset <= w.s0 && t.audioSegment.offset + t.audioSegment.duration >= w.s1)!;
    const keep = (e: Entry) => far(e.offset, e.offset + e.duration) && e.tauId !== host.id;
    const s1Keys = new Set(sourceOf(p1, ref).map((e) => JSON.stringify(e)));
    const lost = sourceOf(p0, ref).filter(keep).filter((e) => !s1Keys.has(JSON.stringify(e)));
    expect(lost.length, `lost runs, first: ${JSON.stringify(lost[0])}`).toBe(0);
  });

  it("the undo gives the document back byte for byte (command line and editor)", async () => {
    const { p1, rows, before } = await get();
    const cli = undoRows(p1, rows, { live: new Set(rows.map((r) => r.id)), log: rows });
    expect(cli.refused.map((r) => r.why)).toEqual([]);
    expect(firstDiff(docJson(cli.project.doc), before), "cli").toBe("none");

    const plan = computeEditorRevert(p1, rows[0], rows);
    if (!plan.ok) throw new Error(plan.reason);
    expect(firstDiff(docJson(applyEdits(p1, plan.edits).doc), before), "editor").toBe("none");
  });
});
