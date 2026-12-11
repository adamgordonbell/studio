/**
 * labels.ts — read the per-track LABELING files the producer writes (descript/.labels/,
 * via `descript label` / python tile.py). One labeling file per track, keyed by a slug of
 * the track name. This is the single source of truth every consumer reads — the FST viewer,
 * the lints, (eventually) build — so they agree by construction.
 *
 * Each entry tiles the timeline: kind ∈ word | silence | noise, in SOURCE time. WORD entries
 * also carry EDGE FREEDOM (tile.py v5): startKind/endKind = the neighbour tile's kind
 * (silence/noise/clip ⇒ that side is FREE, a real pause; word ⇒ EMBEDDED) and startDb/endDb
 * = the floor-margin at each boundary (dB above the noise floor; ~0 = dips to the floor).
 */

import type { SeqT, TrackT } from "./clock-types.js";
import type { TrackName } from "./id-types.js";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { isCoverageShort as isShort } from "./label-coverage.js";

/** One tile of a track labeling. Full format doc (incl. the tile-fields vs
 *  sidecar-diagnostics distinction): docs/labels-format.md. */
export interface TileLabel {
  kind: string; // word | silence | noise (open vocab)
  w: string; // word text (word kind only; "" otherwise)
  /** TRACK time — the labeller reads one speaker's file; these never move with edits. */
  start: TrackT;
  end: TrackT;
  // edge freedom — word entries only
  startKind?: string; // neighbour-tile kind before this word: silence|noise|clip = free, word = embedded
  endKind?: string;
  startDb?: number; // floor-margin at the start boundary (dB above noise floor; ~0 = free)
  endDb?: number;
  // label-time STT agreement (tile-v9, python/tile.py _stt_ok): does the input
  // Descript mark structure corroborate this word tile 1-to-1 (duration, exactly
  // one overlapping mark, same text, IoU)? The single-word case of
  // filler-detect's wordConfidence, precomputed. Absent on pre-v9 labels.
  sttOk?: boolean;
  sttWhy?: string; // the failed check, when sttOk === false
  // voice-imprint verification — filler-lexicon words only (python/imprint_fill.py):
  // DTW match distance against the episode's own free+high-conf exemplars of the
  // same word (lower = more like a real freestanding instance), and whether it
  // clears the word's strict zero-false-accept threshold (imprintCal in the file).
  imprint?: number;
  imprintOk?: boolean;
  // wide-dip seam refinement (same pass): the true silence dip near each boundary
  // when a wider search (±120ms, bounded by neighbour words) beats the raw ±20ms
  // edge margin — position (centre of the quietest 20ms window) + dB above floor.
  // Consumers act on these ONLY two-signal style (imprintOk must also hold).
  startR?: TrackT;
  startDbR?: number;
  endR?: TrackT;
  endDbR?: number;
}

/** A hand-written label whose times are track times (fixtures, review marks). */
export function trackLabel(l: Omit<TileLabel, "start" | "end" | "startR" | "endR"> & { start: number; end: number; startR?: number; endR?: number }): TileLabel {
  return l as TileLabel;
}

/** A label lifted onto the SEQUENCE clock (label-lift.ts) — same fields, different clock, so
 *  its own type: a lifted label cannot be handed to code that expects a track-time one, or
 *  the reverse. `startR`/`endR` are left off: they are track times and are not lifted. */
export type SeqLabel = Omit<TileLabel, "start" | "end" | "startR" | "endR"> & { start: SeqT; end: SeqT };

/** A label on the clock of the media ref it is filed under — what a composition tau citing
 *  that ref measures its `offset` in: sequence time under a combined sequence ref, track time
 *  under a track ref (duplicate-audio compositions). */
export type RefLabel = SeqLabel | TileLabel;

/** Root of the labeling store. Each project's labels live in their own folder under it
 *  (`labelsDirFor`), keyed by project id: track files are named by speaker slug ("host",
 *  "guest"), so a single shared folder let one project's labels overwrite — and be read as —
 *  another's, and switching projects re-ran the uncached segment/imprint passes. The decoded
 *  audio cache (`.audio-cache/`, keyed by asset guid) stays shared at the root. */
export const LABELS_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".labels");

/** The labeling folder for one project. */
export const labelsDirFor = (projectId: string): string => {
  if (!projectId) throw new Error("labelsDirFor: no project id — labels are per project");
  return path.join(LABELS_ROOT, projectId);
};

/** Slug a track name to its labeling file stem — MUST match the producer
 *  (cli/ensure-labels.ts `slug`) and the FST viewer. */
export const labelSlug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 24);

/** Read a track's labeling array (or null if no file yet / unreadable). No caching —
 *  callers that read repeatedly (fst-serve) wrap this with their own cache. Reads the
 *  plain `<slug>.labels.json` first (the live producer's format, hot path unchanged);
 *  falls back to a gzipped `<slug>.labels.json.gz` so a COMMITTED fixture can ship its
 *  labels compressed (full-track label JSON is ~10MB raw, ~1MB gzipped). */
const labelCache = new Map<string, { stamp: string; labels: TileLabel[] | null }>();
const fileStamp = (f: string): string => {
  try {
    const st = fs.statSync(f);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "-";
  }
};

/** Cached by file mtime+size — a batch reads the same label file once per row otherwise. */
export function readTrackLabels(name: TrackName, dir: string): TileLabel[] | null {
  const stem = path.join(dir, labelSlug(name) + ".labels.json");
  const stamp = `${fileStamp(stem)}|${fileStamp(stem + ".gz")}`;
  const hit = labelCache.get(stem);
  if (hit && hit.stamp === stamp) return hit.labels;
  const labels = readTrackLabelsUncached(stem);
  labelCache.set(stem, { stamp, labels });
  return labels;
}

function readTrackLabelsUncached(stem: string): TileLabel[] | null {
  try {
    return (JSON.parse(fs.readFileSync(stem, "utf8")).labels as TileLabel[]) ?? null;
  } catch {
    /* fall through to the gzipped variant */
  }
  try {
    return (JSON.parse(zlib.gunzipSync(fs.readFileSync(stem + ".gz")).toString("utf8")).labels as TileLabel[]) ?? null;
  } catch {
    return null; // no labeling for this track yet — run `just descript label <project>`
  }
}

// ─── Label COVERAGE ───────────────────────────────────────────────────────────
// A labeling always tiles the WHOLE track. `tile.py`'s `_stitch(tiles, dur)` pads the
// tail out to the audio's full duration with silence, so a well-formed file's LAST TILE
// ENDS AT THE TRACK LENGTH. A short span therefore never means "the recording trails off
// in silence" — silence is tiled, not omitted. It means the file was built from a
// truncated transcript or a partial decode.
//
// That distinction is the whole point: every consumer reads a short file as "no content
// out here" rather than "no data out here", so fillers, tau-filler and the spread anchors
// degrade silently instead of failing. One episode shipped labels covering 1200s of a 8573s
// recording (14%) and nothing complained — FST drew nothing, the lints found nothing, and
// `phraseEdgeAnchor` guessed a boundary from its label-hole fallback.

// The threshold itself lives in `./label-coverage.js` — a node-free module the FST client
// can import too, so the source lane's warning and these consumers can't drift apart on
// what "truncated" means. Re-exported here so callers of this module need only one import.
export { COVERAGE_SLACK_S, COVERAGE_SLACK_FRAC, coverageSlack, isCoverageShort } from "./label-coverage.js";

export interface LabelCoverage {
  /** Last tile end — how far the labeling actually describes. */
  coveredTo: number;
  /** The track length it should have reached. */
  duration: number;
  /** True when the shortfall exceeds the slack — treat the file as truncated. */
  short: boolean;
  /** Ready-to-show summary, e.g. `labels cover 0–20:00 of 2:22:53`. */
  message: string;
}

/** `h:mm:ss` (or `m:ss` under an hour) — the label-coverage banner's clock. `formatTime`
 *  in lib/utils.ts renders 8573s as "142:53", which reads as minutes; coverage messages
 *  are about whole recordings, so they need the hour field. */
function hms(t: number): string {
  const s = Math.max(0, Math.floor(t));
  const two = (n: number) => String(n).padStart(2, "0");
  return s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor((s % 3600) / 60))}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
}

/** How far `labels` covers vs how far it should, or null when there's nothing to judge
 *  (no labels, or no known track duration — an unknown duration must not be read as 0
 *  and reported as a 100% shortfall). Pure; every consumer asks the same way so they
 *  can't disagree about what "truncated" means. */
export function labelCoverage(labels: TileLabel[] | null, duration: number | undefined | null): LabelCoverage | null {
  if (!labels || labels.length === 0 || !duration || !(duration > 0)) return null;
  const coveredTo = labels[labels.length - 1].end;
  return {
    coveredTo,
    duration,
    short: isShort(coveredTo, duration),
    message: `labels cover 0–${hms(coveredTo)} of ${hms(duration)}`,
  };
}

/** The one-line remedy every consumer appends to a short-coverage complaint. */
export const RELABEL_HINT = "run `just descript label <project> --force`";

/** File signature (path + mtime + size) of a track's labeling file, or null when there is
 *  none. Consumers that cache the PARSED array (fst-serve) key their cache on this so a
 *  re-tile is picked up on the next request — a stale in-memory labeling is invisible in
 *  the UI (overlays just stop), so it must never need a server restart to clear. */
export function labelsFileStamp(name: string, dir: string): string | null {
  const stem = path.join(dir, labelSlug(name) + ".labels.json");
  for (const p of [stem, stem + ".gz"]) {
    try {
      const st = fs.statSync(p);
      return p + ":" + st.mtimeMs + ":" + st.size;
    } catch {
      /* try the gzipped variant */
    }
  }
  return null;
}

// ─── The word TAIL concept ─────────────────────────────────────────────────────
// A word OWNS its trailing silence: the gap from its end up to the next onset is
// part of the word, except a lead-in left for whatever speaks next. Anything that
// copies a word carries its tail (the build's carryTrailingSilence, which walks
// the same bound by energy); anything that removes a word takes its tail with it
// (the filler cut), so the pause that remains is the pre-gap — already cadenced —
// plus the lead-in, never two pauses merged into one overlong gap.
export const TAIL_LEAD_IN = 0.15; // s kept before the next onset (= trim-silence BACK_PAD)
export const TAIL_MAX = 1.0; // s — the tail is bounded, like the build's carry

/** Where a word-run's tail ends: from `wordEnd` toward the earlier of the next
 *  own-track onset and the next other-track onset, minus the lead-in, capped at
 *  `max` — never before `wordEnd` itself. Onsets default to Infinity when a track
 *  has no next word (the cap bounds the open end). */
export function tailEnd(
  wordEnd: number,
  nextOwnOnset: number = Infinity,
  nextOtherOnset: number = Infinity,
  opts: { leadIn?: number; max?: number } = {},
): number {
  const leadIn = opts.leadIn ?? TAIL_LEAD_IN;
  const max = opts.max ?? TAIL_MAX;
  return Math.max(wordEnd, Math.min(Math.min(nextOwnOnset, nextOtherOnset) - leadIn, wordEnd + max));
}
