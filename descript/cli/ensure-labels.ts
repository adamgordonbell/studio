/**
 * ensure-labels.ts — General per-track LABELING producer for a Descript project.
 *
 * Turns each speech-bearing track's recording into the labeling file every consumer reads
 * (FST's /labels route, the lints, eventually build): corrected word anchors +
 * silence/noise ranges in SOURCE time, written to `<LABELS_ROOT>/<projectId>/<slug>.<rec>-<words>.labels.json`
 * (keyed by recording + word list: lib/labels.ts `trackLabelFile`)
 * by `python/tile.py` (energy + silero VAD; 0 gross/0 severe vs golden).
 *
 * Generic — no hardcoded per-project WAV map. Per track, the source audio is resolved in priority
 * order, mirroring the build/viewer energy resolvers:
 *   1. a local source WAV name-matched from `sources` (fastest, no network; the
 *      proven path — passed straight to the tiler, byte-identical).
 *   2. else download the track's OWN asset by assetGuid via the `fetcher` and
 *      ffmpeg-decode it to a cached mono WAV (any format → WAV the tiler reads).
 *
 * Freshness: a track is skipped when `trackLabelFile` finds a current file for it (its transcript
 * sidecar beside it), and that file is newer than its audio —
 * so this is cheap to call as a build pre-step. `force` re-tiles regardless.
 * (`tile.py` also content-hash caches internally; this is the outer guard.)
 * A file another version of the tiler made is used, and said to be one: the file says which made it.
 *
 * Boundary-respecting: takes a `ResolvedProject` + an optional `AudioFetcher`
 * (assetGuid → file path) — never jwt/projectId. The CLI/build caller supplies
 * the fetcher (`downloadMediaAudio`-bound).
 */

import { commandLine, fillIn, PROJECT } from "../lib/command-line.js";
import { audioSlotPath } from "../lib/audio-cache-dir.js";
import { RELABEL_HINT, relabelTime } from "../lib/relabel-hint.js";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ResolvedProject } from "../lib/types.js";
import type { AudioFetcher } from "../lib/audio/audio-energy.js";
import { trackMeta } from "../lib/audio/resolve-energy.js";
import {
  currentLabels,
  labelCoverage,
  CHECKOUT_LABELS,
  labelsDirFor,
  LABELS_ROOT,
  oldFolderOf,
  labelWordList,
  recordedWords,
  trackLabelFile,
  trackLabelKey,
  readLabelFile,
  keyedLabelFiles,
  legacyBelongsTo,
  legacyWordsHash,
  notCurrent,
} from "../lib/labels.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { localProjectId } from "../lib/project-local-id.js";
import { must } from "../lib/maps.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PY_DIR = path.join(HERE, "..", "python");
const PY = path.join(PY_DIR, ".venv", "bin", "python");
const TILE = path.join(HERE, "..", "python", "tile.py");
const SEGMENT_FILL = path.join(HERE, "..", "python", "segment_fill.py");
const IMPRINT_FILL = path.join(HERE, "..", "python", "imprint_fill.py");
/** The version of the tiler here: a constant of tile.py, which it writes into each labeling (`LabelOrigin.tiler`). */
const TILER_VERSION = must(/^ALGO_VERSION = "([^"]+)"/m.exec(fs.readFileSync(TILE, "utf8")), `ALGO_VERSION in ${TILE}`)[1];
// Bump to re-run the (optional) LLM logical-segment pass on unchanged tracks —
// mirrors tile.py's ALGO_VERSION. Change when the skill/prompt materially changes.
const SEGMENT_VERSION = "seg-v1";
// Must match IMPRINT_VERSION in imprint_fill.py (the script's own freshness key).
const IMPRINT_VERSION = "imp-v4";

type Meta = NonNullable<ReturnType<typeof trackMeta>>;
type Track = ResolvedProject["tracks"][number];

/**
 * One track's labeling files and whether they are current: the file `trackLabelFile` (lib/labels.ts)
 * calls current, with its transcript sidecar, COVERING the whole recording. What is tiled is the recording's
 * words, all of them: the track's own edits have no part in it.
 * Coverage is a separate axis: a file tiled from a partial transcript (mid-transcription) is
 * consistent with the words it was built from and newer than the audio, so it stayed "fresh"
 * forever while describing 14% of the recording. Re-tiling is the remedy and it's idempotent,
 * so a short file simply isn't fresh. (The audio's mtime, the last axis, is ensureLabels' own.)
 *
 * `out`/`tx` are where this track's labeling lives when current: the found file (an old
 * name-keyed one whose words match counts, until `adoptLegacyLabels` renames it). `keyed` is where a tiling
 * writes it, which is another name when the found file was made from fewer words. `older`: the file readers
 * have until then.
 */
function trackLabelState(project: ResolvedProject, dir: string, meta: Meta, t: Track) {
  const found = trackLabelFile(project, t, meta, dir);
  const { key } = found;
  const current = found.state === "current" && found.file !== null && !found.file.endsWith(".gz");
  const keyed = { out: path.join(dir, `${key.stem}.labels.json`), tx: path.join(dir, `${key.stem}.transcript.json`) };
  const out = (current ? found.file : null) ?? keyed.out;
  const tx = (current ? found.sidecar : null) ?? keyed.tx;
  const words = labelWordList(recordedWords(t));
  // the hash goes into the labeling, which so says what it was made from (LabelOrigin)
  const txJson = JSON.stringify({ track: meta.name, wordsHash: key.words, words }, null, 2);
  const read = current ? readLabelFile(out) : null;
  const covered = labelCoverage(read?.tiling ?? null, t.mediaRef.audio?.duration);
  const why = read?.refused ?? (covered?.short ? `truncated labeling (${covered.message})` : null);
  const inputsFresh = current && fs.existsSync(tx) && !why;
  return { s: key.slug, tx, out, keyed, older: found.file, txJson, words, origin: read?.origin, why, inputsFresh };
}

/**
 * Rename the old name-keyed labelings (`<slug>.labels.json` + `<slug>.transcript.json`, before
 * keys carried the recording and the words) to their keyed names, so they are found as current
 * by the track they were tiled for — no re-tile. The words part of the new name is the hash of
 * the words the sidecar holds (what the file was made from), and the recording part is the one
 * recording every track of that name plays (`legacyBelongsTo`); a name shared by tracks on
 * DIFFERENT recordings can't say whose audio it describes, and is left where it is (and not
 * read). A plain file only: a `.gz` is a committed fixture, which no command rewrites.
 */
export function adoptLegacyLabels(project: ResolvedProject, dir: string, log: (m: string) => void = () => {}): string[] {
  const moved: string[] = [];
  const seen = new Set<string>();
  project.tracks.forEach((t, idx) => {
    const meta = trackMeta(project, t, idx);
    if (!meta) return;
    const key = trackLabelKey(t, meta);
    if (seen.has(key.slug)) return;
    seen.add(key.slug);
    const legacy = path.join(dir, `${key.slug}.labels.json`);
    const sidecar = path.join(dir, `${key.slug}.transcript.json`);
    if (!fs.existsSync(legacy) || !legacyBelongsTo(project, dir, key)) return;
    const words = legacyWordsHash(sidecar);
    if (!words) return; // no record of the words it was made from: leave it, a tiling replaces it
    const stem = `${key.slug}.${key.rec}-${words}`;
    const to = path.join(dir, `${stem}.labels.json`);
    if (fs.existsSync(to)) return;
    try {
      fs.renameSync(sidecar, path.join(dir, `${stem}.transcript.json`));
      fs.renameSync(legacy, to);
    } catch {
      return; // another process got there first
    }
    moved.push(stem);
    log(`  adopted ${key.slug}.labels.json → ${stem}.labels.json`);
  });
  return moved;
}

/**
 * Copy into the store what the checkout's old folder has and it lacks (`oldFolderOf`), times kept: the
 * newest file of a recording stays the newest, and a file older than its audio stays older. The old
 * folder is left as it is.
 */
export function adoptCheckoutLabels(dir: string, from: string | undefined = oldFolderOf(dir), log: (m: string) => void = () => {}): string[] {
  if (!from || !fs.existsSync(from)) return [];
  const copied: string[] = [];
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, e.name), to = path.join(dir, e.name);
    if (!e.isFile() || e.name.includes(".tmp-") || fs.existsSync(to)) continue;
    const st = fs.statSync(src), tmp = `${to}.tmp-${process.pid}`;
    fs.copyFileSync(src, tmp);
    fs.utimesSync(tmp, st.atime, st.mtime);
    fs.renameSync(tmp, to);
    copied.push(e.name);
  }
  if (copied.length) log(`  copied ${copied.length} label file(s) from ${from} to ${dir}`);
  return copied;
}

/** Labelings of words a track had before, per recording: an undo gives those words back, and another
 *  checkout or a sandbox of the project can be at them now. */
const KEEP_OLDER = 8;
/** days — and none older than this */
const KEEP_DAYS = 30;

/**
 * Delete labelings no track is likely to use again, so the content-addressed folder stays bounded (one file
 * per recording + word list ever tiled, ~10 MB each on a long episode). Judged on the WHOLE document (both
 * twins, whatever the scope): a file is kept when it is current for some track, when it is the newest file
 * of a recording that still has a track without a current file of its own (what readers have until a
 * re-tile), or when it is one of the recording's `KEEP_OLDER` newest others and under `KEEP_DAYS` old. The
 * rest go (labels + sidecar). Old name-keyed files, `.gz` fixtures and the checkout's old folder are not touched.
 */
export function pruneLabels(project: ResolvedProject, dir: string, log: (m: string) => void = () => {}, now = Date.now()): string[] {
  const whole = project.scope ? resolveProject(project.doc) : project;
  const currentIds = new Set<string>();
  const recsWithoutCurrent = new Set<string>();
  const files = keyedLabelFiles(dir).filter((f) => path.dirname(f.file) === dir);
  whole.tracks.forEach((t, idx) => {
    const meta = trackMeta(whole, t, idx);
    if (!meta || meta.words.length === 0) return;
    const { key, state, words } = trackLabelFile(whole, t, meta, dir);
    currentIds.add(key.id);
    if (state === "current") currentIds.add(`${key.rec}-${words}`);
    else recsWithoutCurrent.add(key.rec);
  });
  // the stale fallback a reader takes for a track without its own file: the newest per recording
  const fallback = new Set<string>();
  for (const rec of recsWithoutCurrent) {
    const newest = files.filter((f) => f.rec === rec && !f.file.endsWith(".gz")).sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
    if (newest) fallback.add(newest.file);
  }
  const removed: string[] = [], others = new Map<string, number>();
  for (const f of [...files].sort((a, b) => b.mtimeMs - a.mtimeMs)) {
    if (f.file.endsWith(".gz") || currentIds.has(f.id) || fallback.has(f.file)) continue;
    const n = (others.get(f.rec) ?? 0) + 1;
    others.set(f.rec, n);
    if (n <= KEEP_OLDER && now - f.mtimeMs < KEEP_DAYS * 86_400_000) continue;
    fs.rmSync(f.file, { force: true });
    fs.rmSync(f.file.replace(/\.labels\.json$/, ".transcript.json"), { force: true });
    removed.push(path.basename(f.file));
    log(`  pruned ${path.basename(f.file)} (no track has these words now)`);
  }
  return removed;
}

/** The Python environment the tiler and the imprint pass run in (made by uv; see `labelsPython`). */
export const LABELS_PYTHON = PY;

let uvOnPath: boolean | undefined;
const haveUv = (): boolean => {
  if (uvOnPath === undefined) {
    try {
      execFileSync("uv", ["--version"], { stdio: "ignore" });
      uvOnPath = true;
    } catch {
      uvOnPath = false;
    }
  }
  return uvOnPath;
};

/**
 * How to start a Python script of `python/`: through uv, which makes or repairs `python/.venv`
 * from `python/pyproject.toml` + `uv.lock` on the way, so there is no setup step to have missed.
 * Without uv, an environment someone made by hand at `python/.venv` is used as it is. Neither:
 * an error that says what to install.
 */
export function labelsPython(): { cmd: string; pre: string[] } {
  if (haveUv()) return { cmd: "uv", pre: ["run", "--quiet", "--project", PY_DIR, "python"] };
  if (fs.existsSync(PY)) return { cmd: PY, pre: [] };
  throw new Error(`the labels' Python tools need uv (https://docs.astral.sh/uv/), which is not installed, and there is no environment at ${PY}`);
}

function runPython(args: string[], quiet: boolean | undefined): void {
  const py = labelsPython();
  // the tiler keeps its work beside the labels, so a re-tile from any checkout does only what is new
  const env = { ...process.env, STUDIO_TILE_CACHE: process.env.STUDIO_TILE_CACHE ?? path.join(LABELS_ROOT, ".tile") };
  execFileSync(py.cmd, [...py.pre, ...args], { stdio: quiet ? "ignore" : "inherit", env });
}

/** Can the labels' Python tools run here: uv on the PATH, or an environment made by hand. */
export const labelsPythonPresent = (): boolean => haveUv() || fs.existsSync(PY);

/**
 * The speaker tracks `ensureLabels` would hand to Python, called the way the edit path calls it
 * (`preferExisting`, no `force`): a track whose labeling is not current, or (with `imprint`)
 * whose imprint pass is not at the current version. Read from the labeling files alone, without
 * resolving any audio, so a track with no audio counts too (it would be skipped, not tiled):
 * this errs toward "needs Python". Empty: the op can run without the environment. `onlyOlder`: for an op
 * that refreshes the labels there are and goes on without the ones there are not.
 */
export function labelsNeedPython(project: ResolvedProject, opts: { imprint?: boolean; projectId?: string; labelsDir?: string; onlyOlder?: boolean } = {}): string[] {
  const dir = opts.labelsDir ?? labelsDirFor(opts.projectId ?? localProjectId(project.doc));
  if (opts.onlyOlder) return notCurrent(project, dir).filter((l) => l.is !== "missing").map((l) => l.name);
  const need: string[] = [];
  project.tracks.forEach((t, idx) => {
    const meta = trackMeta(project, t, idx);
    if (!meta || meta.words.length === 0) return;
    const st = trackLabelState(project, dir, meta, t);
    if (!st.inputsFresh || (opts.imprint && st.origin?.imprint !== IMPRINT_VERSION)) need.push(meta.name);
  });
  return need;
}

/** Where the mono WAV of an audio file is kept (`out`, named by the file's identity), and it, if it is there. */
function decodedWav(src: string, cacheDir: string): { out: string; made?: string } {
  const st = fs.statSync(src);
  const key = `${path.basename(src)}-${st.size}-${Math.floor(st.mtimeMs)}`.replace(/[^a-z0-9.-]/gi, "_");
  const out = path.join(cacheDir, `${key}.wav`);
  // one decoded before the store moved is used where it is
  const old = path.join(CHECKOUT_LABELS, ".audio-cache", `${key}.wav`);
  return { out, made: [out, old].find((f) => fs.existsSync(f) && fs.statSync(f).size > 0) };
}

/** ffmpeg-decode any audio file to a cached mono WAV (keyed by file identity).
 *  Used only for the download path — a local source WAV is passed through as-is
 *  so the proven tiling stays byte-identical. */
function decodeToCachedWav(src: string, cacheDir: string): string {
  const { out, made } = decodedWav(src, cacheDir);
  if (made) return made;
  fs.mkdirSync(cacheDir, { recursive: true });
  // -f wav: the tmp name has no .wav suffix, so ffmpeg can't infer the format from it
  const tmp = `${out}.tmp-${process.pid}`;
  execFileSync("ffmpeg", ["-v", "error", "-y", "-i", src, "-ac", "1", "-f", "wav", tmp], { maxBuffer: 1 << 30 });
  fs.renameSync(tmp, out);
  return out;
}

/** chunks of ten minutes, each about 20 s of work: an edit at a chunk's edge moves it */
const QUICK_CHUNKS = 1;
/** python/tile.py: more sound to measure than it was allowed */
const TOO_MUCH_SOUND = 3;

/** The fields of a word tile that are the imprint pass's (python/imprint_fill.py). */
const IMPRINT_FIELDS = ["imprint", "imprintOk", "startR", "startDbR", "endR", "endDbR"] as const;
/** Give the words of a new labeling that the older one has at the same place what the imprint pass said of
 *  them there. The file does not claim the pass: the next run of it is a whole one. */
export function carryImprint(older: string, out: string): void {
  type File = { labels: ({ kind: string; w: string; start: number; end: number } & Record<string, unknown>)[] };
  const read = (f: string) => JSON.parse(fs.readFileSync(f, "utf8")) as File;
  const at = (l: File["labels"][number]) => `${l.w}|${l.start}|${l.end}`;
  const was = new Map(read(older).labels.filter((l) => IMPRINT_FIELDS.some((k) => k in l)).map((l) => [at(l), l]));
  if (was.size === 0) return;
  const now = read(out);
  for (const l of now.labels) {
    const had = l.kind === "word" ? was.get(at(l)) : undefined;
    if (had) for (const k of IMPRINT_FIELDS) if (k in had) l[k] = had[k];
  }
  fs.writeFileSync(out, JSON.stringify(now));
}

export interface EnsureLabelsOpts {
  /** Download a track's asset by assetGuid → file path (e.g. downloadMediaAudio-bound). */
  fetcher?: AudioFetcher;
  /** Re-tile every track even if its label file looks fresh. */
  force?: boolean;
  /** Also run the optional LLM logical-segment pass (coarse thought-groups) and
   *  merge `logicalSegments` into each labels file. Slow (per-track `claude -p`),
   *  so opt-in; guarded by its own freshness/version check. */
  segments?: boolean;
  /** Also run the voice-imprint pass (python/imprint_fill.py): per-word `imprint`/
   *  `imprintOk` on filler-lexicon words, behind conf=rescued in detectFillers.
   *  A few minutes of DTW per track, so opt-in; own freshness/version guard. */
  imprint?: boolean;
  /** Trust an existing label file whose transcript inputs are unchanged, even if
   *  the resolved audio looks newer. The edit path sets this: a just-downloaded
   *  re-decode always has a fresh mtime, and silently re-tiling reviewed labels
   *  from a DIFFERENT audio source would shift every span the ignores are keyed
   *  to (this happened on a real episode, 2026-07-15). Explicit re-labels use `force`. */
  preferExisting?: boolean;
  /** Make again only labels made from older words, and of those only the ones that take seconds: the audio is
   *  on disk and decoded, and at most `QUICK_CHUNKS` of its chunks need their sound measured. The rest are
   *  `skipped`. Nothing is downloaded. */
  quick?: boolean;
  /** Output dir for the labeling files (default: `labelsDirFor`). */
  labelsDir?: string;
  /** Stored in index.json so consumers can sanity-check the project. */
  projectId?: string;
  quiet?: boolean;
}

export interface LabelIndexEntry {
  name: string;
  slug: string;
  audio: string;
  file: string;
  words: number;
  /** the version of the tiler that made the file; absent when nobody wrote it down */
  tiler?: string;
}

export interface EnsureLabelsResult {
  written: LabelIndexEntry[]; // tracks with a current label file (tiled or already fresh)
  retiled: string[]; // track names that actually ran the tiler this call
  oldTiler: string[]; // track names whose file another version of the tiler made (used all the same)
  segmented: string[]; // track names that ran the logical-segment pass this call
  skipped: string[]; // track names with no resolvable audio / no words
  dir: string;
}

/**
 * Ensure every speech-bearing track in `project` has a current labeling file.
 * Idempotent and cheap to call repeatedly (freshness guard) — safe as a build
 * pre-step. Returns what was written / retiled / skipped.
 */
export async function ensureLabels(project: ResolvedProject, opts: EnsureLabelsOpts = {}): Promise<EnsureLabelsResult> {
  // Per-project folder (see LABELS_ROOT); the decoded-audio cache is keyed by asset guid, so
  // it stays shared at the root rather than being re-downloaded per project.
  const dir = opts.labelsDir ?? labelsDirFor(opts.projectId ?? localProjectId(project.doc));
  const audioCache = opts.labelsDir ? path.join(dir, ".audio-cache") : path.join(LABELS_ROOT, ".audio-cache");
  const log = opts.quiet ? () => {} : (m: string) => console.log(m);
  fs.mkdirSync(dir, { recursive: true });

  const written: LabelIndexEntry[] = [];
  const retiled: string[] = [];
  const oldTiler: string[] = [];
  const segmented: string[] = [];
  const skipped: string[] = [];

  adoptCheckoutLabels(dir, undefined, log);
  // Prior index.json's audio, keyed by file (and, for an index written before files were keyed
  // by recording + words, by slug) — consulted when preferExisting skips the mtime check (see
  // below), so index.json keeps reporting the audio the on-disk labels were actually built from.
  const prevAudio = new Map<string, string>();
  const prev = new Map<string, LabelIndexEntry>();
  try {
    const prevIndex = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8"));
    for (const e of prevIndex.tracks ?? []) {
      prevAudio.set(e.file, e.audio);
      prev.set(e.file, e);
      if (e.file === `${e.slug}.labels.json`) prevAudio.set(`slug:${e.slug}`, e.audio);
    }
  } catch {
    /* no prior index.json */
  }
  // Old name-keyed files become keyed ones before anything is judged (no re-tile for them).
  adoptLegacyLabels(project, dir, log);

  const tiled = new Set<string>(); // tracks on one recording share its file
  for (let idx = 0; idx < project.tracks.length; idx++) {
    const t = project.tracks[idx];
    const meta = trackMeta(project, t, idx);
    if (!meta) continue; // not a speaker track
    if (meta.words.length === 0) {
      skipped.push(meta.name);
      continue;
    }

    if (opts.quick && currentLabels(project, t, meta, dir).is !== "older") continue;

    // 1. resolve a WAV the tiler can read: local source first, else download+decode.
    let wav: string | undefined;
    if (opts.fetcher) {
      const guid = t.mediaRef?.assetGuid;
      if (guid) {
        try {
          const audio = await opts.fetcher(guid);
          wav = opts.quick ? must(decodedWav(audio, audioCache).made, "decoded audio") : decodeToCachedWav(audio, audioCache);
        } catch (e) {
          log(`  skip "${meta.name}" — audio unavailable (${(e as Error).message})`);
          skipped.push(meta.name);
          continue;
        }
      }
    }
    if (!wav || !fs.existsSync(wav)) {
      log(`  skip "${meta.name}" — no audio for its asset`);
      skipped.push(meta.name);
      continue;
    }

    const st = trackLabelState(project, dir, meta, t);
    const { s, txJson, words, origin, why, inputsFresh } = st;

    // 2. freshness: label file present, transcript unchanged, newer than the audio, and
    //    COVERING the whole track (trackLabelState has the first, second and last).
    const mtimeFresh = fs.existsSync(st.out) && fs.statSync(st.out).mtimeMs >= fs.statSync(wav).mtimeMs;
    const fresh = tiled.has(st.keyed.out) || (!opts.force && inputsFresh && (opts.preferExisting || mtimeFresh));
    const { out, tx } = fresh ? st : st.keyed;
    if (why) log(`  re-tiling "${meta.name}" — ${why}`);

    // The mtime check wasn't what made this fresh (preferExisting carried it) —
    // the labels were built from a different audio resolution than `wav`, so
    // report the audio index.json already had rather than the one just resolved.
    const audioThen = prevAudio.get(path.basename(out)) ?? prevAudio.get(`slug:${s}`);
    const audio = fresh && !mtimeFresh && audioThen ? audioThen : wav;
    const entry: LabelIndexEntry = {
      name: meta.name,
      slug: s,
      audio,
      file: path.basename(out),
      words: words.length,
      tiler: fresh ? (origin?.tiler ?? prev.get(path.basename(out))?.tiler) : TILER_VERSION,
    };
    // 3. run the tiler unless the label file is already fresh.
    let didRetile = false;
    if (fresh) {
      log(`  fresh "${meta.name}" — ${path.basename(out)}`);
      if (entry.tiler !== TILER_VERSION) {
        oldTiler.push(meta.name);
        log(`  ⚠ "${meta.name}" was labelled by ${entry.tiler ?? "an unknown version of the tiler"}, this is ${TILER_VERSION}: ${commandLine("label", opts.projectId ?? PROJECT, { flags: { force: true } })} makes it again`);
      }
    } else {
      // The file's name says "these labels are for these words", so it takes its place only
      // once the tiler has succeeded (the tiler writes in place; a failed or killed run must not
      // leave a half file under a current name), and the transcript beside it first.
      const txNew = `${tx}.tmp-${process.pid}`;
      const outNew = `${out}.tmp-${process.pid}`;
      fs.writeFileSync(txNew, txJson);
      log(`\n=== tiling "${meta.name}" (${words.length} words) ===`);
      try {
        runPython([TILE, wav, txNew, "-o", outNew, ...(opts.quick ? ["--new-sound", String(QUICK_CHUNKS)] : [])], opts.quiet);
        if (!opts.imprint && st.older) carryImprint(st.older, outNew);
        fs.renameSync(txNew, tx);
        fs.renameSync(outNew, out);
        tiled.add(out);
      } catch (e) {
        if (!opts.quick || (e as { status?: number }).status !== TOO_MUCH_SOUND) throw e;
        skipped.push(meta.name);
        continue;
      } finally {
        fs.rmSync(txNew, { force: true });
        fs.rmSync(outNew, { force: true });
      }
      retiled.push(meta.name);
      didRetile = true;
    }

    // 4. optional LLM logical-segment pass — coarse thought-groups merged into
    //    the labels file. Own freshness guard: skip when the labels already
    //    carry logicalSegments at the current SEGMENT_VERSION and the tiling
    //    didn't just change (a retile moves words, invalidating the segments).
    if (opts.segments) {
      let segFresh = false;
      if (!didRetile && !opts.force) {
        try {
          const lj = JSON.parse(fs.readFileSync(out, "utf8"));
          segFresh = Array.isArray(lj.logicalSegments) && lj.logicalSegmentsVersion === SEGMENT_VERSION;
        } catch {
          /* unreadable → re-run below */
        }
      }
      if (segFresh) {
        log(`  segments fresh "${meta.name}"`);
      } else {
        log(`\n=== logical-segment pass "${meta.name}" ===`);
        const segArgs = [SEGMENT_FILL, out, "--version", SEGMENT_VERSION];
        if (didRetile) segArgs.push("--fresh"); // words moved → regenerate the .dots
        runPython(segArgs, opts.quiet);
        segmented.push(meta.name);
      }
    }

    // 5. optional voice-imprint pass — per-word exemplar-match scores merged into
    //    the labels file (conf=rescued's acoustic evidence). Own freshness guard
    //    inside the script (imprintVersion); a retile always re-runs it (words moved).
    if (opts.imprint) {
      if (!didRetile && !opts.force && origin?.imprint === IMPRINT_VERSION) {
        log(`  imprint fresh "${meta.name}"`);
      } else {
        log(`\n=== voice-imprint pass "${meta.name}" ===`);
        const impArgs = [IMPRINT_FILL, out, wav];
        if (didRetile || opts.force) impArgs.push("--force");
        runPython(impArgs, opts.quiet);
      }
    }

    written.push(entry);
  }

  pruneLabels(project, dir, log);
  // A file of a track not labelled this time (another twin's, or its audio could not be had) keeps its entry.
  const others = [...prev.values()].filter((e) => !written.some((w) => w.file === e.file) && fs.existsSync(path.join(dir, e.file)));
  fs.writeFileSync(
    path.join(dir, "index.json"),
    JSON.stringify({ project: opts.projectId ?? null, tracks: [...written, ...others] }, null, 2),
  );
  return { written, retiled, oldTiler, segmented, skipped, dir };
}

/**
 * After a saved edit of words: the labels it made old, made again when that takes seconds (`quick`), and a line
 * for each it left, with how long it takes. The edit is saved, so nothing here fails it.
 */
export async function labelsAfterWords(project: ResolvedProject, projectId: string, opts: Pick<EnsureLabelsOpts, "fetcher" | "labelsDir"> = {}): Promise<void> {
  const dir = opts.labelsDir ?? labelsDirFor(projectId);
  const older = () => notCurrent(project, dir).filter((l) => l.is === "older");
  try {
    if (older().length === 0) return;
    let failed = "";
    try {
      const onDisk: AudioFetcher = async (guid) => audioSlotPath(guid); // no download: a slot with nothing in it is an error
      const { retiled } = await ensureLabels(project, { fetcher: onDisk, ...opts, projectId, quick: true, quiet: true });
      if (retiled.length) console.log(`   Labels made again for the new words: ${retiled.join(", ")}`);
    } catch (e) {
      failed = ` (${(e as Error).message.split("\n")[0]})`;
    }
    // twins name a speaker once each
    for (const line of new Set(older().map((l) => `   ⚠ ${l.name}: ${l.why}${failed} — ${RELABEL_HINT}${relabelTime(l.seconds)}`))) console.log(fillIn(line, { project: projectId }));
  } catch (e) {
    console.warn(`   (the edit is saved, but its labels could not be looked at: ${(e as Error).message})`);
  }
}
