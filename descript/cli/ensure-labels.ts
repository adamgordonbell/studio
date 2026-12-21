/**
 * ensure-labels.ts — General per-track LABELING producer for a Descript project.
 *
 * Turns each speech-bearing track into the labeling file every consumer reads
 * (FST's /labels route, the lints, eventually build): corrected word anchors +
 * silence/noise ranges in SOURCE time, written to `.labels/<trackSlug>.labels.json`
 * by `python/tile.py` (energy + silero VAD; 0 gross/0 severe vs golden).
 *
 * Generic — no hardcoded per-project WAV map. Per track, the source audio is resolved in priority
 * order, mirroring the build/viewer energy resolvers:
 *   1. a local source WAV name-matched from `sources` (fastest, no network; the
 *      proven path — passed straight to the tiler, byte-identical).
 *   2. else download the track's OWN asset by assetGuid via the `fetcher` and
 *      ffmpeg-decode it to a cached mono WAV (any format → WAV the tiler reads).
 *
 * Freshness: a track is skipped when its label file already exists, its
 * transcript inputs are unchanged, and the label file is newer than its audio —
 * so this is cheap to call as a build pre-step. `force` re-tiles regardless.
 * (`tile.py` also content-hash caches internally; this is the outer guard.)
 *
 * Boundary-respecting: takes a `ResolvedProject` + an optional `AudioFetcher`
 * (assetGuid → file path) — never jwt/projectId. The CLI/build caller supplies
 * the fetcher (`downloadMediaAudio`-bound).
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ResolvedProject } from "../lib/types.js";
import type { AudioFetcher } from "../lib/audio/audio-energy.js";
import { trackMeta } from "../lib/audio/resolve-energy.js";
import { readTrackLabels, labelCoverage, labelsDirFor, LABELS_ROOT } from "../lib/labels.js";
import { localProjectId } from "../lib/project-local-id.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PY_DIR = path.join(HERE, "..", "python");
const PY = path.join(PY_DIR, ".venv", "bin", "python");
const TILE = path.join(HERE, "..", "python", "tile.py");
const SEGMENT_FILL = path.join(HERE, "..", "python", "segment_fill.py");
const IMPRINT_FILL = path.join(HERE, "..", "python", "imprint_fill.py");
// Bump to re-run the (optional) LLM logical-segment pass on unchanged tracks —
// mirrors tile.py's ALGO_VERSION. Change when the skill/prompt materially changes.
const SEGMENT_VERSION = "seg-v1";
// Must match IMPRINT_VERSION in imprint_fill.py (the script's own freshness key).
const IMPRINT_VERSION = "imp-v4";

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 24);

type Meta = NonNullable<ReturnType<typeof trackMeta>>;

/**
 * One track's labeling files and whether their inputs are current: the label file present, the
 * transcript it was tiled from unchanged, and the file COVERING the whole track. Coverage is a
 * separate axis: a file tiled from a partial transcript (mid-transcription) is byte-consistent
 * with the transcript it was built from and newer than the audio, so it stayed "fresh" forever
 * while describing 14% of the recording. Re-tiling is the remedy and it's idempotent, so a short
 * file simply isn't fresh. (The audio's mtime, the last axis, is ensureLabels' own.)
 */
function trackLabelState(dir: string, meta: Meta, t: ResolvedProject["tracks"][number]) {
  const s = slug(meta.name);
  const tx = path.join(dir, `${s}.transcript.json`);
  const out = path.join(dir, `${s}.labels.json`);
  const words = meta.words.map((w) => ({ w: w.w, t: w.t, e: w.e }));
  const txJson = JSON.stringify({ track: meta.name, words }, null, 2);
  const covered = labelCoverage(readTrackLabels(meta.name, dir), t.mediaRef.audio?.duration);
  const inputsFresh = fs.existsSync(out) && fs.existsSync(tx) && fs.readFileSync(tx, "utf8") === txJson && !covered?.short;
  return { s, tx, out, txJson, words, covered, inputsFresh };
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
  execFileSync(py.cmd, [...py.pre, ...args], { stdio: quiet ? "ignore" : "inherit" });
}

/** Can the labels' Python tools run here: uv on the PATH, or an environment made by hand. */
export const labelsPythonPresent = (): boolean => haveUv() || fs.existsSync(PY);

/**
 * The speaker tracks `ensureLabels` would hand to Python, called the way the edit path calls it
 * (`preferExisting`, no `force`): a track whose labeling is not current, or (with `imprint`)
 * whose imprint pass is not at the current version. Read from the labeling files alone, without
 * resolving any audio, so a track with no audio counts too (it would be skipped, not tiled):
 * this errs toward "needs Python". Empty: the op can run without the environment.
 */
export function labelsNeedPython(project: ResolvedProject, opts: { imprint?: boolean; projectId?: string; labelsDir?: string } = {}): string[] {
  const dir = opts.labelsDir ?? labelsDirFor(opts.projectId ?? localProjectId(project.doc));
  const need: string[] = [];
  project.tracks.forEach((t, idx) => {
    const meta = trackMeta(project, t, idx);
    if (!meta || meta.words.length === 0) return;
    const st = trackLabelState(dir, meta, t);
    let fresh = st.inputsFresh;
    if (fresh && opts.imprint) {
      try {
        fresh = JSON.parse(fs.readFileSync(st.out, "utf8")).imprintVersion === IMPRINT_VERSION;
      } catch {
        fresh = false;
      }
    }
    if (!fresh) need.push(meta.name);
  });
  return need;
}

/** ffmpeg-decode any audio file to a cached mono WAV (keyed by file identity).
 *  Used only for the download path — a local source WAV is passed through as-is
 *  so the proven tiling stays byte-identical. */
function decodeToCachedWav(src: string, cacheDir: string): string {
  fs.mkdirSync(cacheDir, { recursive: true });
  const st = fs.statSync(src);
  const key = `${path.basename(src)}-${st.size}-${Math.floor(st.mtimeMs)}`.replace(/[^a-z0-9.-]/gi, "_");
  const out = path.join(cacheDir, `${key}.wav`);
  if (fs.existsSync(out) && fs.statSync(out).size > 0) return out;
  // -f wav: the tmp name has no .wav suffix, so ffmpeg can't infer the format from it
  const tmp = `${out}.tmp-${process.pid}`;
  execFileSync("ffmpeg", ["-v", "error", "-y", "-i", src, "-ac", "1", "-f", "wav", tmp], { maxBuffer: 1 << 30 });
  fs.renameSync(tmp, out);
  return out;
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
  /** Output dir for the labeling files (default: descript/.labels/<projectId>/). */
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
}

export interface EnsureLabelsResult {
  written: LabelIndexEntry[]; // tracks with a current label file (tiled or already fresh)
  retiled: string[]; // track names that actually ran the tiler this call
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
  const segmented: string[] = [];
  const skipped: string[] = [];

  // Prior index.json's audio, keyed by slug — consulted when preferExisting
  // skips the mtime check (see below), so index.json keeps reporting the
  // audio the on-disk labels were actually built from.
  const prevAudioBySlug = new Map<string, string>();
  try {
    const prevIndex = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8"));
    for (const e of prevIndex.tracks ?? []) prevAudioBySlug.set(e.slug, e.audio);
  } catch {
    /* no prior index.json */
  }

  for (let idx = 0; idx < project.tracks.length; idx++) {
    const t = project.tracks[idx];
    const meta = trackMeta(project, t, idx);
    if (!meta) continue; // not a speaker track
    if (meta.words.length === 0) {
      skipped.push(meta.name);
      continue;
    }

    // 1. resolve a WAV the tiler can read: local source first, else download+decode.
    let wav: string | undefined;
    if (opts.fetcher) {
      const guid = t.mediaRef?.assetGuid;
      if (guid) {
        try {
          wav = decodeToCachedWav(await opts.fetcher(guid), audioCache);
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

    const { s, tx, out, txJson, words, covered, inputsFresh } = trackLabelState(dir, meta, t);

    // 2. freshness: label file present, transcript unchanged, newer than the audio, and
    //    COVERING the whole track (trackLabelState has the first, second and last).
    const mtimeFresh = fs.existsSync(out) && fs.statSync(out).mtimeMs >= fs.statSync(wav).mtimeMs;
    const fresh = !opts.force && inputsFresh && (opts.preferExisting || mtimeFresh);
    if (covered?.short) log(`  re-tiling "${meta.name}" — truncated labeling (${covered.message})`);

    // The mtime check wasn't what made this fresh (preferExisting carried it) —
    // the labels were built from a different audio resolution than `wav`, so
    // report the audio index.json already had rather than the one just resolved.
    const audio = fresh && !mtimeFresh && prevAudioBySlug.has(s) ? prevAudioBySlug.get(s)! : wav;
    const entry: LabelIndexEntry = {
      name: meta.name,
      slug: s,
      audio,
      file: path.basename(out),
      words: words.length,
    };
    // 3. run the tiler unless the label file is already fresh.
    let didRetile = false;
    if (fresh) {
      log(`  fresh "${meta.name}" — ${path.basename(out)}`);
    } else {
      // The transcript file is what says "these labels are for these words". It takes its
      // place only once the tiler has succeeded: written first, a tiler that failed (or was
      // never installed) left old labels beside a new transcript, which reads as fresh.
      const txNew = `${tx}.tmp-${process.pid}`;
      fs.writeFileSync(txNew, txJson);
      log(`\n=== tiling "${meta.name}" (${words.length} words) ===`);
      try {
        runPython([TILE, wav, txNew, "-o", out], opts.quiet);
        fs.renameSync(txNew, tx);
      } finally {
        fs.rmSync(txNew, { force: true });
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
      let impFresh = false;
      if (!didRetile && !opts.force) {
        try {
          impFresh = JSON.parse(fs.readFileSync(out, "utf8")).imprintVersion === IMPRINT_VERSION;
        } catch {
          /* unreadable → re-run below */
        }
      }
      if (impFresh) {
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

  fs.writeFileSync(
    path.join(dir, "index.json"),
    JSON.stringify({ project: opts.projectId ?? null, tracks: written }, null, 2),
  );
  return { written, retiled, segmented, skipped, dir };
}
