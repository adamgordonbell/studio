// What a new-layout project keeps in git so a re-render gives the same video (docs/architecture.md § Video project structure):
//
//   media/…/host.mp4          the recording (DVC)
//   media/…/host.words.json   its Whisper word timings — a paid call that never answers the same way twice, and
//                             every cue hangs on it
//   media/…/host.faces.json   its face positions — crops and zooms follow them; a new detector would move them.
//                             Found over the whole file; a VIDEO with edits= scans only its cut, and that is
//                             host.<script>.faces.json, so two scripts cutting one recording each keep their own
//   lock/<script>.composition.json   what the script compiled to, written on every compile: `git diff lock/` is
//                             the review of what moved
//
// Each sidecar names the video it came from by hash. The cache (~/.studio-cache/…/out) keeps its working copies;
// these files are the record. A sidecar for another version of the video is left alone and reported.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { videoHash } from "./lib/cache";
import { currentScript, findProjectRoot, isNewLayout } from "./project";

type Kind = "words" | "faces";

/**
 * The sidecar of a video in a new-layout project (`host.mp4` → `host.words.json`), or null outside one. `key` names
 * one of several for the same video (`host.<key>.faces.json`): the face positions of one script's cut.
 */
export function sidecarPath(video: string, kind: Kind, key?: string): string | null {
  const abs = path.resolve(video);
  if (!findProjectRoot(path.dirname(abs))) return null;
  const stem = path.basename(abs, path.extname(abs));
  return path.join(path.dirname(abs), key ? `${stem}.${key}.${kind}.json` : `${stem}.${kind}.json`);
}

/** Whether a video has face positions kept with the project, for the whole file or for any script's cut. */
export function hasFacesSidecar(video: string): boolean {
  const abs = path.resolve(video);
  const stem = path.basename(abs, path.extname(abs));
  try {
    return readdirSync(path.dirname(abs)).some((f) => f.startsWith(`${stem}.`) && f.endsWith(".faces.json"));
  } catch {
    return false;
  }
}

interface Sidecar {
  video: string;
  hash: string;
  data: unknown;
}

function readSidecar(file: string): Sidecar | null {
  try {
    const s = JSON.parse(readFileSync(file, "utf-8")) as Sidecar;
    return s.hash && s.data !== undefined ? s : null;
  } catch {
    return null;
  }
}

/**
 * JSON with every array of objects one element per line: a re-transcribe or a nudged word diffs as the lines that
 * changed, not as a wall (pretty-printing puts each word over seven lines; one line makes the whole file one change).
 */
export function lineJson(v: unknown, indent = ""): string {
  if (Array.isArray(v)) {
    if (v.length === 0) return "[]";
    const inner = indent + "  ";
    return "[\n" + v.map((x) => inner + JSON.stringify(x)).join(",\n") + "\n" + indent + "]";
  }
  if (v && typeof v === "object") {
    const inner = indent + "  ";
    const keys = Object.entries(v as Record<string, unknown>).map(
      ([k, x]) => `${inner}${JSON.stringify(k)}: ${lineJson(x, inner)}`,
    );
    return "{\n" + keys.join(",\n") + "\n" + indent + "}";
  }
  return JSON.stringify(v);
}

function writeSidecar(file: string, video: string, hash: string, data: unknown): void {
  const next = lineJson({ video: path.basename(video), hash, data }) + "\n";
  if (existsSync(file) && readFileSync(file, "utf-8") === next) return;
  writeFileSync(file, next);
  console.log(`→ ${path.relative(process.cwd(), file) || file}: kept with the project`);
}

const sameJson = (a: string, b: unknown) => {
  try {
    return JSON.stringify(JSON.parse(a)) === JSON.stringify(b);
  } catch {
    return false;
  }
};

/**
 * Keep the word timings and the cache's source-transcript.json in step. The sidecar wins: a fresh cache (another
 * machine, a cleared cache) gets the project's transcript back instead of a new Whisper pass. A cache transcript
 * with no sidecar (just transcribed, or made before sidecars) is written out to one.
 *
 * `videos` are the script's recordings, the primary first. The transcript is usually of the primary, but not
 * always: a project whose main track is a carrier (a plain frame with the audio) was transcribed from the camera,
 * so the sidecar goes beside whichever recording the cache's transcript names by hash.
 */
export function syncWordsSidecar(videos: string | string[], outDir: string): void {
  const list = (Array.isArray(videos) ? videos : [videos]).filter((v) => sidecarPath(v, "words") && existsSync(v));
  if (!list.length) return;
  const cachePath = path.join(outDir, "source-transcript.json");
  const hashPath = path.join(outDir, "source-transcript.videohash");
  const cacheHash = existsSync(hashPath) ? readFileSync(hashPath, "utf-8").trim() : undefined;
  // hash a video only when the cheap checks disagree (it reads the whole file)
  const hashes = new Map<string, string>();
  const hashOf = (v: string) => hashes.get(v) ?? hashes.set(v, videoHash(path.resolve(v))).get(v)!;

  // a sidecar that matches the cache, or its own video: restore from it
  for (const v of list) {
    const file = sidecarPath(v, "words")!;
    const side = readSidecar(file);
    if (!side || !(side.hash === cacheHash || side.hash === hashOf(v))) continue;
    if (!existsSync(cachePath) || !sameJson(readFileSync(cachePath, "utf-8"), side.data)) {
      mkdirSync(outDir, { recursive: true });
      writeFileSync(cachePath, JSON.stringify(side.data, null, 2));
      writeFileSync(hashPath, side.hash);
      console.log(`→ word timings from ${path.basename(file)}`);
    }
    return;
  }
  // a cache transcript: kept beside the recording it is of
  if (existsSync(cachePath)) {
    const v = cacheHash ? list.find((x) => hashOf(x) === cacheHash) : list[0];
    if (v) {
      const file = sidecarPath(v, "words")!;
      if (readSidecar(file))
        console.warn(`⚠ ${path.basename(file)} was for another version of ${path.basename(v)}: replaced`);
      writeSidecar(file, v, hashOf(v), JSON.parse(readFileSync(cachePath, "utf-8")));
      return;
    }
  }
  for (const v of list) {
    const file = sidecarPath(v, "words")!;
    if (readSidecar(file))
      console.warn(
        `⚠ ${path.basename(file)} is for another version of ${path.basename(v)}: re-transcribe (just init) to replace it`,
      );
  }
}

/**
 * Faces, the same way, inside detectFaces (which knows the hash: the picture, plus the cut when only the cut is
 * scanned). A cut's face positions are the script's own (`script`: `host.<script>.faces.json`), since another
 * script can cut the same recording differently; before they were, a cut's went in `host.faces.json` too, so that
 * is read as well, and a script whose cut it holds keeps using it. Returns true when a sidecar supplied the
 * cache's file, so detection can be skipped.
 */
export function restoreFacesSidecar(
  video: string,
  hash: string,
  fbPath: string,
  hashPath: string,
  script?: string,
): boolean {
  const files = [script ? sidecarPath(video, "faces", script) : null, sidecarPath(video, "faces")];
  for (const file of files) {
    const side = file ? readSidecar(file) : null;
    if (side?.hash !== hash) continue;
    if (!existsSync(fbPath) || !sameJson(readFileSync(fbPath, "utf-8"), side.data)) {
      mkdirSync(path.dirname(fbPath), { recursive: true });
      writeFileSync(fbPath, JSON.stringify(side.data, null, 2));
      console.log(`→ face positions from ${path.basename(file!)}`);
    }
    writeFileSync(hashPath, hash);
    return true;
  }
  return false;
}

/** Keep the cache's face positions with the project: a cut's as the script's own (restoreFacesSidecar). */
export function keepFacesSidecar(video: string, hash: string, fbPath: string, script?: string): void {
  const file = sidecarPath(video, "faces", script);
  if (!file || !existsSync(fbPath)) return;
  // a cut's positions already in host.faces.json, from before they were kept per script: left where they are
  if (script && readSidecar(sidecarPath(video, "faces")!)?.hash === hash) return;
  writeSidecar(file, video, hash, JSON.parse(readFileSync(fbPath, "utf-8")));
}

/** lock/<script>.composition.json for a new-layout script, rewritten on every compile. */
export function writeCompositionLock(projectDir: string, composition: unknown): void {
  if (!isNewLayout(projectDir)) return;
  const script = currentScript(projectDir);
  const file = path.join(projectDir, "lock", `${script}.composition.json`);
  const next = JSON.stringify(composition, null, 2) + "\n";
  if (existsSync(file) && readFileSync(file, "utf-8") === next) return;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, next);
  console.log(`→ lock/${script}.composition.json updated`);
}
