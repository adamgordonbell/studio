/**
 * editor-undo-exact.test.ts — the editor's undo (⌘Z / ⌘⇧Z / ↩) of a track silence leaves the
 * tracks exactly as they were: the same clips, the same text, the same durations to the bit.
 *
 * The command line's undo got this first (revert-exact.test.ts). The editor's undo applies
 * `computeEditorRevert` (lib/fst/editor-revert.ts) and records its row from the plan's
 * `laneEdits`, which is what `step` below does, the way cli/fst-serve.ts's /undo, /redo and
 * /revert handlers do it: pick the row from the log, apply the plan in one batch, append the
 * reverting row.
 */
import { describe, it, expect } from "vitest";
import { trackClips } from "./exact-fixtures.js";
import { EPISODES } from "./ui-edit-slice.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { buildFstEdits, buildTrackRedactRangeEdits } from "../lib/fst/edits.js";
import { attachSourceAnchors, computeAppliedLanes } from "../lib/fst/action-log.js";
import { buildActionRow, newestRedoable, newestUndoable, type ActionEntry } from "../lib/fst/resolved.js";
import { computeEditorRevert } from "../lib/fst/editor-revert.js";
import { computeRevert } from "../lib/fst/revert.js";
import { asSeq, asTrack } from "../lib/clock-types.js";
import type { Edit } from "../lib/store/types.js";
import type { ResolvedProject } from "../lib/types.js";

const clips = trackClips;
const seqText = (p: ResolvedProject) => p.sequences.map((s) => s.formattedWords.map((w) => w.formatted + w.trailing).join(""));

/** A forward write, recorded as fst-serve records a manual one: one row, every lane. */
function write(p: ResolvedProject, log: ActionEntry[], edits: Edit[], op: string): ResolvedProject {
  const lanes = computeAppliedLanes(p, edits);
  attachSourceAnchors(p, lanes);
  log.push(buildActionRow({ op, at: new Date().toISOString(), lanes }, null));
  return applyEdits(p, edits, { share: true });
}

/** ⌘Z, ⌘⇧Z or ↩ on a row, as fst-serve does it. */
function step(p: ResolvedProject, log: ActionEntry[], how: "undo" | "redo" | ActionEntry): ResolvedProject {
  const target = how === "undo" ? newestUndoable(log) : how === "redo" ? newestRedoable(log) : how;
  expect(target).toBeDefined();
  const plan = computeEditorRevert(p, target!, log);
  if (!plan.ok) throw new Error(plan.reason);
  const next = applyEdits(p, plan.edits, { share: true });
  const lanes = computeAppliedLanes(p, plan.laneEdits);
  attachSourceAnchors(p, lanes);
  log.push(
    buildActionRow({ op: `revert:${target!.op}`, at: new Date().toISOString(), lanes }, null, {
      reverts: target!.id,
      ...(typeof how === "string" ? { via: how } : {}),
    }),
  );
  return next;
}

/** A sequence-time stretch inside one clip of track `ti`, the shape of a drag on its lane:
 *  the k-th long clip with words in it (a wordless clip's blank text " " comes back as "\n"), the words between 30% and 45% of it. */
function dragInClip(p: ResolvedProject, ti: number, k: number, from = 0.3, to = 0.45) {
  const track = p.tracks[ti];
  let pos = 0;
  const long: { s: number; e: number }[] = [];
  for (const t of track.scene.timeline.superTau.taus) {
    const a = t.audioSegment;
    const d = (a?.duration ?? 0) / (a?.speed || 1);
    if (a?.mediaRefId && d > 8 && t.text.string.trim()) long.push({ s: pos, e: pos + d });
    pos += d;
  }
  const c = long[k];
  expect(c).toBeDefined();
  return { trackMediaRefId: track.mediaRef.id, s0: asSeq(c.s + (c.e - c.s) * from), s1: asSeq(c.s + (c.e - c.s) * to) };
}

/** A redact (the editor's one-clip redact, in recording time) whose start lands INSIDE a word:
 *  on a 0.1 s grid point of its clip between the word's start and its middle, so the word is
 *  silenced (most of it lies inside) though it starts a hair before the cut, as a drag can
 *  leave it. The silence ends after the word two on, mid-sentence; with `breakAfter`,
 *  at a word that ends a paragraph inside the clip. The drags above all start in a gap. */
function straddlingRedact(p: ResolvedProject, breakAfter: boolean) {
  for (const track of p.tracks) {
    for (const tau of track.scene.timeline.superTau.taus) {
      const a = tau.audioSegment;
      if (!a?.mediaRefId) continue;
      const lo = a.offset;
      const ws = track.formattedWords.filter((w) => w.startTime >= lo && w.endTime <= lo + a.duration);
      for (let i = 1; i + 3 < ws.length; i++) {
        const w = ws[i];
        const last = ws[i + 2];
        const g = lo + Math.ceil((w.startTime - lo) * 10 + 1e-6) / 10;
        if (!(g > w.startTime + 0.005 && g < (w.startTime + w.endTime) / 2 - 0.005 && ws[i - 1].endTime < g)) continue;
        if (ws[i].trailing !== " " || ws[i + 1].trailing !== " " || last.trailing.includes("\n") !== breakAfter) continue;
        if (ws[i + 3].startTime <= last.endTime) continue;
        return { trackMediaRefId: track.mediaRef.id, s0: g, s1: last.endTime, first: w, last, clipText: tau.text.string };
      }
    }
  }
  throw new Error("no such word in the fixture");
}

describe.each(EPISODES)("on %s", (_, on) => {
  /** The roll-up's own reading of the fixture's tracks, so the claims are about the undo; loaded
   *  once for the worker. */
  const start = on.rolledUp;

  /** The silence four cases start from (track 0, its third long clip), written once; each case
   *  gets its own log holding its own copy of the row. */
  let first: { p1: ResolvedProject; row: ActionEntry } | undefined;
  function firstSilence(log: ActionEntry[]): { p0: ResolvedProject; p1: ResolvedProject } {
    const p0 = start();
    if (!first) {
      const l: ActionEntry[] = [];
      first = { p1: write(p0, l, buildTrackRedactRangeEdits(p0, dragInClip(p0, 0, 2)).edits, "silence-range"), row: l[0] };
    }
    log.push(structuredClone(first.row));
    return { p0, p1: first.p1 };
  }

  describe("the editor's undo of a track silence is exact", () => {
    it("silence then ⌘Z: tracks strictly equal (ids, offsets, durations to the bit, text) and the same sequence text", () => {
      const log: ActionEntry[] = [];
      const { p0, p1 } = firstSilence(log);
      expect(clips(p1)).not.toEqual(clips(p0));
      const p2 = step(p1, log, "undo");
      expect(clips(p2)).toStrictEqual(clips(p0));
      expect(seqText(p2)).toStrictEqual(seqText(p0));
    }, 120_000);

    on.sliceOnly("the plain computeRevert plan leaves the clip split (what the join is for)", () => {
      const log: ActionEntry[] = [];
      const { p0, p1 } = firstSilence(log);
      const plain = computeRevert(p1, newestUndoable(log)!);
      expect(plain.ok).toBe(true);
      if (!plain.ok) return;
      const split = applyEdits(p1, plain.edits, { share: true });
      expect(clips(split)[0].length).toBeGreaterThan(clips(p0)[0].length);
    }, 120_000);

    it("⌘Z ⌘⇧Z ⌘Z: the redo is the silence again, the second undo exact again", () => {
      const p0 = start();
      const log: ActionEntry[] = [];
      const p1 = write(p0, log, buildTrackRedactRangeEdits(p0, dragInClip(p0, 1, 1)).edits, "silence-range");
      const p2 = step(p1, log, "undo");
      expect(clips(p2)).toStrictEqual(clips(p0));
      const p3 = step(p2, log, "redo");
      expect(clips(p3)).toStrictEqual(clips(p1));
      expect(seqText(p3)).toStrictEqual(seqText(p1));
      const p4 = step(p3, log, "undo");
      expect(clips(p4)).toStrictEqual(clips(p0));
      expect(seqText(p4)).toStrictEqual(seqText(p0));
      // and once more round, to be sure the redo's row carries what the next undo needs
      const p5 = step(p4, log, "redo");
      expect(clips(p5)).toStrictEqual(clips(p1));
      expect(clips(step(p5, log, "undo"))).toStrictEqual(clips(p0));
    }, 120_000);

    on.sliceOnly("↩ on an earlier silence while a later one splits the same clip: handled, and undoing both is exact", () => {
      const p0 = start();
      const log: ActionEntry[] = [];
      const p1 = write(p0, log, buildTrackRedactRangeEdits(p0, dragInClip(p0, 0, 3, 0.2, 0.3)).edits, "silence-range");
      const first = log[0];
      // the later silence lands in the right-hand piece the first one left
      const p2 = write(p1, log, buildTrackRedactRangeEdits(p1, dragInClip(p0, 0, 3, 0.6, 0.7)).edits, "silence-range");
      const later = log[1];
      // undo the EARLIER row: the later row's silence stays, the clip is joined up to it
      const p3 = step(p2, log, first);
      expect(clips(p3)[0].length).toBe(clips(p2)[0].length - 2);
      // the later row still undoes (it finds its silence by recording time, not by piece id)…
      const p4 = step(p3, log, later);
      // …and with both undone the track is the original, to the bit: the join of the last undo
      // reaches the whole clip the FIRST row recorded, and gives it that row's duration back
      expect(clips(p4)).toStrictEqual(clips(p0));
      expect(seqText(p4)).toStrictEqual(seqText(p0));
    }, 120_000);

    on.sliceOnly("a piece another live row names by id is left split, and that row still applies", () => {
      const log: ActionEntry[] = [];
      const { p0, p1 } = firstSilence(log);
      const silenced = log[0];
      // a later live row whose stored inverse addresses the left piece by id (the shape a
      // contiguous-merge row stores): joining would delete or rewrite what it names
      const left = p1.tracks[0].scene.timeline.superTau.taus.find((t) => {
        const a = t.audioSegment;
        const host = silenced.applied!.find((l) => l.host)!.host!;
        return a?.mediaRefId && a.offset === host.offset;
      })!;
      const a = left.audioSegment!;
      const inverse: Edit[] = [
        { type: "replaceTau", tauId: left.id, newTaus: [{ mediaRefId: a.mediaRefId, offset: a.offset, duration: a.duration, gain: a.gain, speed: a.speed, text: left.text?.string ?? "" }] },
      ];
      log.push(buildActionRow({ op: "merge", at: new Date().toISOString() }, null, { inverse }));
      const p2 = step(p1, log, silenced);
      // the silence is undone (the spacer is gone) but the clip is not joined…
      const t2 = p2.tracks[0].scene.timeline.superTau.taus;
      expect(t2.filter((t) => !t.audioSegment?.mediaRefId).length).toBe(p0.tracks[0].scene.timeline.superTau.taus.filter((t) => !t.audioSegment?.mediaRefId).length);
      expect(t2.length).toBe(p0.tracks[0].scene.timeline.superTau.taus.length + 2);
      // …so the piece the other row names is still there, and its inverse still applies
      expect(t2.some((t) => t.id === left.id)).toBe(true);
      const rebuild: Edit = { type: "rebuildSequenceAlignment", sequenceMediaRefId: p2.sequences[0].mediaRef.id };
      expect(() => applyEdits(p2, [...inverse, rebuild], { share: true })).not.toThrow();
    }, 120_000);

    on.sliceOnly("a row with no track silence comes back as computeRevert made it", () => {
      const log: ActionEntry[] = [];
      const { p1 } = firstSilence(log);
      const p2 = step(p1, log, "undo");
      const redoRow = newestRedoable(log)!;
      const plain = computeRevert(p2, redoRow);
      const ed = computeEditorRevert(p2, redoRow, log);
      expect(ed).toStrictEqual(plain.ok ? { ok: true, edits: plain.edits, laneEdits: plain.edits } : plain);
    }, 120_000);
    it("a silence starting a hair inside a word: ⌘Z gives the clip its text back, no break where it was cut", () => {
      const p0 = start();
      const log: ActionEntry[] = [];
      const r = straddlingRedact(p0, false);
      expect(r.clipText).toContain(`${r.first.formatted} `); // the cut point is mid-sentence
      const p1 = write(p0, log, buildFstEdits(p0, { op: "redact", trackMediaRefId: r.trackMediaRefId as never, s0: asTrack(r.s0), s1: asTrack(r.s1) }), "redact");
      // the straddling word is the silence's: the row records it, as the split carved it out
      const lane = log[0].applied!.find((l) => l.kind === "silence")!;
      expect(lane.text![0].startsWith(`${r.first.formatted} `)).toBe(true);
      const p2 = step(p1, log, "undo");
      expect(clips(p2)).toStrictEqual(clips(p0));
      expect(seqText(p2)).toStrictEqual(seqText(p0));
    }, 120_000);

    on.sliceOnly("a row recorded without the straddling word (the old rule) still undoes without a break", () => {
      const p0 = start();
      const log: ActionEntry[] = [];
      const r = straddlingRedact(p0, false);
      const p1 = write(p0, log, buildFstEdits(p0, { op: "redact", trackMediaRefId: r.trackMediaRefId as never, s0: asTrack(r.s0), s1: asTrack(r.s1) }), "redact");
      const lane = log[0].applied!.find((l) => l.kind === "silence")!;
      lane.text = [lane.text![0].slice(`${r.first.formatted} `.length)];
      const p2 = step(p1, log, "undo");
      // the clips come back; the words the row did not record come back bare (no punctuation),
      // but no paragraph break is made up where the silence was
      const geometry = (p: ResolvedProject) => clips(p).map((t) => t.map((c) => c.slice(0, 4)));
      expect(geometry(p2)).toStrictEqual(geometry(p0));
      const breaks = (p: ResolvedProject) => clips(p).map((t) => t.map((c) => String(c[4]).split("\n").length));
      expect(breaks(p2)).toStrictEqual(breaks(p0));
    }, 120_000);

    on.sliceOnly("a real paragraph break at the end of the silenced words survives the undo", () => {
      const p0 = start();
      const log: ActionEntry[] = [];
      const r = straddlingRedact(p0, true);
      expect(r.clipText).toContain(`${r.last.formatted}\n`);
      const p1 = write(p0, log, buildFstEdits(p0, { op: "redact", trackMediaRefId: r.trackMediaRefId as never, s0: asTrack(r.s0), s1: asTrack(r.s1) }), "redact");
      const p2 = step(p1, log, "undo");
      expect(clips(p2)).toStrictEqual(clips(p0));
    }, 120_000);
  });

  describe("a silence narrower than half a word, inside it, then undone", () => {
    // Under it no piece holds half the word (before: 30%, the silence: 40%, after: 30%), so the
    // silence takes the word out of the transcript. The undo joins the pieces back into the clip,
    // which holds it whole: the word comes back, and the clip's text matches its alignment again.
    on.sliceOnly("gives the joined clip back the word, with the clips as they were and no text drift", async () => {
      const { runLint } = await import("../lib/lint/index.js");
      const { tauTextDriftRule } = await import("../lib/lint/rules/tau-text-drift.js");
      const drift = (p: ResolvedProject) => runLint(p.doc, [tauTextDriftRule], {}).issuesByRule.get("tau-text-drift")?.length ?? 0;
      const p0 = start();
      const track = p0.tracks[0];
      const align = p0.mediaRefById.get(track.mediaRef.id)?.voiceover?.metadata?.alignment ?? [];
      // a word well inside one long clip of the track
      const clipsOf = track.scene.timeline.superTau.taus.flatMap((t) => (t.audioSegment?.mediaRefId && t.audioSegment.duration > 8 ? [[t.audioSegment.offset, t.audioSegment.offset + t.audioSegment.duration]] : []));
      const w = align.find((x) => x.endTime - x.startTime > 0.25 && clipsOf.some(([a, b]) => x.startTime > a + 1 && x.endTime < b - 1))!;
      expect(w, "a long word inside a clip").toBeDefined();
      const len = w.endTime - w.startTime;
      const log: ActionEntry[] = [];
      const s0 = w.startTime + 0.3 * len;
      const s1 = w.startTime + 0.7 * len;
      const p1 = write(p0, log, buildFstEdits(p0, { op: "redact", trackMediaRefId: track.mediaRef.id as never, s0: asTrack(s0), s1: asTrack(s1) }), "redact");
      expect(drift(p1)).toBe(drift(p0));
      const p2 = step(p1, log, "undo");
      expect(clips(p2).map((c) => c.map((x) => x.slice(0, 6)))).toStrictEqual(clips(p0).map((c) => c.map((x) => x.slice(0, 6))));
      expect(drift(p2), "the joined clip says the word again").toBe(drift(p0));
    }, 120_000);
  });
});
