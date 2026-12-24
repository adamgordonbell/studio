/**
 * labels.ts — read the LABELING files the producer writes (`LABELS_ROOT`, via `descript label` /
 * python tile.py). One labeling per recording and its words (`trackLabelFile` says which file; see
 * "Which file is a track's labeling" below). This is the single source of truth every consumer reads —
 * the FST viewer, the lints, build — so they agree by construction.
 *
 * What one says is a `Tiling` (lib/tiling.ts): word, silence or noise at every instant, in the recording's own
 * time. A track's mutes, trims and moves are no part of it: a reader takes `Tilings.edited`, the labels as the
 * track plays them, or `Tilings.recorded`, and so says which it means.
 * `currentLabels` is the way to them for anything worked out from labels: today's, or the reason there are none.
 * `readTrackLabels` is the loader under it, for what shows them.
 */

import type { SeqT, TrackT } from "./clock-types.js";
import type { TrackName } from "./id-types.js";
import type { ResolvedProject, ResolvedTrack } from "./types.js";
import type { RawWord } from "./text-layer.js";
import { plainOf } from "./plain.js";
import { trackClock } from "./audio/track-clock.js";
import { trackMeta } from "./audio/resolve-energy.js";
import { DESCRIPT_CACHE_DIR } from "./audio-cache-dir.js";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { isCoverageShort as isShort } from "./label-coverage.js";
import { getOrMake } from "./maps.js";
import { editedTiling, KINDS, recordedTiling, type EditedTiling, type RecordedTiling, type Tiling, type Tile, type OtherTile, type WordFacts, type WordTile } from "./tiling.js";

/** One tile of a track's labeling. TRACK time: the labeller reads one speaker's file, and these never
 *  move with edits. */
export type TileLabel = Tile<TrackT>;
/** A tile where the sequence plays it (label-lift.ts): a type of its own, so one cannot be handed to
 *  code that expects the other. */
export type SeqLabel = Tile<SeqT>;

/** A hand-written tile whose times are track times (fixtures). */
export function trackLabel(l: { kind: string; w?: string; start: number; end: number; startR?: number; endR?: number } & WordFacts): TileLabel {
  return { w: "", ...l } as TileLabel;
}

/** A review mark (lib/fst/marks.ts), drawn on the lane it was put on. Not a tile: marks cover nothing,
 *  may overlap, and are for a person to look at, so no rule or edit is ever handed one. */
export interface MarkLabel<C extends TrackT | SeqT> {
  kind: `mark:${string}`;
  w: string;
  start: C;
  end: C;
}

/** Root of the labeling store: one for this user, so every checkout of the repo has the same labels
 *  (`~/.cache/studio/descript/labels`; STUDIO_LABELS_DIR puts it elsewhere). Each project's labels are in
 *  their own folder under it (`labelsDirFor`), by project id. The decoded audio (`.audio-cache/`, by asset
 *  guid) and the tiler's own cache (`.tile/`) are shared at the root. */
export const LABELS_ROOT = process.env.STUDIO_LABELS_DIR || path.join(DESCRIPT_CACHE_DIR, "labels");

/** Where the store was: a folder in each checkout. It is still read, and `ensureLabels` copies from it what
 *  the store lacks. Nothing is written to it or deleted from it. */
export const CHECKOUT_LABELS = process.env.STUDIO_CHECKOUT_LABELS_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".labels");
/** The old folder of a project whose folder in the store is `dir`; undefined for a folder outside the store. */
export function oldFolderOf(dir: string, root = LABELS_ROOT, old = CHECKOUT_LABELS): string | undefined {
  const at = path.relative(root, dir);
  return !at || at.startsWith("..") || path.isAbsolute(at) || path.resolve(root) === path.resolve(old) ? undefined : path.join(old, at);
}
/** The folders a project's labels may be in, the store's first. */
const foldersOf = (dir: string): string[] => [dir, ...[oldFolderOf(dir)].filter((d) => d !== undefined)];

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
// time) by its words (`recordedWords`: all of its transcription, `{w,t,e}`, whether or not a track
// plays them). So the file is CONTENT-ADDRESSED by exactly those two:
//
//     <slug>.<rec>-<words>.labels.json      + <slug>.<rec>-<words>.transcript.json (the words)
//
// `rec` = the recording's asset guid (8 chars; `mediaRef.id` when there is none), `words` =
// sha1 of the word list (12 hex). The slug is for people reading the folder; identity is
// `<rec>-<words>`. A mute, a trim or a move is an edit of a track, so it changes no key, and two
// sequences over the same recordings (twins, lib/sequence-twins.ts) share one file however each is cut.
// A word corrected, retimed, added or removed in the recording is another key.
//
// The recording is keyed by asset guid rather than the audio's content hash because every reader
// (FST, the lints, build) must find the file from the document alone, and the document carries the
// guid but no hash; twins cite the same recording ref, so they share the guid by construction.
//
// Resolution, for one track (`trackLabelFile`), best first:
//   1. current  — the file keyed by the recording and its words now; else one made from fewer of
//                 those words, when it lacks only words this track does not play (`tellsOf`).
//   2. legacy   — the old `<slug>.labels.json`, read as-is (never moved by a reader), only when
//                 every track in the document with that slug plays this track's recording (so
//                 it can only describe this audio); current by the same test of its transcript
//                 sidecar, stale otherwise.
//   3. stale    — the newest file for this recording made from other words. Same audio, so the
//                 silences and the word tiles still measure the right recording; it is wrong at
//                 the words that changed. Pictures use it; `ensureLabels` and `labels current` do not.
// A file for ANOTHER recording is never read for a track.

/** The recording part of a key: the track's asset guid, else its recording ref's id. */
const recordingOf = (ref: { id: string; assetGuid?: string }): string => ref.assetGuid ?? ref.id;
const recKey = (rec: string): string => rec.replace(/[^a-z0-9]/gi, "").slice(0, 8).toLowerCase();

/** The word list a labeling is tiled from (the tiler's input, the sidecar's `words`). */
export const labelWordList = (words: readonly { w: string; t: number; e: number }[]) => words.map((w) => ({ w: w.w, t: w.t, e: w.e }));

const hashWords = (words: readonly { w: string; t: number; e: number }[]): string =>
  createHash("sha1").update(JSON.stringify(labelWordList(words))).digest("hex").slice(0, 12);

type LabelWord = { w: string; t: number; e: number };
const recordedCache = new WeakMap<readonly RawWord[], { words: LabelWord[]; hash: string; keys: Set<string>; holds: Map<MadeFrom, boolean> }>();
const wordKey = (w: LabelWord): string => `${w.w}|${w.t}|${w.e}`;
function recordedOf(t: Pick<ResolvedTrack, "alignment">) {
  const alignment = plainOf(t.alignment); // not through a draft's proxies
  return getOrMake(recordedCache, alignment, () => {
    const words = alignment
      .flatMap((w) => (w.startTime != null && w.endTime != null && w.endTime > w.startTime ? [{ w: w.word, t: w.startTime, e: w.endTime }] : []))
      .sort((a, b) => a.t - b.t);
    return { words, hash: hashWords(words), keys: new Set(words.map(wordKey)), holds: new Map() };
  });
}
/** The words a track's recording is labelled from: all of its transcription, played by the track or not. */
export const recordedWords = (t: Pick<ResolvedTrack, "alignment">): readonly LabelWord[] => recordedOf(t).words;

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

/** The key of one track's labeling: its name (`trackMeta`'s), its recording and that recording's words. */
export function trackLabelKey(t: Pick<ResolvedTrack, "alignment"> & { mediaRef: { id: string; assetGuid?: string } }, meta: { name: string }): TrackLabelKey {
  const words = recordedOf(t).hash;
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
function keyedIn(dir: string): FoundFile[] {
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
/** A project's keyed labelings: the store's, and those the checkout's old folder has besides. */
export function keyedLabelFiles(dir: string): FoundFile[] {
  const [mine, ...old] = foldersOf(dir).map(keyedIn);
  const more = old.flat();
  if (more.length === 0) return mine;
  const have = new Set(mine.map((f) => path.basename(f.file)));
  return [...mine, ...more.filter((f) => !have.has(path.basename(f.file)))];
}
/** The old name-keyed file `<slug>.labels.json`, plain or gzipped, and the folder it is in. */
function nameKeyedFile(dir: string, slug: string): { file: string; dir: string } | null {
  for (const d of foldersOf(dir)) for (const end of ["", ".gz"]) {
    const file = path.join(d, `${slug}.labels.json${end}`);
    if (fs.existsSync(file)) return { file, dir: d };
  }
  return null;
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
    getOrMake(out, slug, () => new Set()).add(recKey(recordingOf(t.mediaRef)));
  });
  for (const scene of doc?.sequenceScenes ?? []) {
    const refId = scene.timeline?.superTau?.taus?.find((t) => t.audioSegment?.mediaRefId)?.audioSegment?.mediaRefId;
    const ref = refId ? refs.get(refId) : undefined;
    const alignment = ref?.voiceover?.metadata?.alignment as { speaker?: { speakerId?: string } }[] | undefined;
    const speakerId = alignment?.find((w) => w?.speaker?.speakerId)?.speaker?.speakerId;
    const name = speakerId ? project.voiceMap.byId.get(speakerId) : undefined;
    if (!ref || !name) continue;
    const slug = labelSlug(String(name));
    getOrMake(out, slug, () => new Set()).add(recKey(recordingOf(ref)));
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

/** The words a file was made from, from its transcript sidecar; cached by the sidecar's stamp. */
interface MadeFrom {
  hash: string;
  keys: ReadonlySet<string>;
}
const madeFromCache = new Map<string, { stamp: string; from: MadeFrom | null }>();
function madeFrom(sidecar: string): MadeFrom | null {
  const stamp = fileStamp(sidecar);
  const hit = madeFromCache.get(sidecar);
  if (hit && hit.stamp === stamp) return hit.from;
  let from: MadeFrom | null = null;
  try {
    const { words } = JSON.parse(fs.readFileSync(sidecar, "utf8")) as { words: LabelWord[] };
    from = { hash: hashWords(words), keys: new Set(words.map(wordKey)) };
  } catch {
    from = null;
  }
  madeFromCache.set(sidecar, { stamp, from });
  return from;
}
export const legacyWordsHash = (sidecar: string): string | null => madeFrom(sidecar)?.hash ?? null;

const tellsCache = new WeakMap<object, Map<MadeFrom, boolean>>();
/** Whether labels made from the words of `sidecar` are right for this track: each is a word of the recording
 *  as it is now, and each word the track plays is one of them. The words they lack are then under a mute or a
 *  cut, where the track is silent. */
function tellsOf(t: ResolvedTrack, played: readonly LabelWord[], sidecar: string): boolean {
  const from = madeFrom(sidecar);
  if (!from) return false;
  const { keys, holds } = recordedOf(t);
  if (!getOrMake(holds, from, () => [...from.keys].every((k) => keys.has(k)))) return false;
  return getOrMake(getOrMake(tellsCache, t.formattedWords, () => new Map<MadeFrom, boolean>()), from, () => played.every((w) => from.keys.has(wordKey(w))));
}

export type LabelFileState = "current" | "stale";

/** Where a track's labeling is read from. */
export interface TrackLabelFile {
  key: TrackLabelKey;
  /** the file to read (plain or `.gz`), or null when this track has none */
  file: string | null;
  /** its transcript sidecar (the words it was tiled from); may not exist */
  sidecar: string | null;
  /** current = right for this track as it is; stale = this recording, other words */
  state: LabelFileState | null;
  /** the hash of the words the file was made from, by its name or its sidecar; null when neither says */
  words: string | null;
  /** read from an old name-keyed `<slug>.labels.json` */
  legacy: boolean;
}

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
  const found = (f: FoundFile, state: LabelFileState): TrackLabelFile => ({ key, file: f.file, sidecar: sidecarOf(f.file), state, words: f.id.slice(f.rec.length + 1), legacy: false });
  // 1. current: this key (under any slug — a renamed speaker keeps its labeling)
  const exact = keyed.filter((f) => f.id === key.id).sort((a, b) => Number(b.slug === key.slug) - Number(a.slug === key.slug) || Number(a.file.endsWith(".gz")) - Number(b.file.endsWith(".gz")))[0];
  if (exact) return found(exact, "current");
  const same = keyed.filter((f) => f.rec === key.rec).sort((a, b) => b.mtimeMs - a.mtimeMs);
  const fewer = same.find((f) => tellsOf(t, meta.words, sidecarOf(f.file)));
  if (fewer) return found(fewer, "current");
  // 2. legacy, when it can only be this recording's
  const named = nameKeyedFile(dir, key.slug);
  let legacy: TrackLabelFile | null = null;
  if (named && legacyBelongsTo(project, named.dir, key)) {
    const sidecar = path.join(named.dir, `${key.slug}.transcript.json`);
    const current = tellsOf(t, meta.words, sidecar);
    legacy = { key, file: named.file, sidecar, state: current ? "current" : "stale", words: legacyWordsHash(sidecar), legacy: true };
    if (current) return legacy;
  }
  // 3. stale: the newest file for this recording
  if (same.length) return found(same[0], "stale");
  return legacy ?? { key, file: null, sidecar: null, state: null, words: null, legacy: false };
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

const fileStamp = (f: string): string => {
  try {
    const st = fs.statSync(f);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "-";
  }
};

/** What a labeling file says of how it was made. A file from before it said so has none of it. */
export interface LabelOrigin {
  /** tile.py's ALGO_VERSION, and the version of labels-contract.json it read */
  tiler?: string;
  contract?: string;
  /** the voice-imprint pass's version, when it has run */
  imprint?: string;
  /** the word list it was tiled from (`TrackLabelKey.words`) */
  words?: string;
}
/** A labeling file as read: its labels, or in `refused` the reason it is not one, naming the file. */
export type LabelRead = { origin: LabelOrigin } & ({ tiling: RecordedTiling; refused: null } | { tiling: null; refused: string });

const EDGE_KINDS: readonly unknown[] = [...KINDS, "clip", undefined];
/** One tile of a file, or an error saying what is wrong with it. */
function tileOf(raw: unknown, k: number): TileLabel {
  const t = raw as Partial<Record<keyof WordTile<TrackT>, unknown>> | null;
  const bad = (what: string) => new Error(`tile ${k} ${what}: ${JSON.stringify(raw)?.slice(0, 120)}`);
  if (!t || !(KINDS as readonly unknown[]).includes(t.kind)) throw bad(`is not one of ${KINDS.join(", ")}`);
  if (!Number.isFinite(t.start) || !Number.isFinite(t.end)) throw bad("has no start or end");
  if (t.kind !== "word") return { kind: t.kind, w: "", start: t.start, end: t.end } as OtherTile<TrackT>;
  if (typeof t.w !== "string") throw bad("is a word with no text");
  if (!EDGE_KINDS.includes(t.startKind) || !EDGE_KINDS.includes(t.endKind)) throw bad("has an edge of no known kind");
  return t as WordTile<TrackT>;
}

const readCache = new Map<string, { stamp: string; read: LabelRead }>();
/** A labeling file, checked, and kept by its mtime+size — a batch reads the same file once per row
 *  otherwise, and a re-tile is seen on the next read. Plain JSON, or gzipped (`.gz`: a COMMITTED
 *  fixture ships its labels compressed, ~10MB raw, ~1MB gzipped). */
export function readLabelFile(file: string): LabelRead {
  const stamp = fileStamp(file);
  const hit = readCache.get(file);
  if (hit && hit.stamp === stamp) return hit.read;
  let read: LabelRead;
  const origin: LabelOrigin = {};
  try {
    const raw = fs.readFileSync(file);
    const j = JSON.parse((file.endsWith(".gz") ? zlib.gunzipSync(raw) : raw).toString("utf8")) as { labels?: unknown; tiler?: string; contract?: string; imprintVersion?: string; wordsHash?: string } | null;
    if (!Array.isArray(j?.labels) || !j.labels.length) throw new Error("it holds no labels");
    Object.assign(origin, { tiler: j.tiler, contract: j.contract, imprint: j.imprintVersion, words: j.wordsHash });
    read = { origin, tiling: recordedTiling(j.labels.map(tileOf)), refused: null };
  } catch (e) {
    read = { origin, tiling: null, refused: `${file} is not a labeling: ${(e as Error).message}` };
  }
  readCache.set(file, { stamp, read });
  return read;
}

/** A track's labels, both ways, and a reader says which it means. Both are on the recording's own clock. */
export interface Tilings {
  /** the recording as measured: for what plays it directly, and for what is about the file */
  readonly recorded: RecordedTiling;
  /** as the track plays it: silent under its mutes and cuts (lib/tiling.ts `editedTiling`) */
  readonly edited: EditedTiling;
}
/** laid once for a labeling and a track's clips: the editor asks again at each scroll */
const editedCache = new WeakMap<RecordedTiling, WeakMap<object, EditedTiling>>();
/** THE way from a recording's labels to a track's. */
export function tilingsOf(recorded: RecordedTiling, t: Pick<ResolvedTrack, "scene" | "mediaRef">): Tilings {
  return {
    recorded,
    get edited() {
      const lay = () => editedTiling(recorded, trackClock(t), t.mediaRef.id);
      const clips = t.scene.timeline?.superTau?.taus;
      return clips ? getOrMake(getOrMake(editedCache, recorded, () => new WeakMap<object, EditedTiling>()), plainOf(clips), lay) : lay();
    },
  };
}

/** A track's labeling. */
export type Labeling = { origin: LabelOrigin } & ({ tilings: Tilings; refused: null } | { tilings: null; refused: string }) & {
  file: string;
  /** `fresh`: right for the recording's words as they are now, all of them or those the track plays.
   *  `stale`: from this recording with other words, so what it says of the sound holds and it is wrong at the
   *  words that changed. `unknown-origin`: the file does not say what made it. (Read on demand.) */
  readonly state: "fresh" | "stale" | "unknown-origin";
  /** how much of the recording it reaches; null when the recording's length is not known */
  coverage: LabelCoverage | null;
};

/** THE loader: a track's labeling, or null if it has none yet. To work something out from it: `currentLabels`. */
export function readTrackLabels(
  project: ResolvedProject,
  t: ResolvedProject["tracks"][number],
  meta: { name: string; words: readonly { w: string; t: number; e: number }[] },
  dir: string,
): Labeling | null {
  const file = fileFor(project, t, meta, dir);
  if (!file) return null;
  const { tiling, refused, origin } = readLabelFile(file);
  return {
    origin,
    ...(tiling ? { tilings: tilingsOf(tiling, t), refused: null } : { tilings: null, refused }),
    file,
    coverage: labelCoverage(tiling, t.mediaRef.audio?.duration),
    get state() {
      const found = trackLabelFile(project, t, meta, dir);
      const unsaid = found.legacy && found.sidecar !== null && legacyWordsHash(found.sidecar) === null;
      if ((origin.words && found.words && origin.words !== found.words) || (found.state === "stale" && !unsaid)) return "stale";
      return origin.tiler && origin.words ? "fresh" : "unknown-origin";
    },
  };
}

/**
 * What a track's labels are, to work something out from. Only `current` has `tilings`; every other answer
 * has the reason in `why`, and a caller says it or stops.
 *
 *   missing    nobody has labelled the track
 *   older      made from words the recording had before. `older` has them: the tiles still measure this
 *              recording, and are wrong at the words that changed. To use them is to say `why`
 *   unusable   not a labeling, or one cut short: past its end it reads as a track with nothing on it
 */
export type CurrentLabels =
  | { is: "current"; tilings: Tilings; why?: undefined }
  | { is: "missing" | "unusable"; tilings?: undefined; why: string }
  | { is: "older"; tilings?: undefined; older: Tilings; why: string };

/** THE way to a track's labels for anything that is worked out from them (an edit, a cut, a price). */
export function currentLabels(project: ResolvedProject, t: ResolvedProject["tracks"][number], meta: { name: string; words: readonly { w: string; t: number; e: number }[] }, dir: string): CurrentLabels {
  return asCurrent(readTrackLabels(project, t, meta, dir));
}
/** The same of a labeling already read. */
export function asCurrent(l: Labeling | null): CurrentLabels {
  if (!l) return { is: "missing", why: "no labels" };
  const { tilings, why } = labelsToDecide(l);
  if (!tilings) return { is: "unusable", why: why ?? "no labels in the file" };
  return l.state === "stale" ? { is: "older", older: tilings, why: STALE_LABELS } : { is: "current", tilings };
}

/** The tracks whose labels are not current, and what they are instead; `seconds`: how long the recording is. */
export function notCurrent(project: ResolvedProject, dir: string): { name: string; is: Exclude<CurrentLabels["is"], "current">; why: string; seconds?: number }[] {
  return project.tracks.flatMap((t, i) => {
    const meta = trackMeta(project, t, i);
    if (!meta || meta.words.length === 0) return [];
    const l = currentLabels(project, t, meta, dir);
    return l.is === "current" ? [] : [{ name: meta.name, is: l.is, why: l.why, seconds: t.mediaRef.audio?.duration }];
  });
}
/** One line for each of them: `"Don": no labels`. */
export const labelNotes = (project: ResolvedProject, dir: string): string[] => notCurrent(project, dir).map((l) => `"${l.name}": ${l.why}`);

/**
 * Whether a labeling can be read as one: it covers its recording. For what only shows labels, and for the
 * lint rules, whose command prints `labelNotes`. It does not say whether the words are today's; whoever works
 * something out from labels asks `currentLabels`.
 */
export function labelsToDecide(l: Labeling | null): { tilings: Tilings | null; why: string | null } {
  const why = l && (l.refused ?? (l.coverage?.short ? l.coverage.message : null));
  return { tilings: why ? null : (l?.tilings ?? null), why };
}
export const STALE_LABELS = "labels made from older words";

/** The file a track's labels are read from: `trackLabelFile`'s answer, without hashing the track's words
 *  (which pairs them — what a spread batch, re-resolving lazily after every row, avoids) when there is
 *  nothing to choose between: this recording has one keyed file and no old name-keyed one, or no keyed file
 *  at all. Only a choice (words since corrected, a file made before every word was) needs
 *  the key. */
function fileFor(project: ResolvedProject, t: ResolvedProject["tracks"][number], meta: { name: string; words: readonly { w: string; t: number; e: number }[] }, dir: string): string | null {
  const rec = recKey(recordingOf(t.mediaRef));
  const mine = keyedLabelFiles(dir).filter((f) => f.rec === rec);
  const named = nameKeyedFile(dir, labelSlug(meta.name));
  if (mine.length === 1 && !named) return mine[0].file;
  if (mine.length === 0) return named && legacyBelongsTo(project, named.dir, { slug: labelSlug(meta.name), rec }) ? named.file : null;
  return trackLabelFile(project, t, meta, dir).file;
}

/** A track's labeling by `trackMeta` name, for callers that hold only the name (the lint layer,
 *  FST's label routes): the unique track of that name in `project` (see `trackNamed`). */
export function readTrackLabelsByName(project: ResolvedProject, name: TrackName | string, dir: string): Labeling | null {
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
export function labelCoverage(labels: Tiling<TrackT> | null, duration: number | undefined | null): LabelCoverage | null {
  if (!labels?.tiles.length || !duration || !(duration > 0)) return null;
  const coveredTo = labels.end;
  return {
    coveredTo,
    duration,
    short: isShort(coveredTo, duration),
    message: `labels cover 0–${hms(coveredTo)} of ${hms(duration)}`,
  };
}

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
