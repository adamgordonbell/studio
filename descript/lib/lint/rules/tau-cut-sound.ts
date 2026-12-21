/**
 * Rule: tau-cut-sound (suspicion; needs per-track audio and the word labels)
 *
 * The general "this cut slices a sound" check. At every real cut in a composition, on every
 * track of the sequence the clip plays, it asks one question of the AUDIO: is the level at the
 * clip's kept edge above a limit? Nothing about words decides whether a row exists.
 *
 * The word labels (the tiler's tiling of each track) then DESCRIBE what was sliced, and that
 * picks the fix:
 *
 *   - own-off-tile  the clip's own speaker, and the cut is not on a tile boundary: it sits
 *                   inside a word tile, usually the removed neighbour's (the composition's cut
 *                   followed the alignment's word time where the tiler's differs).
 *   - own-noise     the clip's own speaker, a breath or other noise at the edge.
 *   - own-touching  the cut IS on a tile boundary, between two words spoken with no gap.
 *                   Nothing better is near: reported without a fix, at the lowest tier.
 *   - other-word / other-noise
 *                   the other speaker's word or noise, at a cut that is clean on the clip's
 *                   speaker. A spread moves it out of the cut; no move of this edge helps.
 *
 * A row carries `moveEdge` when moving this one edge lands it in quiet on EVERY track without
 * gaining or losing a word: to the tile boundary, or to the nearest quiet spot, whichever is
 * the smaller move. Words are judged on the tiles (a move inward must not touch the tile of the
 * clip's own edge word; a move outward must not enter any other word's tile).
 *
 * tau-energy-cut asks a narrower question (is the edge in the loud third of a word the
 * alignment places there) and misses every cut that sits exactly on an alignment boundary, and
 * every sliced sound that is not a word. This rule does not depend on it.
 */

import { trackSpan, type TrackSpan } from "../finding-span.js";
import { asSeq, asTrack, plus, type TrackT } from "../../clock-types.js";
import { defineRule, type Issue } from "../types.js";
import type { Composition, Tau } from "../../types.js";
import { tauCompStarts } from "../../coordinate-clock.js";
import { dbFromAmp } from "../../energy-db.js";
import { seqToTrack, trackToSeq, requireClock, trackNamesByRef } from "../../audio/track-clock.js";
import type { TrackEnergy } from "../../audio/resolve-energy.js";
import type { TileLabel } from "../../labels.js";
import { sampleAt } from "./tau-energy-cut.js";
import { spreadPlanner, SpreadRefusal } from "../../spread-edits.js";

const MIN_AUDIO_TAUS = 4; // skip seed/import comps
const CONTIG = 0.02; // s — an edge this close to its neighbour's is continuous: no cut
const WIN = 0.015; // s — the kept-side window the edge level is read over (its minimum)
/** dB — an edge at or above this slices something audible. */
export const CUT_SOUND_DB = -40;
/** dB — an edge moved to here or below is in quiet. */
export const QUIET_DB = -45;
const REACH = 0.25; // s — how far an edge may move
const MIN_MOVE = 0.02; // s — below this it is not a move
const ON_TILE = 0.03; // s — a cut this close to a tile boundary is on it
const OWNER_REACH = 0.35; // s — the clip's edge word is looked for this close to the edge
const STEP = 0.01; // s — quiet-spot search step

const mss = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;
const plain = (w: string): string => w.toLowerCase().replace(/[^a-z0-9']+/g, "");

export type CutSoundWhat = "own-off-tile" | "own-noise" | "own-touching" | "other-word" | "other-noise";

export type TauCutSoundPayload = {
  compName: string;
  compTime: number;
  kind: "start" | "end";
  /** whose sound is sliced (the track the span is on) */
  speaker: string;
  /** the level at the cut */
  cutDb: number;
  category: CutSoundWhat;
  tauId: string;
  /** A plain trim of this clip's edge that lands it in quiet on every track with no word gained
   *  or lost. What /edit/trim takes, plus its size and reason. */
  moveEdge?: { tauId: string; edge: "start" | "end"; toSrcTime: number; by: number; why: string };
  /** The other speaker's word or noise at this cut, and a spread that takes it out of the cut:
   *  at a clip's START their sound goes first and the clip's speaker (and the clip's start) moves
   *  `d` later; at a clip's END the clip's speaker goes first and their sound moves `d` later,
   *  past the cut. s0/s1/overlap are what /edit/spread takes (sequence time). */
  spreadOut?: { first: string; second: string; s0: number; s1: number; overlap: number; d: number };
} & TrackSpan;

/** Lowest level in [t0,t1] on a track, dB. */
function minDb(tr: TrackEnergy, t0: number, t1: number): number {
  const lo = Math.max(0, sampleAt(t0, tr.hz));
  const hi = Math.min(tr.rms.length - 1, sampleAt(t1, tr.hz));
  let m = Infinity;
  for (let i = lo; i <= hi; i++) if (tr.rms[i] < m) m = tr.rms[i];
  return dbFromAmp(m === Infinity ? 0 : m);
}

export const tauCutSoundRule = defineRule({
  name: "tau-cut-sound",
  description:
    "A cut whose edge lands on audible sound on some track (level at the edge, nothing about words), described from the word labels: the clip's own speaker off a tile boundary, a noise, two touching words, or the other speaker's sound. Carries a ready edge move when one lands in quiet with no word gained or lost. Needs per-track source audio and labels.",
  class: "suspicion",

  needs: ["tracks", "project", "clocks", "labels"],
  check({ doc, tracks, project, clocks, labels }) {
    const issues: Issue<"tau-cut-sound">[] = [];
    const comps: Composition[] = doc.compositions ?? [];
    const seqIds = new Set<string>(project.sequences.map((s) => s.mediaRef.id));
    const namesByRef = trackNamesByRef(project);
    const tilesOf = new Map<string, TileLabel[]>();
    const tiles = (tr: TrackEnergy): TileLabel[] => {
      let l = tilesOf.get(tr.name);
      if (!l) tilesOf.set(tr.name, (l = labels.forTrack(tr.name) ?? []));
      return l;
    };

    let planner: ReturnType<typeof spreadPlanner> | undefined;

    for (const comp of comps) {
      const taus: Tau[] = comp.timeline?.superTau?.taus ?? [];
      if (taus.filter((t) => t.audioSegment?.mediaRefId).length < MIN_AUDIO_TAUS) continue;
      const compName = comp.name ?? "?";
      const starts = tauCompStarts(taus);

      taus.forEach((tau, i) => {
        const a = tau.audioSegment;
        // a clip on the sequence only: a clip that cites one track directly has no "other track"
        if (!a?.mediaRefId || a.offset == null || a.duration == null || !seqIds.has(a.mediaRefId)) return;
        const names = namesByRef.get(a.mediaRefId);
        const trs = (names ? tracks.filter((tr) => names.has(tr.name)) : tracks).filter((tr) => tiles(tr).length > 0);
        if (trs.length === 0) return;
        const clockOf = (tr: TrackEnergy) => requireClock(clocks, tr.name, "tau-cut-sound");
        const words = (tau.text?.string ?? "").split(/\s+/).map(plain).filter(Boolean);

        for (const edge of ["start", "end"] as const) {
          const x = edge === "start" ? a.offset : a.offset + a.duration; // the edge, sequence time
          const nb = (edge === "start" ? taus[i - 1] : taus[i + 1])?.audioSegment;
          const nbEdge = nb && nb.mediaRefId === a.mediaRefId && nb.offset != null ? (edge === "start" ? nb.offset + (nb.duration ?? 0) : nb.offset) : null;
          if (nbEdge != null && Math.abs(nbEdge - x) <= CONTIG) continue; // plays straight through
          const out = edge === "start" ? -1 : 1; // the direction that plays MORE
          const inside = edge === "start" ? 0.001 : -0.001; // a point just inside the clip
          /** a track's time at the edge moved by dx (sequence seconds) */
          const at = (tr: TrackEnergy, dx: number): TrackT | null => seqToTrack(clockOf(tr), asSeq(x + dx + inside));
          /** the level the clip's kept edge would sit at, there */
          const level = (tr: TrackEnergy, dx: number): number => {
            const t = at(tr, dx);
            if (t == null) return -Infinity; // the track's scene plays nothing here
            return edge === "start" ? minDb(tr, t, t + WIN) : minDb(tr, t - WIN, t);
          };

          const faces = trs.map((tr) => ({ tr, t: at(tr, 0), db: level(tr, 0) }));
          const loud = faces.reduce((m, f) => (f.db > m.db ? f : m));
          if (loud.db < CUT_SOUND_DB || loud.t == null) continue;

          // Whose clip edge this is: the one track with the clip's first (or last) word at it.
          const tok = edge === "start" ? words[0] : words[words.length - 1];
          // The NEAREST tile of that word: a repeated word ("it it") has two within reach, and
          // taking the far one made the near one look like a stranger's (or the reverse).
          const edgeWordOn = (f: (typeof faces)[number]): TileLabel | undefined => {
            if (f.t == null || !tok) return undefined;
            const off = (l: TileLabel) => Math.abs((edge === "start" ? l.start : l.end) - f.t!);
            let best: TileLabel | undefined;
            for (const l of tiles(f.tr)) if (l.kind === "word" && plain(l.w) === tok && off(l) < OWNER_REACH && (!best || off(l) < off(best))) best = l;
            return best;
          };
          const owners = faces.filter((f) => edgeWordOn(f));
          const owner = owners.length === 1 ? owners[0] : undefined;

          // What the loud track's tiles say sits at the cut.
          const L = tiles(loud.tr);
          const ti = L.findIndex((l) => l.start <= loud.t! && loud.t! < l.end);
          const tile = L[ti];
          const toStart = tile ? loud.t - tile.start : Infinity, toEnd = tile ? tile.end - loud.t : Infinity;
          const onBoundary = Math.min(toStart, toEnd) <= ON_TILE;
          const across = tile ? (toStart < toEnd ? L[ti - 1] : L[ti + 1]) : undefined;
          let what: CutSoundWhat;
          if (owner && owner.tr !== loud.tr) what = tile?.kind === "word" ? "other-word" : "other-noise";
          else if (tile?.kind === "word" && !onBoundary) what = "own-off-tile";
          else if (tile?.kind === "word" && across?.kind === "word") what = "own-touching";
          else what = "own-noise";

          // A move of this edge by dx (sequence seconds; + is later): does it land in quiet on
          // every track, with no word gained or lost?
          const ok = (dx: number): boolean => {
            const by = Math.abs(dx);
            if (by < MIN_MOVE || by > REACH) return false;
            const outward = Math.sign(dx) === out;
            if (outward && nbEdge != null && Math.abs(nbEdge - x) < 1 && by > Math.abs(nbEdge - x) - CONTIG) return false; // would run into the neighbour's audio
            if (!outward && by > a.duration - 0.2) return false;
            for (const f of faces) {
              const t0 = f.t, t1 = at(f.tr, dx);
              if (t0 == null || t1 == null) return false; // a scene edge in the way: not a plain move
              if (Math.abs(t1 - t0 - dx) > 0.005) return false; // the track's clock is not continuous across the move
              if (level(f.tr, dx) > QUIET_DB) return false;
              const lo = Math.min(t0, t1), hi = Math.max(t0, t1);
              // the alignment's words decide the composition's TEXT: a word whose middle the move
              // crosses would join or leave the clip's text
              if (f.tr.words.some((w) => (w.t + w.e) / 2 > lo && (w.t + w.e) / 2 < hi)) return false;
              const own = owner?.tr === f.tr ? edgeWordOn(f) : undefined;
              for (const l of tiles(f.tr)) {
                if (l.kind !== "word" || l.end <= lo + 0.01 || l.start >= hi - 0.01) continue;
                // outward: more of the clip's own edge word is fine, any other word is a word gained.
                if (outward) { if (l !== own) return false; continue; }
                // inward: a tile that straddles the edge is the removed neighbour's sliver, and its
                // going is the point. The clip's own edge word, and any word that lies wholly on
                // the clip's side of the edge (kept speech, on either track), must stay.
                const keptSide = edge === "start" ? l.start >= t0 - 0.01 : l.end <= t0 + 0.01;
                if (l === own || keptSide) return false;
              }
            }
            return true;
          };
          const cands: { dx: number; why: string }[] = [];
          if (what === "own-off-tile" && tile) {
            const b = toStart < toEnd ? tile.start : tile.end; // the nearest tile boundary
            const dx = b - loud.t;
            cands.push({ dx, why: `${Math.sign(dx) === out ? "out" : "in"} to the word boundary ${Math.abs(dx).toFixed(2)} s away` });
          }
          if (what !== "other-word" && what !== "other-noise") {
            for (const dir of [1, -1]) {
              for (let k = Math.ceil(MIN_MOVE / STEP); k * STEP <= REACH; k++) {
                const dx = dir * k * STEP;
                if (level(loud.tr, dx) > QUIET_DB) continue;
                cands.push({ dx, why: `${dir === out ? "out" : "in"} to the quiet ${Math.abs(dx).toFixed(2)} s away` });
                break;
              }
            }
          }
          const best = cands.filter((c) => ok(c.dx)).sort((p, q) => Math.abs(p.dx) - Math.abs(q.dx))[0];
          // the same instant on the clip's own clock, checked through the loud track's clock
          const toSeq = best ? trackToSeq(clockOf(loud.tr), asTrack(loud.t + best.dx)) : null;

          // The other speaker's sound: a spread parts the two. Offered only when the planner can
          // place it, it costs at most a second, and their track is quiet where the cut then sits.
          let spreadOut: TauCutSoundPayload["spreadOut"];
          if ((what === "other-word" || what === "other-noise") && owner && tile && (tile.kind === "word" || tile.kind === "noise") && trs.length === 2) {
            const oc = clockOf(loud.tr);
            const q0 = trackToSeq(oc, tile.start);
            const q1 = trackToSeq(oc, asTrack(tile.end - 0.001));
            if (q0 != null && q1 != null) {
              const first = edge === "start" ? loud.tr.name : owner.tr.name;
              const second = edge === "start" ? owner.tr.name : loud.tr.name;
              const spec = { first, second, s0: q0, s1: plus(q1, 0.05), overlap: Math.max(0.02, edge === "start" ? q1 - x : x - q0) };
              try {
                planner ??= spreadPlanner(project);
                const plan = planner.plan(spec);
                // where the cut sits on THEIR track once the spread is in: `d` further into their
                // sound's far side (a start follows its speaker later; an end stays and they move on)
                const tNew = edge === "start" ? loud.t + plan.d : loud.t - plan.d;
                const clear = edge === "start" ? tNew >= tile.end - 0.01 && minDb(loud.tr, tNew, tNew + WIN) <= QUIET_DB : tNew <= tile.start + 0.01 && minDb(loud.tr, tNew - WIN, tNew) <= QUIET_DB;
                const inTurn = edge === "start" ? plan.pSecond <= x + 0.05 && x <= plan.pFirst : plan.pSecond <= x && x <= plan.pFirst + 0.3;
                // The planner clears word against word. A laugh or a breath is no word to it, so
                // check sounds too: nothing of the moved speaker's (word, or a noise long enough
                // to hear) may land on the staying speaker's sound that plays before the gap.
                const firstTr = edge === "start" ? loud.tr : owner.tr, secondTr = edge === "start" ? owner.tr : loud.tr;
                const sounds = (tr: TrackEnergy, lo: number, hi: number) => {
                  const c = clockOf(tr), out: { s0: number; s1: number }[] = [];
                  for (const l of tiles(tr)) {
                    if (l.kind === "silence" || (l.kind === "noise" && l.end - l.start < 0.15)) continue;
                    const s0 = trackToSeq(c, l.start), s1 = trackToSeq(c, asTrack(l.end - 0.001));
                    if (s0 != null && s1 != null && s1 > lo && s0 < hi) out.push({ s0, s1 });
                  }
                  return out;
                };
                const stay = sounds(firstTr, plan.pSecond - 1, plan.pFirst).filter((b) => b.s0 < plan.pFirst);
                const lands = sounds(secondTr, plan.pSecond, plan.pFirst + 1).some((m) => m.s0 >= plan.pSecond - 0.01 && stay.some((b) => Math.min(m.s1 + plan.d, b.s1) - Math.max(m.s0 + plan.d, b.s0) >= 0.1));
                if (clear && inTurn && !lands && plan.d <= 1 && a.duration >= plan.d + 0.2) spreadOut = { ...spec, d: plan.d };
              } catch (e) {
                if (!(e instanceof SpreadRefusal)) throw e; // no spread can be placed here; anything else is a real failure
              }
            }
          }

          const compTime = edge === "start" ? starts[i] : starts[i] + a.duration / (a.speed || 1);
          const whose = what.startsWith("other") ? `${loud.tr.name} (the other speaker)` : loud.tr.name;
          const whatStr: Record<CutSoundWhat, string> = {
            "own-off-tile": `inside “${tile?.w ?? "?"}”, ${(Math.min(toStart, toEnd) * 1000).toFixed(0)} ms off the word boundary`,
            "own-noise": "a breath or noise",
            "own-touching": `between “${toStart < toEnd ? across?.w : tile?.w}” and “${toStart < toEnd ? tile?.w : across?.w}”, spoken with no gap`,
            "other-word": `their word “${tile?.w ?? "?"}”`,
            "other-noise": "their breath or noise",
          };
          issues.push({
            rule: "tau-cut-sound",
            severity: "warn",
            message: `${mss(compTime)}: sound cut at clip ${edge} on ${whose} (${loud.db.toFixed(0)}dB) — ${whatStr[what]}${best ? `; move ${best.why}` : ""}${spreadOut ? `; spread ${spreadOut.first} first (+${spreadOut.d.toFixed(1)} s)` : ""}`,
            location: `composition "${compName}"`,
            fixable: false, // suspicion: a person approves the move
            data: {
              compName,
              compTime,
              kind: edge,
              speaker: loud.tr.name,
              cutDb: loud.db,
              category: what,
              tauId: tau.id,
              ...(best && toSeq != null ? { moveEdge: { tauId: tau.id, edge, toSrcTime: x + best.dx, by: Math.abs(best.dx), why: best.why } } : {}),
              ...(spreadOut ? { spreadOut } : {}),
              ...trackSpan(asTrack(loud.t - 0.02), asTrack(loud.t + 0.02)), // the sliced instant on that speaker's own track: it never moves
            },
          });
        }
      });
    }
    return issues;
  },
});
