/**
 * undo-harness.ts — writes made at random on a document, recorded as each front end records them, and
 * taken back: what test/undo-exact.test.ts and test/undo-exact-episode.test.ts hold every one of them to.
 *
 * A write is one the editor or a command makes, through its own builder, at a place picked by the
 * seed: a word's edges, a clip's, a silence's, or anywhere at all in a clip. Each is planned on the
 * document the ones before it left, so later ones cut pieces, run into silences and reach the joins of
 * earlier ones.
 */
import { findComp } from "../lib/comp-edits.js";
import { joinBeside, pauseEdits } from "../lib/comp-pause.js";
import { expect } from "vitest";
import { asComp, asRef, asSeq, asTrack, plus, type RefT } from "../lib/clock-types.js";
import { pieceOf } from "../lib/clip-piece.js";
import { compPlaces, trackPlaces } from "../lib/coordinate-clock.js";
import { computeEditorRevert } from "../lib/fst/editor-revert.js";
import { MIN_TRIM_DUR, buildCompCutBatchEdits, buildCompRangeDeleteEdits, buildFstEdits, buildTrackRedactBatchEdits, buildTrackRedactRangeEdits, type FstEdit } from "../lib/fst/edits.js";
import { splitSpot } from "../lib/fst/space-edits.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { reversingRow } from "../lib/fst/recorded-row.js";
import { liveActions, newestRedoable, newestUndoable, type ActionEntry } from "../lib/fst/resolved.js";
import { undoRows } from "../lib/fst/undo-rows.js";
import { rowsForWrite } from "../lib/fst/write-record.js";
import { FIXTURES, clipsOf } from "./edit-table-fixtures.js";
import { mulberry32 } from "./seeded-rng.js";
import { trackById } from "../lib/id-types.js";
import { isSpacer, spacerSpec } from "../lib/spacer.js";
import { rebuildsForTracks } from "../lib/track-sequences.js";
import { anchoredTauIds, contiguousRuns } from "../lib/merge-contiguous-edits.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { Edit } from "../lib/store/types.js";
import { isAudioTau, type AudioTau, type DescriptDocument, type ResolvedProject, type Tau } from "../lib/types.js";
import { listMarkers, setMarkerTextEdits } from "../lib/markers.js";

/** The document's bytes, but for the one flag every edit clears: `isAlignmentValid`,
 *  which tells the app to pair its texts with the audio again when it opens the project. */
export const bytes = (p: ResolvedProject): string => JSON.stringify({ ...p.doc, validity: { ...p.doc.validity, isAlignmentValid: undefined } });
/** THE SAME DOCUMENT, which an undo owes: the same bytes, but for that flag. Null when it is; else where the
 *  two part. */
export function parting(was: ResolvedProject, now: ResolvedProject): string | null {
  const [a, b] = [bytes(was), bytes(now)];
  if (a === b) return null;
  let i = 0;
  while (a[i] === b[i]) i++;
  return `at ${i}:\n  was ${a.slice(Math.max(0, i - 160), i + 120)}\n  now ${b.slice(Math.max(0, i - 160), i + 120)}`;
}

/** What the composition plays and says, and what each track does: flush pieces of one recording are one. */
export function heard(p: ResolvedProject): string[] {
  return [clipsOf(p.doc), ...p.tracks.map((t) => t.scene.timeline.superTau.taus)].flatMap((taus) => {
    const runs: { on: string; from: number; to: number; said: string }[] = [];
    for (const { audioSegment: a, isBlocked, text } of taus) {
      if (!a) continue;
      const on = `${a.mediaRefId ?? "silence"}${isBlocked ? " struck" : ""}`, last = runs.at(-1), from = a.mediaRefId ? a.offset : 0;
      if (last?.on === on && (!a.mediaRefId || Math.abs(last.to - from) < 1e-6)) [last.to, last.said] = [last.to + a.duration, last.said + text.string];
      else runs.push({ on, from, to: from + a.duration, said: text.string });
    }
    return runs.map((r) => `${r.on} ${r.from.toFixed(3)}-${r.to.toFixed(3)} ${r.said.replace(/\s+/g, " ").trim()}`);
  });
}

/** `plain`, whose composition goes on to play its second clip and then its first one again. */
export function playsTwice(): DescriptDocument {
  const doc = FIXTURES.plain(), clips = clipsOf(doc);
  clips.push({ ...structuredClone(clips[1]), id: "cut-2-again" }, { ...structuredClone(clips[0]), id: "cut-1-again" });
  return doc;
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
    return buildTrackRedactBatchEdits(p, specs as unknown as Parameters<typeof buildTrackRedactBatchEdits>[1]).edits;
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
  "name headings": (p, rnd) => {
    const { composition: c } = compOf(p, rnd);
    const at = listMarkers(p, c.name!);
    return at.length ? setMarkerTextEdits(p, c.name!, at.map((m) => ({ id: m.id, text: `${m.text} ${Math.floor(rnd() * 1e6)}` }))) : null;
  },
  // silence where two clips meet; beside one that is there, it is refused
  pause: onClip((p, comp, t, rnd) => {
    const rc = findComp(p, comp);
    return pauseEdits(rc, joinBeside(p, rc, t, rnd() < 0.5 ? "before" : "after"), 0.1 + rnd());
  }),
  // a space made another length, or taken out; and a clip split at a quiet of it, with room between or without
  space: (p, rnd) => {
    const { composition: c } = compOf(p, rnd);
    const gaps = c.timeline.superTau.taus.filter((t) => t.audioSegment && !t.audioSegment.mediaRefId);
    return gaps.length > 0 ? op(p, { op: "space", comp: c.name!, at: { gap: pick(rnd, gaps).id }, seconds: rnd() < 0.3 ? 0 : rnd() * 3 }) : null;
  },
  split: onClip((p, comp, t, rnd) => {
    const { offset, duration } = t.audioSegment, at = splitSpot(p, comp, t.id, plus(offset, duration * rnd()));
    return typeof at === "number" ? op(p, { op: "split", comp, tauId: t.id, toSrcTime: at, ...(rnd() < 0.5 ? { space: 0.5 } : {}) }) : null;
  }),
  "remove clips": onClip((p, comp, t) => op(p, { op: "remove-taus", comp, tauIds: [t.id] })),
  // …and all that stood on them
  "remove every clip": onClip((p, comp) => op(p, { op: "remove-taus", comp, tauIds: p.compositions.find((c) => c.composition.name === comp)!.composition.timeline.superTau.taus.map((t) => t.id) })),
  merge: (p, rnd) => {
    const { composition: c } = compOf(p, rnd);
    const { runs } = contiguousRuns(c.timeline.superTau.taus, anchoredTauIds(c.timeline));
    return runs.length > 0 ? op(p, { op: "merge", comp: c.name, headTauId: pick(rnd, runs).tauIds[0] }) : null;
  },
  // apply-strikes: part of a clip kept, muted. Its pieces are runs of words, so none is a hair long.
  strike: onClip((p, _comp, t, rnd) => {
    const s = !t.isBlocked && clipSpan(p, t, rnd);
    if (!s) return null;
    const { offset, duration } = t.audioSegment;
    const piece = (from: RefT, to: number, isBlocked: boolean) => (to - from > 1e-9 ? [pieceOf(t.audioSegment, from, to - from, { ...t, isBlocked })] : []);
    if (s.s0 - offset < MIN_TRIM_DUR) s.s0 = offset;
    if (offset + duration - s.s1 < MIN_TRIM_DUR) s.s1 = plus(offset, duration);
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

/** A space at a join of each composition that has one: something to make longer, or take out. */
export const spaced = (p: ResolvedProject): ResolvedProject =>
  applyEdits(p, p.compositions.flatMap(({ composition: c }) => {
    const rc = findComp(p, c.name!), t = rc.taus.filter(isAudioTau).slice(1).find((x) => { try { return joinBeside(p, rc, x, "before"); } catch { return false; } });
    return t ? pauseEdits(rc, joinBeside(p, rc, t, "before"), 0.5) : [];
  }));

/** The document as a batch leaves it: any batch gives every composition a first card. */
export const settled = (p: ResolvedProject): ResolvedProject => applyEdits(p, []);

// ─── histories ──────────────────────────────────────────────────────────────

export interface Step { kind: WriteKind; edits: Edit[]; p: ResolvedProject; rows: ActionEntry[] }
/** How a front end records a write: the editor one row, a command one for each stretch it took away. */
export type By = "editor" | "command";
const AT = "2026-01-01T00:00:00.000Z";
/** The rows of a write. No command splits a clip: the editor's record holds the document's parts. */
export const recorded = (by: By, kind: string, pre: ResolvedProject, edits: Edit[], after: ResolvedProject): ActionEntry[] =>
  by === "command" && kind !== "split" ? manualEntriesForEdits(pre, edits, { op: kind }) : rowsForWrite({ op: kind as never, at: AT, pre, edits, after, maker: "editor" });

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
  log.push({ ...reversingRow(row, { pre: p, edits: plan.laneEdits, after }, { at: AT, via: key }), maker: "editor" });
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
/** Those a history is made of: a composition with no clips has nothing for the next write. */
const PILED = KINDS.filter((k) => k !== "remove every clip");
const only = process.env.UNDO_CASE;
/** A failure no row's record can prevent, by the message it gives. */
const KNOWN = [
  /track ".*" no longer in the project/, // silenced whole: the project's scenes name a recording by its clips
];

/** What the step says it did, for a failure that can be read. */
const said = (s: Step) => `${s.kind} ${JSON.stringify(s.edits.map((e) => (e.type === "replaceTau" ? [e.tauId.slice(0, 13), ...e.newTaus.map((t) => `${t.mediaRefId ?? "gap"}@${t.offset}+${t.duration}${t.isBlocked ? " muted" : ""}`)] : e.type)))}`;
function same(was: ResolvedProject, now: ResolvedProject, what: string, steps: Step[]) {
  const d = parting(was, now);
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
      same(p, undone, `undo of ${what}`, [s]);
      same(s.p, revert(undone, log.slice(s.rows.length), log), `redo of ${what}`, [s]);
      return;
    }
    const undone = press(s.p, log, "undo");
    same(p, undone, `undo of ${what}`, [s]);
    const redone = press(undone, log, "redo");
    same(s.p, redone, `redo of ${what}`, [s]);
    same(p, press(redone, log, "undo"), `undo of the redo of ${what}`, [s]);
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
    const s = write(at[at.length - 1], PILED[Math.floor(rnd() * PILED.length)], rnd, "editor");
    if (!s) continue;
    steps.push(s);
    at.push(s.p);
    log.push(...s.rows);
  }
  let q = at[at.length - 1];
  try {
    for (let i = steps.length - 1; i >= 0; i--) same(at[i], (q = press(q, log, "undo")), `${name}: undo of ${steps[i].kind}`, steps);
    for (let i = 0; i < steps.length; i++) same(at[i + 1], (q = press(q, log, "redo")), `${name}: redo of ${steps[i].kind}`, steps);
  } catch (e) {
    const why = (e as Error).message;
    if (!KNOWN.some((k) => k.test(why))) expect.fail(`${name}: ${why}\n${steps.map(said).join("\n")}`);
  }
}
