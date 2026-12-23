/**
 * label-lift.ts — putting a track's labeling on the clock its consumers use.
 *
 * `descript label` writes per-track tiles on each track's RAW source clock. Almost nothing
 * downstream works in that clock: composition taus carry SEQUENCE-timeline offsets, and the
 * combined ref they usually cite has no per-track notion at all. Reading a raw-clock label
 * against a sequence-clock offset is the standing bug in this area — it produces answers that
 * look plausible and are displaced by however much the track was cut.
 *
 * Both functions here were private to cli/fst-serve.ts, which is where the FST viewer and the
 * lint's absorb offer needed them. `descript edit absorb-slivers` needs the SAME silence
 * judgement from the CLI, and a second copy of a clock conversion is precisely the kind of
 * duplication that drifts into two different answers. Moved verbatim, generalised only in
 * their first parameter (ResolvedProject + a {name, speakerId} pair, instead of fst-serve's
 * `Loaded`), so the server and the batch agree by construction.
 */

import { asSeq } from "./clock-types.js";
import type { ResolvedProject, TrackTau } from "./types.js";
import type { TileLabel, SeqLabel, RefLabel } from "./labels.js";
import { trackSegs, toOutput, clockShift } from "./coordinate-clock.js";

/** Identifies which project track a labeling belongs to. Satisfied by TrackEnergy. */
export interface LabeledTrack {
  name: string;
  speakerId: string;
}

function trackTaus(tr: ResolvedProject["tracks"][number], where: string): TrackTau[] {
  const taus = tr.scene.timeline?.superTau?.taus;
  if (!taus || taus.length === 0) {
    const name = tr.scene.name ?? tr.mediaRef.name ?? tr.mediaRef.id;
    throw new Error(
      `${where}: track "${name}" has no scene timeline taus — refusing the identity fallback (its audio/words would be displaced to raw source time)`,
    );
  }
  return taus;
}

// Lift a track's SOURCE-time labeling up to SEQUENCE time via the coordinate clock:
// the UP map (toOutput) over resolve(trackTaus). Co-timed tracks resolve to identity
// (shift 0). Each label is shifted by ONE offset (tracks are speed-1, so the within-
// label map is a pure offset); a label whose start falls in cut material has no
// occurrence → dropped. (If tracks ever carry speed≠1, map each edge through its seg.)
export function labelsToSequence(
  project: ResolvedProject,
  track: LabeledTrack,
  labels: TileLabel[],
): SeqLabel[] {
  const t = project.tracks.find(
    (x) => x.formattedWords.find((w) => w.speaker)?.speaker?.speakerId === track.speakerId,
  );
  if (!t) {
    throw new Error(
      `labelsToSequence: no project track matches energy track "${track.name}" (speakerId ${track.speakerId}) — refusing the identity fallback (labels would land at raw source time)`,
    );
  }
  const taus = trackTaus(t, "labelsToSequence");
  const segs = trackSegs(taus);
  const refId = t.mediaRef.id;
  const out: SeqLabel[] = [];
  for (const l of labels) {
    const occ = toOutput(segs, refId, l.start);
    if (occ.length === 0) continue;
    const shift = clockShift(occ[0], l.start);
    const rest: Omit<TileLabel, "start" | "end"> = { ...l };
    delete rest.startR; // track-time fields; not lifted
    delete rest.endR;
    out.push({ ...rest, start: asSeq(l.start + shift), end: asSeq(l.end + shift) }); // keep edge-freedom fields
  }
  return out;
}

// Roll several per-track labelings (already lifted to the SAME frame) up into ONE
// combined labeling. Rasterize onto the union of all edges; per elementary interval
// take the highest-priority kind — word (anyone speaking) > noise (anyone non-silent)
// > silence (ONLY where every covering track is silent: the silence INTERSECTION).
// Word text comes from a track that is `word` there, and runs split where that text
// changes so each combined word keeps its own anchors. O(total labels) via per-track
// forward cursors (edges are visited left-to-right).
const KIND_RANK: Record<string, number> = { word: 3, noise: 2, silence: 1 };
export function combineLabelings(tracks: SeqLabel[][]): SeqLabel[] {
  const present = tracks.filter((t) => t.length);
  if (present.length === 0) return [];
  if (present.length === 1) return present[0];
  const edges = [...new Set(present.flatMap((t) => t.flatMap((l) => [l.start, l.end])))].sort((a, b) => a - b);
  const cursors = present.map(() => 0);
  const at = (ti: number, t: number): SeqLabel | null => {
    const labels = present[ti];
    let c = cursors[ti];
    while (c < labels.length && labels[c].end <= t) c++;
    cursors[ti] = c;
    const l = labels[c];
    return l && t >= l.start && t < l.end ? l : null; // null where this track is cut (a gap)
  };
  const out: SeqLabel[] = [];
  for (let i = 0; i + 1 < edges.length; i++) {
    const a = edges[i];
    const b = edges[i + 1];
    if (b - a < 1e-9) continue;
    const mid = (a + b) / 2;
    let kind = "silence";
    let w = "";
    let rank = 0;
    for (let ti = 0; ti < present.length; ti++) {
      const l = at(ti, mid);
      if (!l) continue;
      const r = KIND_RANK[l.kind] ?? 2;
      if (r > rank) {
        rank = r;
        kind = l.kind;
        w = l.kind === "word" ? l.w : "";
      }
    }
    const prev = out[out.length - 1];
    if (prev && prev.end >= a - 1e-9 && prev.kind === kind && prev.w === w) prev.end = b;
    else out.push({ kind, w, start: a, end: b });
  }
  return out;
}

/**
 * The silence map `absorbOfferFor` takes: mediaRefId → tiles, on the clock comp taus cite.
 *
 * Composition taus normally reference the COMBINED sequence ref, so the honest question for
 * them is "is the combined audio silent here" — which is the silence INTERSECTION above,
 * silent only where every covering track is. Per-track refs are keyed too, for the
 * duplicate-audio-tracks case where comp taus cite a track directly.
 *
 * Returns an empty map when no track has a labeling. Callers treat that as "make no offer",
 * never as "everything is silent".
 */
export function silenceTilesByRef(
  project: ResolvedProject,
  tracks: { track: LabeledTrack; labels: TileLabel[] }[],
): Record<string, RefLabel[]> {
  const out: Record<string, RefLabel[]> = {};
  const lifted = tracks.map((t) => labelsToSequence(project, t.track, t.labels));
  if (!lifted.some((l) => l.length)) return out;
  const projectTrack = (t: { track: LabeledTrack }) =>
    project.tracks.find((x) => x.formattedWords.find((w) => w.speaker)?.speaker?.speakerId === t.track.speakerId);
  // One combined map per SEQUENCE, from that sequence's tracks only. Each sequence has its
  // own clock; a comp playing from two (e.g. interview + narration) used to get
  // only sequences[0]'s map, built from every track — the narration labels intersected into
  // the interview's silence, and the narration ref had no map at all. A single-sequence
  // project builds exactly the one map it did (every labeled track is in its sequence).
  const seqs = project.sequences;
  if (seqs.length <= 1) {
    const combinedId = seqs[0]?.mediaRef.id;
    if (combinedId) out[combinedId] = combineLabelings(lifted);
  } else {
    for (const sq of seqs) {
      const inSeq = tracks.map((t, k) => ({ t, k })).filter(({ t }) => {
        const pt = projectTrack(t);
        return !!pt && sq.tracks.some((x) => x.mediaRef.id === pt.mediaRef.id);
      });
      const sub = inSeq.map(({ k }) => lifted[k]);
      if (sub.some((l) => l.length)) out[sq.mediaRef.id] = combineLabelings(sub);
    }
  }
  tracks.forEach((t) => {
    const pt = projectTrack(t);
    // A comp tau that cites a TRACK ref directly plays that recording by track time — the
    // track's own scene (spacers, cuts) is not in its path. So this entry is the labeling as
    // read, not the lifted one. (It was the lifted one until 2026-12-04: equal on an
    // unspread project, off by the accumulated spacers on a spread one.)
    if (pt && t.labels.length) out[pt.mediaRef.id] = t.labels;
  });
  return out;
}
