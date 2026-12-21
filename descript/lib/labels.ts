/**
 * labels.ts — read the per-track LABELING files the producer writes (descript/.labels/,
 * via `descript label` / python tile.py). One labeling per recording + word list, so per track
 * (`trackLabelFile` says which file; see "Which file is a track's labeling" below). This is the
 * single source of truth every consumer reads — the FST viewer, the lints, build — so they agree
 * by construction.
 *
 * Each entry tiles the timeline: kind ∈ word | silence | noise, in SOURCE time. WORD entries
 * also carry EDGE FREEDOM (tile.py v5): startKind/endKind = the neighbour tile's kind
 * (silence/noise/clip ⇒ that side is FREE, a real pause; word ⇒ EMBEDDED) and startDb/endDb
 * = the floor-margin at each boundary (dB above the noise floor; ~0 = dips to the floor).
 */

import type { SeqT, TrackT } from "./clock-types.js";
import type { TrackName } from "./id-types.js";
import type { ResolvedProject } from "./types.js";
import { trackMeta } from "./audio/resolve-energy.js";
import { createHash } from "node:crypto";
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
 *  (`labelsDirFor`), keyed by project id: track files were once named by speaker slug alone
 *  ("host", "guest"), so a single shared folder let one project's labels overwrite — and be read
 *  as — another's, and switching projects re-ran the uncached segment/imprint passes. The decoded
 *  audio cache (`.audio-cache/`, keyed by asset guid) stays shared at the root. */
export const LABELS_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".labels");

/** The labeling folder for one project. */
export const labelsDirFor = (projectId: string): string => {
  if (!projectId) throw new Error("labelsDirFor: no project id — labels are per project");
  return path.join(LABELS_ROOT, projectId);
};

/** Slug a track name — the readable part of its labeling file's name (`trackLabelKey`). */
export const labelSlug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 24);

// ─── Which file is a track's labeling ─────────────────────────────────────────
// A labeling describes one recording (the tiles are measurements of its audio, in its own
// time) as cut by one word list (the track's words `{w,t,e}`, which the tiler snaps and which
// freshness compares). So the file is CONTENT-ADDRESSED by exactly those two:
//
//     <slug>.<rec>-<words>.labels.json      + <slug>.<rec>-<words>.transcript.json (the words)
//
// `rec` = the recording's asset guid (8 chars; `mediaRef.id` when there is none), `words` =
// sha1 of the word list (12 hex). The slug is for people reading the folder; identity is
// `<rec>-<words>`. Two sequences over the same recordings (twins, lib/sequence-twins.ts) whose
// tracks still hold the same words share one file; once one twin's words move, it gets its own
// file and the other's is untouched. A name-keyed file (`<slug>.labels.json`, before 2026-12-21)
// was one slot per speaker name, so twins overwrote each other's labeling on every re-tile.
//
// The recording is keyed by asset guid rather than the audio's content hash because every reader
// (FST, the lints, build) must find the file from the document alone, and the document carries the
// guid but no hash; twins cite the same recording ref, so they share the guid by construction.
//
// Resolution, for one track (`trackLabelFile`), best first:
//   1. current  — the file keyed by this track's recording and its words now.
//   2. legacy   — the old `<slug>.labels.json`, read as-is (never moved by a reader), only when
//                 every track in the document with that slug plays this track's recording (so
//                 it can only describe this audio); current when its transcript sidecar holds
//                 this track's words, stale otherwise.
//   3. stale    — the newest file for this recording made from other words (an edit moved the
//                 track's words since it was tiled, or a twin's words differ). Same audio, so
//                 the silences and the word tiles still measure the right recording; what is
//                 out of date is which words the track keeps. Readers use it, as they always used
//                 a not-yet-re-tiled file; freshness (`ensureLabels`, `labels current`) never does.
// A file for ANOTHER recording is never read for a track.

/** The recording part of a key: the track's asset guid, else its recording ref's id. */
const recordingOf = (ref: { id: string; assetGuid?: string }): string => ref.assetGuid ?? ref.id;
const recKey = (rec: string): string => rec.replace(/[^a-z0-9]/gi, "").slice(0, 8).toLowerCase();

/** The word list a labeling is tiled from (the tiler's input, the sidecar's `words`). */
export const labelWordList = (words: readonly { w: string; t: number; e: number }[]) => words.map((w) => ({ w: w.w, t: w.t, e: w.e }));

const hashWords = (words: readonly { w: string; t: number; e: number }[]): string =>
  createHash("sha1").update(JSON.stringify(labelWordList(words))).digest("hex").slice(0, 12);

/** What a track's labeling file is keyed by. */
export interface TrackLabelKey {
  /** the readable part of the file name */
  slug: string;
  /** the recording, 8 chars */
  rec: string;
  /** the word-list hash, 12 hex */
  words: string;
  /** identity: `<rec>-<words>` */
  id: string;
  /** the file stem this key is written under: `<slug>.<id>` */
  stem: string;
}

/** The words a track is labelled from, per resolved track (`trackMeta(...).words`), hashed once
 *  per track words array: the lints and a batch ask for the same track's file many times. */
const wordsHashCache = new WeakMap<object, string>();

/** The key of one track's labeling: its name (`trackMeta`'s), recording and current words. */
export function trackLabelKey(
  t: { mediaRef: { id: string; assetGuid?: string }; formattedWords?: object },
  meta: { name: string; words: readonly { w: string; t: number; e: number }[] },
): TrackLabelKey {
  const holder: object = t.formattedWords ?? meta.words;
  let words = wordsHashCache.get(holder);
  if (words === undefined) wordsHashCache.set(holder, (words = hashWords(meta.words)));
  const slug = labelSlug(meta.name);
  const rec = recKey(recordingOf(t.mediaRef));
  const id = `${rec}-${words}`;
  return { slug, rec, words, id, stem: `${slug}.${id}` };
}

const KEYED = /^(.+)\.([a-z0-9]{1,8})-([0-9a-f]{12})\.labels\.json(\.gz)?$/;

/** A labeling file found in a folder. */
interface FoundFile {
  file: string; // full path
  slug: string;
  rec: string;
  id: string;
  mtimeMs: number;
}

/** The keyed labeling files in a folder, re-listed when the folder changes (a rename or a new
 *  file bumps its mtime). */
const listingCache = new Map<string, { stamp: string; files: FoundFile[] }>();
export function keyedLabelFiles(dir: string): FoundFile[] {
  let stamp: string;
  try {
    stamp = String(fs.statSync(dir).mtimeMs);
  } catch {
    return [];
  }
  const hit = listingCache.get(dir);
  if (hit && hit.stamp === stamp) return hit.files;
  const files: FoundFile[] = [];
  for (const n of fs.readdirSync(dir)) {
    const m = KEYED.exec(n);
    if (!m) continue;
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(path.join(dir, n)).mtimeMs;
    } catch {
      continue;
    }
    files.push({ file: path.join(dir, n), slug: m[1], rec: m[2], id: `${m[2]}-${m[3]}`, mtimeMs });
  }
  listingCache.set(dir, { stamp, files });
  return files;
}

/** Slug → the recordings the document's tracks with that name play — every sequence scene in
 *  the WHOLE document (twins included; a scoped project still carries the whole `doc`), read the
 *  way `resolveProject` pairs a scene with its recording and `trackMeta` names it. (trackMeta's
 *  `track<idx>` stand-in for a speaker missing from the voice map is the one name a scene not in
 *  this project can't be given; such a track is counted only if it is in `project.tracks`.) */
function slugRecordings(project: ResolvedProject): Map<string, Set<string>> {
  const doc = project.doc;
  const refs = new Map((doc?.mediaLibrary?.mediaRefs ?? []).map((r) => [r.id, r]));
  const out = new Map<string, Set<string>>();
  // the resolved tracks (all a hand-built project has), then every scene of the document
  project.tracks.forEach((t, idx) => {
    const meta = trackMeta(project, t, idx);
    if (!meta) return;
    const slug = labelSlug(meta.name);
    if (!out.has(slug)) out.set(slug, new Set());
    out.get(slug)!.add(recKey(recordingOf(t.mediaRef)));
  });
  for (const scene of doc?.sequenceScenes ?? []) {
    const refId = scene.timeline?.superTau?.taus?.find((t) => t.audioSegment?.mediaRefId)?.audioSegment?.mediaRefId;
    const ref = refId ? refs.get(refId) : undefined;
    const alignment = ref?.voiceover?.metadata?.alignment as { speaker?: { speakerId?: string } }[] | undefined;
    const speakerId = alignment?.find((w) => w?.speaker?.speakerId)?.speaker?.speakerId;
    const name = speakerId ? project.voiceMap.byId.get(speakerId) : undefined;
    if (!ref || !name) continue;
    const slug = labelSlug(String(name));
    if (!out.has(slug)) out.set(slug, new Set());
    out.get(slug)!.add(recKey(recordingOf(ref)));
  }
  return out;
}

/** The recording a legacy `index.json` says a slug's labels were tiled from, when its audio is a
 *  downloaded asset (`.audio-cache/<guid>.audio-….wav`); undefined when it can't tell. */
function legacyIndexRecording(dir: string, slug: string): string | undefined {
  try {
    const idx = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8")) as { tracks?: { slug?: string; file?: string; audio?: string }[] };
    const e = idx.tracks?.find((x) => x.slug === slug && x.file === `${slug}.labels.json`);
    const m = e?.audio ? /^([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\./i.exec(path.basename(e.audio)) : null;
    return m ? m[1].toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

/** May the legacy name-keyed file `<slug>.labels.json` stand for a track on recording `rec`:
 *  every track in the document with that slug plays `rec`, and the old index (when it says)
 *  names the same recording. Otherwise it might describe another recording, and is not read. */
export function legacyBelongsTo(project: ResolvedProject, dir: string, key: Pick<TrackLabelKey, "slug" | "rec">): boolean {
  const recs = slugRecordings(project).get(key.slug);
  if (!recs || recs.size !== 1 || !recs.has(key.rec)) return false;
  const indexed = legacyIndexRecording(dir, key.slug);
  return indexed === undefined || indexed === key.rec;
}

/** The words-hash of a legacy file, from its transcript sidecar; cached by the sidecar's stamp. */
const legacyWordsCache = new Map<string, { stamp: string; words: string | null }>();
export function legacyWordsHash(sidecar: string): string | null {
  const stamp = fileStamp(sidecar);
  const hit = legacyWordsCache.get(sidecar);
  if (hit && hit.stamp === stamp) return hit.words;
  let words: string | null = null;
  try {
    words = hashWords((JSON.parse(fs.readFileSync(sidecar, "utf8")) as { words: { w: string; t: number; e: number }[] }).words);
  } catch {
    words = null;
  }
  legacyWordsCache.set(sidecar, { stamp, words });
  return words;
}

export type LabelFileState = "current" | "stale";

/** Where a track's labeling is read from. */
export interface TrackLabelFile {
  key: TrackLabelKey;
  /** the file to read (plain or `.gz`), or null when this track has none */
  file: string | null;
  /** its transcript sidecar (the words it was tiled from); may not exist */
  sidecar: string | null;
  /** current = made from this track's words now; stale = this recording, other words */
  state: LabelFileState | null;
  /** read from an old name-keyed `<slug>.labels.json` */
  legacy: boolean;
}

const exists = (f: string) => fs.existsSync(f);
const sidecarOf = (labelsFile: string) => labelsFile.replace(/\.labels\.json(\.gz)?$/, ".transcript.json");

/** THE resolver: which file is this track's labeling (see the comment above). Every reader and
 *  writer of a track's labels goes through here. */
export function trackLabelFile(
  project: ResolvedProject,
  t: ResolvedProject["tracks"][number],
  meta: { name: string; words: readonly { w: string; t: number; e: number }[] },
  dir: string,
): TrackLabelFile {
  const key = trackLabelKey(t, meta);
  const keyed = keyedLabelFiles(dir);
  // 1. current: this key (under any slug — a renamed speaker keeps its labeling)
  const exact = keyed.filter((f) => f.id === key.id).sort((a, b) => Number(b.slug === key.slug) - Number(a.slug === key.slug) || Number(a.file.endsWith(".gz")) - Number(b.file.endsWith(".gz")))[0];
  if (exact) return { key, file: exact.file, sidecar: sidecarOf(exact.file), state: "current", legacy: false };
  // 2. legacy, when it can only be this recording's
  const legacyStem = path.join(dir, `${key.slug}.labels.json`);
  const legacyFile = exists(legacyStem) ? legacyStem : exists(legacyStem + ".gz") ? legacyStem + ".gz" : null;
  let legacy: TrackLabelFile | null = null;
  if (legacyFile && legacyBelongsTo(project, dir, key)) {
    const sidecar = path.join(dir, `${key.slug}.transcript.json`);
    const current = legacyWordsHash(sidecar) === key.words;
    legacy = { key, file: legacyFile, sidecar, state: current ? "current" : "stale", legacy: true };
    if (current) return legacy;
  }
  // 3. stale: the newest file for this recording
  const same = keyed.filter((f) => f.rec === key.rec).sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
  if (same) return { key, file: same.file, sidecar: sidecarOf(same.file), state: "stale", legacy: false };
  return legacy ?? { key, file: null, sidecar: null, state: null, legacy: false };
}

/** The unique track of `project` (as resolved: within its scope, if any) that `trackMeta`
 *  names `name`, or null when none does or several do (an unscoped project over twins: asking by
 *  name can't say which twin, so nothing is read rather than the wrong one). */
export function trackNamed(project: ResolvedProject, name: string): { t: ResolvedProject["tracks"][number]; meta: NonNullable<ReturnType<typeof trackMeta>> } | null {
  const want = name.toLowerCase();
  let found: { t: ResolvedProject["tracks"][number]; meta: NonNullable<ReturnType<typeof trackMeta>> } | null = null;
  for (const [idx, t] of project.tracks.entries()) {
    const meta = trackMeta(project, t, idx);
    if (!meta || meta.name !== want) continue;
    if (found) return null;
    found = { t, meta };
  }
  return found;
}

const labelCache = new Map<string, { stamp: string; labels: TileLabel[] | null }>();
const fileStamp = (f: string): string => {
  try {
    const st = fs.statSync(f);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "-";
  }
};

/** A labeling file's array, cached by the file's mtime+size — a batch reads the same file once
 *  per row otherwise, and a re-tile is seen on the next read. Plain JSON, or gzipped (`.gz`: a
 *  COMMITTED fixture ships its labels compressed, ~10MB raw, ~1MB gzipped). */
export function readLabelFile(file: string | null): TileLabel[] | null {
  if (!file) return null;
  const stamp = fileStamp(file);
  const hit = labelCache.get(file);
  if (hit && hit.stamp === stamp) return hit.labels;
  let labels: TileLabel[] | null = null;
  try {
    const raw = fs.readFileSync(file);
    labels = ((JSON.parse((file.endsWith(".gz") ? zlib.gunzipSync(raw) : raw).toString("utf8")) as { labels?: TileLabel[] }).labels as TileLabel[]) ?? null;
  } catch {
    labels = null; // unreadable — as if there were none: run `just descript label <project>`
  }
  labelCache.set(file, { stamp, labels });
  return labels;
}

/** A track's labeling array (or null if it has none yet). */
export function readTrackLabels(
  project: ResolvedProject,
  t: ResolvedProject["tracks"][number],
  meta: { name: string; words: readonly { w: string; t: number; e: number }[] },
  dir: string,
): TileLabel[] | null {
  // Fast path, the same answer `trackLabelFile` gives without hashing the track's words (which
  // pairs them — what a spread batch, re-resolving lazily after every row, avoids): when this
  // recording has one keyed file and no old name-keyed one, or no keyed file at all, there is
  // nothing to choose between. Only a choice (twins whose words differ, an edit not yet re-tiled
  // beside the newer file) needs the key.
  const rec = recKey(recordingOf(t.mediaRef));
  const mine = keyedLabelFiles(dir).filter((f) => f.rec === rec);
  const legacyStem = path.join(dir, `${labelSlug(meta.name)}.labels.json`);
  const legacyFile = exists(legacyStem) ? legacyStem : exists(legacyStem + ".gz") ? legacyStem + ".gz" : null;
  if (mine.length === 1 && !legacyFile) return readLabelFile(mine[0].file);
  if (mine.length === 0) {
    if (!legacyFile || !legacyBelongsTo(project, dir, { slug: labelSlug(meta.name), rec })) return null;
    return readLabelFile(legacyFile);
  }
  return readLabelFile(trackLabelFile(project, t, meta, dir).file);
}

/** A track's labeling by `trackMeta` name, for callers that hold only the name (the lint layer,
 *  FST's label routes): the unique track of that name in `project` (see `trackNamed`). */
export function readTrackLabelsByName(project: ResolvedProject, name: TrackName | string, dir: string): TileLabel[] | null {
  const tr = trackNamed(project, name);
  return tr ? readTrackLabels(project, tr.t, tr.meta, dir) : null;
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

/** File signature (path + mtime + size) of a labeling file, or null when there is none.
 *  Consumers that cache something derived from the PARSED array key it on this so a re-tile is
 *  picked up on the next request — a stale in-memory labeling is invisible in the UI (overlays
 *  just stop), so it must never need a server restart to clear. */
export function labelsFileStamp(file: string | null): string | null {
  if (!file) return null;
  try {
    const st = fs.statSync(file);
    return file + ":" + st.mtimeMs + ":" + st.size;
  } catch {
    return null;
  }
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
