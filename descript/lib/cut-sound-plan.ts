/**
 * cut-sound-plan.ts — what to do about each "cut through a sound" row (tau-cut-sound), as a plan.
 *
 * The rule says what was sliced and offers the one-step fixes it could place (an edge move, a
 * spread, a mute, a seam close), and, since it now records them, why the others were refused
 * (`refused`). This turns a composition's rows into one decision each:
 *
 *   move-edge   the rule's own edge move: a trim that lands in quiet with no word gained or lost
 *   spread      the other speaker's sound leaves the cut (`problems resolve <id> --spread …`)
 *   mute        the other speaker's sound is silenced on their track (`--mute`)
 *   close-seam  the edge moves out to its neighbour; the ≤ 0.5 s between plays again
 *   draft       no move keeps the words: the cut is somewhere the speech does not stop. The
 *               options are word changes — keep the next word(s) up to the nearest real pause, or
 *               drop the fragment back to the one before — each with the pause that motivates
 *               it. Deciding between them is an editorial call (the draft's intent), not this
 *               module's; `descript cut-sound plan` prints them as draft-line changes. When the
 *               draft removed only a few words between this clip and its neighbour, putting them
 *               back (rejoin) joins the clips and the cut is gone.
 *   accept      nothing in reach: no pause within MAX_WORDS words either way
 *
 * `move-edge` and `close-seam` come with an `edit-comp` trim (`CompEditSpec`), so the mechanical
 * subset goes through `descript edit-comp` (its dry run and save gate) and nothing here writes.
 * A draft option carries the trim too, for reference; it changes the clip's text, so it belongs
 * in the draft (then `descript apply --restore`), not in a trim behind the draft's back.
 *
 * Pure: the rows, the resolved project, its clocks and each track's tiles in; the plan out.
 */

import type { ResolvedProject, ResolvedComposition } from "./types.js";
import type { TileLabel } from "./labels.js";
import type { Seg } from "./coordinate-clock.js";
import type { TauCutSoundPayload } from "./lint/rules/tau-cut-sound.js";
import type { CompEditSpec } from "./comp-edits.js";
import { audioTaus } from "./comp-edits.js";
import { loadCompSegments } from "./fst/derive-segments.js";
import { seqToTrack, trackToSeq } from "./audio/track-clock.js";
import { asSeq, asTrack } from "./clock-types.js";
import type { TrackName } from "./id-types.js";

/** s — a silence tile at least this long is a pause a cut can sit in. */
export const MIN_PAUSE = 0.1;
/** The furthest a draft option reaches, in words, before the row is called "accept". */
export const MAX_WORDS = 4;
/** s — and in time. */
const MAX_REACH = 3;
/** A rejoin puts back at most this many removed words, over at most REJOIN_S seconds. */
export const REJOIN_WORDS = 8;
const REJOIN_S = 3;
/** s — a cut this close to a tile boundary is on it (the rule's ON_TILE) */
const ON_TILE = 0.03;

export type CutSoundStep = "move-edge" | "spread" | "mute" | "close-seam" | "draft" | "accept";

/** One word change at this edge: keep words up to the next pause (extend) or drop them back to
 *  the one before (drop). `to` is where the clip's edge would then sit (sequence time). */
export interface DraftOption {
  /** rejoin: the words the draft removed between this clip and its neighbour go back, the two
   *  clips meet and the cut is gone (offered when that stretch is short) */
  kind: "extend" | "drop" | "rejoin";
  words: string[];
  /** the pause the edge moves into: its length and its middle on the sequence clock */
  pause: number;
  to: number;
  /** what the other track has there: quiet, or the kind of tile it is in */
  other: string;
  edit: CompEditSpec;
}

export interface CutSoundPlanRow {
  compTime: number;
  edge: "start" | "end";
  speaker: string;
  category: TauCutSoundPayload["category"];
  cutDb: number;
  tauId: string;
  /** the clip's index as `edit-comp` counts it (audio taus, before any edit) */
  idx: number;
  step: CutSoundStep;
  why: string;
  /** the mechanical edit, for move-edge / close-seam */
  edit?: CompEditSpec;
  /** the `problems resolve` flag, for spread / mute */
  flag?: string;
  /** the rule's reasons for the offers it could not make */
  refused: string[];
  context: {
    /** the clip's words at this edge (the last few for an end, the first few for a start) */
    kept: string[];
    /** the sequence's words between this edge and the neighbouring clip's, when they play the
     *  same sequence forward: what the draft removed here */
    removed: string[];
    /** the speaker's tile the cut sits in or on, and whether it is the kept edge word */
    sliced?: { w: string; kind: string; keptWord: boolean };
    /** the other track's tile at the cut */
    other: string;
  };
  options: DraftOption[];
}

export interface CutSoundPlanInput {
  project: ResolvedProject;
  compName: string;
  /** the rule's rows for this composition (Issue.data) */
  rows: TauCutSoundPayload[];
  clocks: Map<TrackName, Seg[]>;
  tiles: (track: string) => TileLabel[];
}

const plain = (w: string): string => w.toLowerCase().replace(/[^a-z0-9']+/g, "").replace(/^'+|'+$/g, "");

/** The step a row's own offers point at, in the order the Problems panel suggests them. */
function offered(r: TauCutSoundPayload, idx: number): Pick<CutSoundPlanRow, "step" | "why" | "edit" | "flag"> | undefined {
  if (r.spreadOut) return { step: "spread", why: `the other speaker's sound leaves the cut (+${r.spreadOut.d.toFixed(1)} s)`, flag: `--spread ${r.spreadOut.first}-first` };
  if (r.moveEdge) return { step: "move-edge", why: `${r.moveEdge.why}: no word gained or lost`, edit: { op: "trim", idx, edge: r.moveEdge.edge, to: r.moveEdge.toSrcTime } };
  if (r.redact && r.mutes?.[0]) return { step: "mute", why: `silence ${r.mutes[0].speaker}'s sound at the cut on their own track (${(r.mutes[0].s1 - r.mutes[0].s0).toFixed(2)} s); no spread fits`, flag: `--mute ${r.mutes[0].speaker}` };
  if (r.seamGap != null && r.seamTo != null && r.seamEdge) return { step: "close-seam", why: `the ${r.seamGap.toFixed(2)} s between the clips plays again and the cut is gone`, edit: { op: "trim", idx, edge: r.seamEdge, to: r.seamTo } };
  return undefined;
}

/** The kind of tile a track has at track time t ("quiet" between tiles or in silence). */
function tileKindAt(T: TileLabel[], t: number | null): string {
  if (t == null) return "nothing (no scene)";
  const l = T.find((x) => x.start <= t && t < x.end);
  return !l || l.kind === "silence" ? "quiet" : l.kind === "word" ? `word “${l.w}”` : l.kind;
}

export function planCutSounds({ project, compName, rows, clocks, tiles }: CutSoundPlanInput): CutSoundPlanRow[] {
  const rc: ResolvedComposition | undefined = project.compositions.find((c) => c.composition.name === compName);
  if (!rc) throw new Error(`no composition "${compName}"`);
  const byIdx = new Map(audioTaus(rc).map((t, i) => [t.id, i]));
  const clips = loadCompSegments(rc).filter((c) => c.kind === "audio");
  const trackNames = [...clocks.keys()];
  const out: CutSoundPlanRow[] = [];

  for (const r of rows.filter((x) => x.compName === compName)) {
    const idx = byIdx.get(r.tauId) ?? -1;
    const ci = clips.findIndex((c) => c.tauId === r.tauId);
    const clip = clips[ci];
    if (!clip || idx < 0) continue; // the clip is gone: the row is stale
    const edge = r.kind;
    const x = edge === "start" ? clip.sourceStart : clip.sourceEnd; // the edge, sequence time
    const out1 = edge === "start" ? -1 : 1; // the direction that plays more
    const nb = clips[edge === "start" ? ci - 1 : ci + 1];
    const nbEdge = nb && nb.sourceId === clip.sourceId ? (edge === "start" ? nb.sourceEnd : nb.sourceStart) : null;
    const forward = nbEdge != null && (edge === "start" ? nbEdge <= x : nbEdge >= x);

    // what the draft kept and removed at this edge
    const toks = clip.text.split(/\s+/).filter(Boolean);
    const kept = edge === "start" ? toks.slice(0, 5) : toks.slice(-5);
    const seqWords = project.sequenceWordsById.get(clip.sourceId) ?? [];
    const removed =
      forward && nbEdge != null && Math.abs(nbEdge - x) < 30
        ? seqWords.filter((w) => w.endTime > Math.min(x, nbEdge) + 0.01 && w.startTime < Math.max(x, nbEdge) - 0.01).map((w) => w.bare ?? "")
        : [];

    // the speaker's own track around the cut
    const name = r.speaker as TrackName;
    const clock = clocks.get(name);
    const T = tiles(name);
    const tCut = (r.srcStart + r.srcEnd) / 2; // the sliced instant, on that track
    // the tile the cut is in; on a boundary, the one on the side the clip plays
    const inside = edge === "start" ? tCut + 0.001 : tCut - 0.001;
    const sl = T.find((l) => l.start <= inside && inside < l.end && l.kind !== "silence") ?? T.find((l) => l.start - 0.03 <= tCut && tCut < l.end + 0.03 && l.kind !== "silence");
    const edgeTok = plain((edge === "start" ? toks[0] : toks[toks.length - 1]) ?? "");
    const sliced = sl ? { w: sl.w, kind: sl.kind, keptWord: sl.kind === "word" && plain(sl.w) === edgeTok } : undefined;
    const others = trackNames.filter((n) => n !== name);
    const otherAt = (seqT: number) =>
      others.map((o) => `${o} ${tileKindAt(tiles(o), clocks.get(o) ? seqToTrack(clocks.get(o)!, asSeq(seqT)) : null)}`).join(", ") || "no other track";
    const context = { kept, removed, ...(sliced ? { sliced } : {}), other: otherAt(x) };

    const options: DraftOption[] = [];
    if (r.category.startsWith("own") && clock) {
      // walk the speaker's tiles from the cut, each way, to the first pause long enough to cut in
      for (const kind of ["extend", "drop"] as const) {
        const dir = kind === "extend" ? out1 : -out1; // +1 later, -1 earlier (track time runs with the sequence here)
        const words: string[] = [];
        let k = T.findIndex((l) => l.start <= tCut && tCut < l.end);
        if (k < 0) k = dir > 0 ? T.findIndex((l) => l.start >= tCut) : T.length - 1 - [...T].reverse().findIndex((l) => l.end <= tCut);
        for (; k >= 0 && k < T.length && words.length <= MAX_WORDS && (dir > 0 ? T[k].start - tCut : tCut - T[k].end) < MAX_REACH; k += dir) {
          const l = T[k];
          if (l.kind === "word") {
            // which side of the cut the word is on: the clip's (kept) or the removed one; a word
            // across the cut is the clip's edge word (partly kept) or the removed neighbour's sliver
            const removedSide = edge === "end" ? l.start >= tCut - ON_TILE : l.end <= tCut + ON_TILE;
            const keptSide = edge === "end" ? l.end <= tCut + ON_TILE : l.start >= tCut - ON_TILE;
            const own = !removedSide && !keptSide ? plain(l.w) === edgeTok : keptSide;
            // extend gains the removed words (finishing the clip's own edge word gains nothing);
            // drop loses the kept ones (the neighbour's sliver going is no loss)
            if (kind === "extend" ? !own : own) words.push(l.w);
          }
          if (l.kind === "silence" && l.end - l.start >= MIN_PAUSE && (dir > 0 ? l.start >= tCut - 0.03 : l.end <= tCut + 0.03)) {
            if (words.length === 0) break; // the pause is at the cut itself: not a word change (an edge move's business)
            // the edge goes into the pause next to the speech the clip keeps: an end just after the
            // last kept word, a start just before the first
            const pad = Math.min(0.15, (l.end - l.start) / 2);
            const to = trackToSeq(clock, asTrack(edge === "end" ? l.start + pad : l.end - pad));
            if (to == null) break;
            // the other speaker must not be mid-word there, or the new cut slices them instead
            const oth = otherAt(to);
            if (/word/.test(oth)) continue;
            // an extend past where the neighbouring clip already plays from would play that stretch twice
            if (kind === "extend" && forward && nbEdge != null && (edge === "start" ? to < nbEdge : to > nbEdge)) break;
            if (kind === "drop" && (edge === "start" ? to >= clip.sourceEnd - 0.2 : to <= clip.sourceStart + 0.2)) break; // would drop the whole clip
            options.push({ kind, words: dir > 0 ? words : [...words].reverse(), pause: l.end - l.start, to, other: oth, edit: { op: "trim", idx, edge, to } });
            break;
          }
        }
      }
    }

    // the words removed between this clip and the next (or previous) of the same recording are few:
    // putting them back joins the clips, and there is no cut left to slice anything
    if (r.category.startsWith("own") && forward && nbEdge != null && removed.length > 0 && removed.length <= REJOIN_WORDS && Math.abs(nbEdge - x) <= REJOIN_S)
      options.push({ kind: "rejoin", words: removed, pause: 0, to: nbEdge, other: otherAt(nbEdge), edit: { op: "trim", idx, edge, to: nbEdge } });

    const refused = [...(r.refused?.move ?? []), ...(r.refused?.spread ? [`spread: ${r.refused.spread}`] : []), ...(r.refused?.mute ? [`mute: ${r.refused.mute}`] : [])];
    const base = { compTime: r.compTime, edge, speaker: r.speaker, category: r.category, cutDb: r.cutDb, tauId: r.tauId, idx, refused, context, options };
    const o = offered(r, idx);
    if (o?.step === "close-seam" && removed.length) o.why += `; the words “${removed.join(" ")}” play again`;
    if (o) out.push({ ...base, ...o });
    else if (options.length)
      out.push({
        ...base,
        step: "draft",
        why: r.category === "own-touching" ? "the words run together here; the nearest pauses change which words are kept" : "no move keeps the words: the speech does not stop here",
      });
    else out.push({ ...base, step: "accept", why: r.category.startsWith("other") ? "the other speaker's sound: no spread, no mute (see refused)" : `no pause within ${MAX_WORDS} words either way` });
  }
  return out.sort((a, b) => a.compTime - b.compTime);
}

/** The edits.json `descript edit-comp` takes, for the rows whose step is a plain trim. Only the
 *  text-neutral edge moves unless `seams`: a seam close plays the removed stretch again, and that
 *  stretch usually has words in it (the draft then needs `descript pull`). */
export function mechanicalEdits(plan: CutSoundPlanRow[], opts: { seams?: boolean } = {}): CompEditSpec[] {
  // one edit per clip edge: two rows on the same edge (both tracks loud) are one move
  const seen = new Set<string>();
  const out: CompEditSpec[] = [];
  for (const p of plan) {
    if (!p.edit || (p.step !== "move-edge" && !(p.step === "close-seam" && opts.seams))) continue;
    const key = `${p.idx}:${p.edge}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p.edit);
  }
  return out;
}

// ─── the draft side ───────────────────────────────────────────────────────────

/** One draft option as a change to one draft line: the line's number (1-based) and both texts. */
export interface DraftLineDiff {
  line: number;
  before: string;
  after: string;
}

/** Where in the draft a row's edge sits: the `> speaker: text` line whose words contain the clip's
 *  edge words, and the token index just past them (end) or at them (start). Undefined when no line,
 *  or more than one, holds them: the caller says so rather than guessing. */
export function findDraftEdge(draft: string, row: Pick<CutSoundPlanRow, "edge" | "context">): { line: number; at: number; tokens: string[] } | undefined {
  const lines = draft.split("\n");
  const want = row.context.kept.map(plain).filter(Boolean);
  for (const n of [Math.min(4, want.length), Math.min(3, want.length), Math.min(2, want.length)]) {
    if (n === 0) break;
    const key = row.edge === "end" ? want.slice(-n) : want.slice(0, n);
    const hits: { line: number; at: number; tokens: string[] }[] = [];
    lines.forEach((l, i) => {
      const m = /^>\s*[^:]+:\s*(.*)$/.exec(l);
      if (!m) return;
      const tokens = m[1].split(/\s+/).filter(Boolean);
      const norm = tokens.map(plain);
      for (let k = 0; k + n <= norm.length; k++) {
        if (key.every((w, j) => norm[k + j] === w)) hits.push({ line: i + 1, at: row.edge === "end" ? k + n : k, tokens });
      }
    });
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) return undefined; // ambiguous: a longer key would not be any surer
  }
  return undefined;
}

/** The draft line with this option applied: the option's words added beyond the edge (extend), or
 *  the ones the line has at the edge taken off (drop). */
export function draftLineDiff(draft: string, row: Pick<CutSoundPlanRow, "edge" | "context">, opt: DraftOption): DraftLineDiff | undefined {
  const hit = findDraftEdge(draft, row);
  if (!hit) return undefined;
  const raw = draft.split("\n")[hit.line - 1];
  const head = /^>\s*[^:]+:\s*/.exec(raw)![0];
  const t = [...hit.tokens];
  if (opt.kind === "extend" || opt.kind === "rejoin") {
    t.splice(hit.at, 0, ...opt.words); // after the edge words (end) or before them (start)
  } else {
    // drop: the words the line ends (or starts) with that the option takes away, matched from the edge
    const ws = opt.words.map(plain);
    if (row.edge === "end") {
      let k = hit.at;
      for (let j = ws.length - 1; j >= 0 && k > 0; j--) if (plain(t[k - 1]) === ws[j]) k--;
      t.splice(k, hit.at - k);
    } else {
      let k = hit.at;
      for (const w of ws) if (k < t.length && plain(t[k]) === w) k++;
      t.splice(hit.at, k - hit.at);
    }
  }
  return { line: hit.line, before: raw, after: head + t.join(" ") };
}
