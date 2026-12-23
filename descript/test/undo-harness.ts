/**
 * undo-harness.ts — writes made at random on a document, recorded as each front end records them, and
 * taken back: what test/undo-exact.test.ts and test/undo-exact-episode.test.ts hold every one of them to.
 *
 * A write is one the editor or a command makes, through its own builder, at a place picked by the
 * seed: a word's edges, a clip's, a silence's, or anywhere at all in a clip. Each is planned on the
 * document the ones before it left, so later ones cut pieces, run into silences and reach the joins of
 * earlier ones.
 */
import { isDeepStrictEqual } from "node:util";
import { expect } from "vitest";
import { asComp, asRef, asSeq, asTrack, plus, type RefT } from "../lib/clock-types.js";
import { pieceOf } from "../lib/clip-piece.js";
import { compPlaces, trackPlaces } from "../lib/coordinate-clock.js";
import { computeEditorRevert } from "../lib/fst/editor-revert.js";
import { buildCompCutBatchEdits, buildCompRangeDeleteEdits, buildFstEdits, buildTrackRedactBatchEdits, buildTrackRedactRangeEdits, type FstEdit } from "../lib/fst/edits.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { reversingRow } from "../lib/fst/recorded-row.js";
import { liveActions, newestRedoable, newestUndoable, type ActionEntry } from "../lib/fst/resolved.js";
import { undoRows } from "../lib/fst/undo-rows.js";
import { rowsForWrite } from "../lib/fst/write-record.js";
import { mulberry32 } from "./seeded-rng.js";
import { trackById } from "../lib/id-types.js";
import { anchoredComponents } from "../lib/store/anchors.js";
import { isSpacer, spacerSpec } from "../lib/spacer.js";
import { rebuildsForTracks } from "../lib/track-sequences.js";
import { anchoredTauIds, contiguousRuns } from "../lib/merge-contiguous-edits.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { AlignmentSourceEntry } from "../lib/store/alignment-source.js";
import type { Edit } from "../lib/store/types.js";
import { isAudioTau, type AudioTau, type ResolvedProject, type Tau } from "../lib/types.js";

/** The document's bytes, but for the one flag every edit clears: `isAlignmentValid`,
 *  which tells the app to pair its texts with the audio again when it opens the project. */
export const bytes = (p: ResolvedProject): string => JSON.stringify({ ...p.doc, validity: undefined });
/** The same, less what no row records and nothing shows: how many silences lie side by side once one was
 *  given back in part, their ids, the last bit of their length, and how many entries of one owner side by side say whose a stretch
 *  of the sequence is. */
export const bytesButGaps = (p: ResolvedProject): string => JSON.stringify({ ...p.doc, validity: undefined }, (key, v: unknown) => {
  if (key === "taus" && Array.isArray(v)) return silencesAsOne(v as Tau[]);
  if (key !== "alignmentSource" || !Array.isArray(v)) return v;
  return (v as AlignmentSourceEntry[]).filter((e, i, all) => i === 0 || e.tauId !== all[i - 1].tauId).map((e) => [Math.round(e.offset * 1e6), e.tauId]);
});
const silencesAsOne = (taus: Tau[]): unknown[] => taus.reduce<unknown[]>((out, t) => {
  const last = out.at(-1);
  if (!t.audioSegment || t.audioSegment.mediaRefId) out.push(t);
  else out.push({ silent: (last && typeof last === "object" && "silent" in last ? Number((out.pop() as { silent: number }).silent) : 0) + t.audioSegment.duration });
  return out;
}, []).map((t) => (t && typeof t === "object" && "silent" in t ? { silent: Math.round(Number(t.silent) * 1e6) } : t));
/** One of those with every object's keys in order: a clip the app wrote has them in an order of its own,
 *  which a clip we write again does not keep. No reader of the document sees it. */
export const byKey = (text: string): string => JSON.stringify(JSON.parse(text), (_, v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => (x < y ? -1 : 1))) : v));
/** Where two documents part, for a failure that can be read. */
export function parting(a: string, b: string): string | null {
  if (a === b) return null;
  let i = 0;
  while (a[i] === b[i]) i++;
  return `at ${i}:\n  was ${a.slice(Math.max(0, i - 160), i + 120)}\n  now ${b.slice(Math.max(0, i - 160), i + 120)}`;
}

// ─── writes ─────────────────────────────────────────────────────────────────

type Rnd = () => number;
/** Null: nothing of the kind can be done here. */
type Make = (p: ResolvedProject, rnd: Rnd) => Edit[] | null;
const pick = <T>(rnd: Rnd, xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];

/** A span of a clip: from one of its edges, a word's or anywhere, to another of those. */
function spanIn(t: AudioTau, words: readonly { startTime: number; endTime: number }[], rnd: Rnd, longest = 3): { s0: number; s1: number } | null {
  const lo = t.audioSegment.offset, hi = lo + t.audioSegment.duration;
  const from = lo + rnd() * (hi - lo);
  const near = words.filter((w) => w.endTime > from && w.startTime < from + longest && w.startTime >= lo && w.endTime <= hi);
  const edges = near.length > 0 ? [near[0].startTime, near[0].startTime + (near[0].endTime - near[0].startTime) * rnd()] : [];
  const s0 = pick(rnd, [from, ...edges, ...(rnd() < 0.3 ? [lo] : [])]);
  const ends = near.map((w) => w.endTime).filter((e) => e > s0);
  const s1 = Math.min(hi, pick(rnd, [s0 + 0.05 + rnd() * longest, ...ends, ...(hi - s0 < longest ? [hi] : [])]));
  return s1 - s0 > 0.03 ? { s0, s1 } : null;
}

const op = (p: ResolvedProject, edit: object): Edit[] => buildFstEdits(p, edit as FstEdit);
const compOf = (p: ResolvedProject, rnd: Rnd) => pick(rnd, p.compositions);
const played = (taus: readonly Tau[]): AudioTau[] => taus.filter((t): t is AudioTau => isAudioTau(t) && t.audioSegment.duration > 0.2);

function onTrack(make: (p: ResolvedProject, track: ResolvedProject["tracks"][number], rnd: Rnd) => Edit[] | null): Make {
  return (p, rnd) => make(p, pick(rnd, p.tracks), rnd);
}
function onClip(make: (p: ResolvedProject, comp: string, t: AudioTau, rnd: Rnd) => Edit[] | null): Make {
  return (p, rnd) => {
    const { composition: c } = compOf(p, rnd);
    const taus = played(c.timeline.superTau.taus);
    return taus.length > 0 ? make(p, c.name!, pick(rnd, taus), rnd) : null;
  };
}
const wordsOf = (p: ResolvedProject, ref: string) => p.sequenceWordsById.get(ref) ?? p.tracks.find((t) => t.mediaRef.id === ref)?.formattedWords ?? [];
const trackSpan = (track: ResolvedProject["tracks"][number], rnd: Rnd) => {
  const taus = played(track.scene.timeline.superTau.taus);
  const span = taus.length > 0 ? spanIn(pick(rnd, taus), track.formattedWords, rnd) : null;
  return span && { track: trackById(track.mediaRef.id), ...span };
};
const clipSpan = (p: ResolvedProject, t: AudioTau, rnd: Rnd, longest?: number) => {
  const s = spanIn(t, wordsOf(p, t.audioSegment.mediaRefId), rnd, longest);
  return s && { s0: asRef(s.s0), s1: asRef(s.s1) };
};

export const WRITES = {
  redact: onTrack((p, track, rnd) => {
    const s = trackSpan(track, rnd);
    return s && op(p, { op: "redact", clock: "track", ...s });
  }),
  "redact a batch": (p, rnd) => {
    const n = 2 + Math.floor(rnd() * 13);
    const specs = Array.from({ length: n }, () => trackSpan(pick(rnd, p.tracks), rnd)).filter((s) => s !== null);
    return buildTrackRedactBatchEdits(p, specs as Parameters<typeof buildTrackRedactBatchEdits>[1]).edits;
  },
  // across clips, silences and all
  "silence a range": onTrack((p, track, rnd) => {
    const end = trackPlaces(track.scene.timeline.superTau.taus).at(-1)!.end;
    const s0 = rnd() * (end - 6);
    return buildTrackRedactRangeEdits(p, { track: trackById(track.mediaRef.id), s0: asSeq(s0), s1: asSeq(s0 + 0.5 + rnd() * 5) }).edits;
  }),
  // a silence as long as the recording under it, given back whole or from one of its edges
  restore: onTrack((p, track, rnd) => {
    const at = trackPlaces(track.scene.timeline.superTau.taus).filter(({ tau }, i, all) => {
      const [l, r] = [all[i - 1]?.tau.audioSegment, all[i + 1]?.tau.audioSegment];
      const gap = tau.audioSegment;
      return gap && isSpacer(gap) && l?.mediaRefId && r?.mediaRefId && Math.abs(r.offset - l.offset - l.duration - gap.duration) < 1e-6;
    });
    if (at.length === 0) return null;
    const { start, end } = pick(rnd, at);
    const len = rnd() < 0.5 ? end - start : (end - start) * rnd();
    const [s0, s1] = rnd() < 0.5 ? [start, start + len] : [end - len, end];
    return op(p, { op: "restore", track: trackById(track.mediaRef.id), s0, s1 });
  }),
  cut: onClip((p, comp, t, rnd) => {
    const s = clipSpan(p, t, rnd);
    return s && op(p, { op: "cut", comp, tauId: t.id, refId: t.audioSegment.mediaRefId, ...s });
  }),
  "cut a batch": onClip((p, comp, t, rnd) => {
    const taus = played(p.compositions.find((c) => c.composition.name === comp)!.composition.timeline.superTau.taus).filter((x) => x.audioSegment.mediaRefId === t.audioSegment.mediaRefId);
    const spans = Array.from({ length: 3 }, () => clipSpan(p, pick(rnd, taus), rnd, 1)).filter((s) => s !== null);
    return buildCompCutBatchEdits(p, comp, spans, t.audioSegment.mediaRefId).edits;
  }),
  trim: onClip((p, comp, t, rnd) => {
    const s = clipSpan(p, t, rnd);
    const to = s && pick(rnd, [s.s0, s.s1]);
    const { offset, duration } = t.audioSegment;
    if (to === null || to - offset < 0.03 || offset + duration - to < 0.03) return null; // the clip as it is
    return op(p, { op: "trim", comp, tauId: t.id, edge: rnd() < 0.5 ? "start" : "end", toSrcTime: to });
  }),
  "trim outward": onClip((p, comp, t, rnd) => {
    const { offset, duration } = t.audioSegment;
    const by = 0.1 + rnd();
    const end = rnd() < 0.5;
    if (!end && offset - by < 0) return null;
    return op(p, { op: "trim", comp, tauId: t.id, edge: end ? "end" : "start", toSrcTime: end ? offset + duration + by : offset - by });
  }),
  "delete a range": (p, rnd) => {
    const { composition: c } = compOf(p, rnd);
    const end = compPlaces(c.timeline.superTau.taus).at(-1)?.end ?? 0;
    const t0 = rnd() * end;
    return buildCompRangeDeleteEdits(p, { comp: c.name!, t0: asComp(t0), t1: asComp(Math.min(end, t0 + 0.1 + rnd() * 6)) });
  },
  "remove clips": onClip((p, comp, t) => op(p, { op: "remove-taus", comp, tauIds: [t.id] })),
  merge: (p, rnd) => {
    const { composition: c } = compOf(p, rnd);
    const { runs } = contiguousRuns(c.timeline.superTau.taus, anchoredTauIds(c.timeline));
    return runs.length > 0 ? op(p, { op: "merge", comp: c.name, headTauId: pick(rnd, runs).tauIds[0] }) : null;
  },
  // apply-strikes: part of a clip kept, muted
  strike: onClip((p, _comp, t, rnd) => {
    const s = !t.isBlocked && clipSpan(p, t, rnd);
    if (!s) return null;
    const { offset, duration } = t.audioSegment;
    const piece = (from: RefT, to: number, isBlocked: boolean) => (to - from > 1e-9 ? [pieceOf(t.audioSegment, from, to - from, { ...t, isBlocked })] : []);
    return [{ type: "replaceTau", tauId: t.id, newTaus: [...piece(offset, s.s0, false), ...piece(s.s0, s.s1, true), ...piece(s.s1, offset + duration, false)] }];
  }),
} satisfies Record<string, Make>;
export type WriteKind = keyof typeof WRITES;

/** Every clip of the compositions in two, flush: something to merge. */
export function halved(p: ResolvedProject): ResolvedProject {
  return applyEdits(p, p.compositions.flatMap(({ composition: c }) => played(c.timeline.superTau.taus).map((t): Edit => {
    const { offset, duration } = t.audioSegment, half = duration * 0.45; // through no middle of a word
    return { type: "replaceTau", tauId: t.id, newTaus: [pieceOf(t.audioSegment, offset, half, t), pieceOf(t.audioSegment, plus(offset, half), duration - half, t)] };
  })));
}

/** Every track with some of it silenced: something to give back. */
export const silenced = (p: ResolvedProject): ResolvedProject =>
  applyEdits(p, buildTrackRedactBatchEdits(p, p.tracks.flatMap((t) => [2, 8, 14].map((s) => ({ track: trackById(t.mediaRef.id), s0: asTrack(s), s1: asTrack(s + 1.43) })))).edits);

/** The first track with a short clip between two silences, which are together as long as what the
 *  recording has between the clips around them, and neither as long as its own part of it: the app
 *  leaves such, having cut time out of the recording. */
export function uneven(p: ResolvedProject): ResolvedProject {
  const { scene } = p.tracks[0], t = played(scene.timeline.superTau.taus)[0], a = t.audioSegment;
  const piece = (from: number, to: number) => pieceOf(a, plus(a.offset, from), to - from, t);
    return applyEdits(p, [
    { type: "replaceTau", tauId: t.id, newTaus: [piece(0, 4), spacerSpec(1.7), piece(5.1, 6), spacerSpec(0.2), piece(6.8, a.duration)] },
    ...rebuildsForTracks(p, new Set([p.tracks[0].mediaRef.id])),
  ]);
}

/** The document as a batch leaves it: any batch puts a caret that stands inside a word, or right after
 *  a clip's last one, at the word's start, and gives every composition a first card. */
export function settled(p: ResolvedProject): ResolvedProject {
  const anchors = p.compositions.flatMap(({ composition: c }) => {
    const at = anchoredComponents(c.timeline).flatMap((x) => {
      const text = c.timeline.superTau.taus.find((t) => t.id === x.tauAnchor.tauId)?.text.string ?? "";
      const start = text.slice(0, x.tauAnchor.location + 1).search(/\S*\s?$/);
      return text && start !== x.tauAnchor.location ? [{ markerId: x.id, tauId: x.tauAnchor.tauId, location: Math.max(0, start) }] : [];
    });
    return at.length > 0 ? [{ type: "setMarkerAnchors" as const, compositionId: c.id, anchors: at }] : [];
  });
  return applyEdits(p, anchors);
}

// ─── histories ──────────────────────────────────────────────────────────────

export interface Step { kind: WriteKind; edits: Edit[]; p: ResolvedProject; rows: ActionEntry[] }
/** How a front end records a write: the editor one row, a command one for each stretch it took away. */
export type By = "editor" | "command";
const AT = "2026-01-01T00:00:00.000Z";
/** The rows of a write. */
export const recorded = (by: By, kind: string, pre: ResolvedProject, edits: Edit[], after: ResolvedProject): ActionEntry[] =>
  by === "command" ? manualEntriesForEdits(pre, edits, { op: kind }) : rowsForWrite({ op: kind as never, at: AT, pre, edits, after });

/** Write `kind` on `p` where `rnd` says, trying elsewhere when it cannot be done there. */
export function write(p: ResolvedProject, kind: WriteKind, rnd: Rnd, by: By): Step | null {
  for (let i = 0; i < 12; i++) {
    let edits: Edit[] | null;
    try {
      edits = (WRITES[kind] as Make)(p, rnd);
    } catch {
      continue; // the builder refuses the place
    }
    if (!edits || edits.length === 0) continue;
    const after = applyEdits(p, edits, { share: true });
    return { kind, edits, p: after, rows: recorded(by, kind, p, edits, after) };
  }
  return null;
}

/** ⌘Z or ⌘⇧Z, as the editor's server does it: the row the log picks, its plan, its own row. */
export function press(p: ResolvedProject, log: ActionEntry[], key: "undo" | "redo"): ResolvedProject {
  const row = key === "undo" ? newestUndoable(log) : newestRedoable(log);
  if (!row) throw new Error(`nothing to ${key}`);
  const plan = computeEditorRevert(p, row, log);
  if (!plan.ok) throw new Error(plan.reason);
  const after = applyEdits(p, plan.edits, { share: true });
  log.push(reversingRow(row, { pre: p, edits: plan.laneEdits, after }, { at: AT, via: key }));
  return after;
}

/** `descript revert`: the rows undone together. */
export function revert(p: ResolvedProject, rows: ActionEntry[], log: ActionEntry[]): ResolvedProject {
  const u = undoRows(p, rows, { live: new Set(liveActions(log).map((r) => r.id)), log });
  expect(u.refused.map((r) => `${r.row.op}: ${r.why}`)).toEqual([]);
  log.push(...u.done.map((d) => d.entry));
  return u.project;
}

// ─── the law ────────────────────────────────────────────────────────────────

export const KINDS = Object.keys(WRITES) as WriteKind[];
const only = process.env.UNDO_CASE;
/** A failure no row's record can prevent, by the message it gives. */
const KNOWN = [
  /track ".*" no longer in the project/, // silenced whole: the project's scenes name a recording by its clips
];

/** What the step says it did, for a failure that can be read. */
const said = (s: Step) => `${s.kind} ${JSON.stringify(s.edits.map((e) => (e.type === "replaceTau" ? [e.tauId.slice(0, 13), ...e.newTaus.map((t) => `${t.mediaRefId ?? "gap"}@${t.offset}+${t.duration}${t.isBlocked ? " muted" : ""}`)] : e.type)))}`;
function same(was: ResolvedProject, now: ResolvedProject, what: string, steps: Step[], as = bytes) {
  const [a, b] = [as(was), as(now)];
  if (a === b || isDeepStrictEqual(JSON.parse(a), JSON.parse(b))) return;
  const d = parting(byKey(a), byKey(b));
  if (d) expect.fail(`${what}\n${steps.map(said).join("\n")}\n${d}`);
}

/** One write, taken back. Said false when nothing of the kind can be done. */
export function one(p: ResolvedProject, kind: WriteKind, seed: number, by: By): boolean {
  const s = write(p, kind, mulberry32(seed), by);
  if (s) backAndOn(p, s, by, `${kind}, seed ${seed}, ${by}`);
  return s !== null;
}
export function backAndOn(p: ResolvedProject, s: Step, by: By, what: string) {
  const log = [...s.rows];
  try {
    if (by === "command") {
      const undone = revert(s.p, s.rows, log);
      same(p, undone, `undo of ${what}`, [s], s.kind === "restore" ? bytesButGaps : bytes);
      same(s.p, revert(undone, log.slice(s.rows.length), log), `redo of ${what}`, [s], bytesButGaps);
      return;
    }
    const undone = press(s.p, log, "undo");
    same(p, undone, `undo of ${what}`, [s], s.kind === "restore" ? bytesButGaps : bytes);
    const redone = press(undone, log, "redo");
    same(s.p, redone, `redo of ${what}`, [s], bytesButGaps);
    same(p, press(redone, log, "undo"), `undo of the redo of ${what}`, [s], bytesButGaps);
  } catch (e) {
    const why = (e as Error).message;
    if (!KNOWN.some((k) => k.test(why))) expect.fail(`${what}: ${why}\n${said(s)}`);
  }
}

/** `length` writes piled up, all taken back, all done again. */
export function history(p: ResolvedProject, name: string, length: number) {
  if (only && only !== name) return;
  const rnd = mulberry32(Number(name.split(" ").at(-1)) * 104729);
  const steps: Step[] = [], at = [p], log: ActionEntry[] = [];
  for (let i = 0; i < length; i++) {
    const s = write(at[at.length - 1], KINDS[Math.floor(rnd() * KINDS.length)], rnd, "editor");
    if (!s) continue;
    steps.push(s);
    at.push(s.p);
    log.push(...s.rows);
  }
  let q = at[at.length - 1];
  try {
    for (let i = steps.length - 1; i >= 0; i--) same(at[i], (q = press(q, log, "undo")), `${name}: undo of ${steps[i].kind}`, steps, bytesButGaps);
    for (let i = 0; i < steps.length; i++) same(at[i + 1], (q = press(q, log, "redo")), `${name}: redo of ${steps[i].kind}`, steps, bytesButGaps);
  } catch (e) {
    const why = (e as Error).message;
    if (!KNOWN.some((k) => k.test(why))) expect.fail(`${name}: ${why}\n${steps.map(said).join("\n")}`);
  }
}
