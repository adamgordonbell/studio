/**
 * Output directory resolution for the Motion Script pipeline.
 *
 * All generated artifacts (transcripts, face bounds, proxies, renders, etc.)
 * live under a single root controlled by getOutDir(). This makes the
 * input/output boundary explicit: everything in getOutDir() is regenerable
 * from the true inputs (script.md, *.edits.msm, source videos, resources/).
 *
 * A project of its own (a studio.yaml outside the Studio repo) keeps its cache in itself: <project>/.studio/,
 * a real folder its .gitignore names. It goes where the project goes and is deleted with it.
 * An example or fixture inside the Studio repo caches outside it, in ~/.studio-cache/{path in the repo}/, so
 * generated artifacts never appear as untracked files and `git clean` on examples stays safe.
 * Override: STUDIO_CACHE sets the cache root for everything.
 */

import path from "node:path";
import os from "node:os";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { cacheSubdir, isNewLayout } from "./project";

/** The Studio checkout this code runs from: a project inside it is one of its examples or fixtures. */
const STUDIO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const inside = (p: string, dir: string) => p === dir || p.startsWith(dir + path.sep);

/** Walk up from dir until we find a .git directory. Returns null if not found. */
function findGitRoot(dir: string): string | null {
  let current = path.resolve(dir);
  const root = path.parse(current).root;
  while (current !== root) {
    if (existsSync(path.join(current, ".git"))) return current;
    current = path.dirname(current);
  }
  return null;
}

/** The folder in a project that is its cache (a project of its own), or links to it (an example in the repo). */
export const CACHE_LINK = ".studio";

/** Where every shared cache lives: $STUDIO_CACHE, or ~/.studio-cache. */
const cacheRoot = () => process.env.STUDIO_CACHE ?? path.join(os.homedir(), ".studio-cache");

const adopted = new Set<string>();
/**
 * A project of its own that cached in ~/.studio-cache before the cache moved into the project: retire the
 * `.studio` link and move that cache in, so nothing is generated again. Never the cache root or a folder above it:
 * that would carry every other project's cache into this one.
 */
export function adopt(own: string, old: string | null): void {
  if (adopted.has(own)) return;
  adopted.add(own);
  if (old && inside(path.resolve(cacheRoot()), path.resolve(old))) {
    console.warn(`⚠ not moving ${old} into ${own}: it is the whole Studio cache`);
    old = null;
  }
  try {
    if (lstatSync(own).isSymbolicLink()) unlinkSync(own);
  } catch {
    // nothing there yet
  }
  if (old && !existsSync(own) && existsSync(old)) {
    try {
      renameSync(old, own);
    } catch {
      // another volume: start a fresh cache in the project
    }
  }
}

/**
 * The root of a project's cache, holding each script's `out/` and the deck cache. null: the project is in no
 * git repo, or is its repo's root, and is not a project of its own (a test's temp dir), so it writes into
 * `<project>/out`.
 */
export function getProjectCacheDir(projectDir: string): string | null {
  const dir = path.resolve(projectDir);
  const gitRoot = findGitRoot(dir);
  // a project that is itself the git root has no place in the shared cache: its path there would be the root
  const rel = gitRoot ? path.relative(gitRoot, dir) : "";
  const shared = rel ? path.join(cacheRoot(), rel) : null;
  if (process.env.STUDIO_CACHE || !isNewLayout(dir) || inside(dir, STUDIO_ROOT) || !gitRoot) return shared;
  const own = path.join(dir, CACHE_LINK);
  adopt(own, shared);
  return own;
}

/**
 * The output directory for a project: everything generated for the script being run.
 *   <project>/.studio/<script>/out                 a project of its own
 *   ~/.studio-cache/examples/foo/<script>/out      an example in the Studio repo ($STUDIO_CACHE/… if set)
 */
export function getOutDir(projectDir: string): string {
  const cache = getProjectCacheDir(projectDir);
  // a new-layout project caches each script on its own (src/project.ts)
  return cache ? path.join(cache, cacheSubdir(projectDir), "out") : path.join(projectDir, "out");
}

/**
 * A project's deck cache: captured segments and built decks, shared by the project's scripts (their decks share
 * components) and by nothing else, so it is cleared and collected with the project (`motion cache`).
 */
export function getDeckCacheDir(projectDir: string): string {
  const cache = getProjectCacheDir(projectDir);
  return cache ? path.join(cache, "decks") : path.join(projectDir, "out", "decks");
}

/**
 * A folder of the script's cache that every script of the project shares: `proxies` (a recording's proxy is named
 * by its content, the same for every script) and `audio` (a pre-cut sound, named by recording and keeps). It lives
 * once, beside decks/ (<cache>/<name>), and each script's out/<name> is a link to it, so every path a composition
 * or the public folder already uses still resolves. A second script on the same take finds the 800 MB proxy the
 * first one made instead of making it again.
 *
 * Only for a new-layout project with a cache: an old-layout one has a single script, and a project with no cache
 * writes into <project>/out, which every script shares already. A real folder found there (made before this) is
 * moved in, file by file, and what the shared one already has is left where it was (memo files merged), for
 * `motion cache gc` or the next clear.
 */
export function sharedOutDir(projectDir: string, outDir: string, name: string): string {
  const local = path.join(outDir, name);
  const cache = getProjectCacheDir(projectDir);
  if (!cache || !isNewLayout(projectDir) || !inside(path.resolve(outDir), path.join(cache, cacheSubdir(projectDir)))) {
    mkdirSync(local, { recursive: true });
    return local;
  }
  const shared = path.join(cache, name);
  mkdirSync(shared, { recursive: true });
  let st;
  try {
    st = lstatSync(local);
  } catch {
    st = undefined;
  }
  if (st?.isSymbolicLink() && path.resolve(outDir, readlinkSync(local)) === shared) return local;
  if (st?.isSymbolicLink()) unlinkSync(local);
  else if (st?.isDirectory()) {
    for (const e of readdirSync(local)) {
      const from = path.join(local, e);
      const to = path.join(shared, e);
      if (e.endsWith(".json") && existsSync(to)) {
        // memo files (manifest, probes, source hashes) are maps keyed by recording: the shared one wins
        try {
          const read = (f: string) => JSON.parse(readFileSync(f, "utf-8")) as Record<string, unknown>;
          const merged = { ...read(from), ...read(to) };
          writeFileSync(to, JSON.stringify(merged, null, 2));
        } catch {
          // unreadable: the shared one stays as it is
        }
      } else if (!existsSync(to)) renameSync(from, to);
    }
    rmSync(local, { recursive: true, force: true });
  }
  mkdirSync(outDir, { recursive: true });
  symlinkSync(shared, local);
  return local;
}

/**
 * Make `<project>/.studio` point at the cache dir. Retires the old visible `out` link: a symlink
 * into the cache is removed (only the link; the cache stays), a real `out/` folder is left alone.
 */
export function ensureCacheLink(projectDir: string, outDir: string): void {
  if (inside(outDir, path.resolve(projectDir))) return; // the cache is in the project: nothing to link
  const oldLink = path.join(projectDir, "out");
  try {
    if (lstatSync(oldLink).isSymbolicLink() && path.resolve(projectDir, readlinkSync(oldLink)) === outDir)
      unlinkSync(oldLink);
  } catch {
    // no old link
  }
  const link = path.join(projectDir, CACHE_LINK);
  try {
    if (lstatSync(link).isSymbolicLink() && path.resolve(projectDir, readlinkSync(link)) === outDir) return;
    unlinkSync(link); // a link to somewhere else (the project moved)
  } catch {
    // none yet
  }
  symlinkSync(outDir, link);
}

/**
 * Path the renderer can load for a file under the example's out dir.
 *
 * Remotion only serves files inside --public-dir (the example dir), and staticFile()
 * rejects "../" paths. The cache lives in ~/.studio-cache, outside it, so a `.studio` link in
 * the example dir points back at the cache dir.
 */
export function toPublicPath(projectDir: string, absPath: string): string {
  const outDir = getOutDir(projectDir);
  if (inside(absPath, path.resolve(projectDir))) return path.relative(projectDir, absPath);
  if (absPath.startsWith(outDir + path.sep)) {
    ensureCacheLink(projectDir, outDir);
    return path.join(CACHE_LINK, path.relative(outDir, absPath));
  }
  return path.relative(projectDir, absPath);
}

/** Top-level names a composition never loads from: the deck's source (it is rendered to a video), the renders. */
const NOT_PUBLIC = new Set(["deck", "out", "lock", "notes", "node_modules"]);

/**
 * The folder Remotion gets as its public dir. Remotion lists every file in it into the preview page, watches
 * all of it, and copies it into the bundle for a render (links are carried over as links), so it should hold
 * what a composition can load and nothing else.
 *
 * A folder of links, `public-<script>/` in the project's cache: one to each top-level entry of the project a
 * composition may name (media, shared, brand…), and `.studio` to that script's cache (a project of its own:
 * `.studio/<script>`; an example in the repo: `.studio` itself, as its own `.studio` link). The paths a
 * composition writes resolve in it exactly as they do in the project, but the deck cache's tens of thousands of
 * frames, a deck's node_modules, the other scripts' caches, reference cuts and renders are not in it.
 *
 * Remotion Studio lists only the first 10,000 files it finds in the public dir, dot-folders and node_modules
 * included, and `<Video>` in the preview shows "Media unavailable" for a file not in that list: a project folder
 * as the public dir lost its recordings behind a deck's packages. Its file server also answers 404 for a file
 * that is itself a link, so the links here are to folders (and to top-level files, which nothing plays).
 */
export function publicDirFor(projectDir: string): string {
  const dir = path.resolve(projectDir);
  const cache = getProjectCacheDir(dir);
  if (!cache) return dir;
  const script = cacheSubdir(dir);
  const own = inside(cache, dir);
  const view = path.join(cache, `public-${script}`);
  const want = new Map<string, string>();
  for (const e of readdirSync(dir)) if (!e.startsWith(".") && !NOT_PUBLIC.has(e)) want.set(e, path.join(dir, e));
  if (!own) want.set(CACHE_LINK, getOutDir(dir));
  mkdirSync(own ? path.join(view, CACHE_LINK) : view, { recursive: true });
  const sync = (at: string, links: Map<string, string>, keep: string[] = []) => {
    for (const e of readdirSync(at)) {
      const p = path.join(at, e);
      if (keep.includes(e)) continue;
      if (links.has(e) && lstatSync(p).isSymbolicLink() && readlinkSync(p) === links.get(e)) links.delete(e);
      // a link is unlinked, not rm'd: rmSync leaves a link whose target is gone (a project that moved) in place on
      // some Node versions, and the symlink below then fails on it
      else if (lstatSync(p).isSymbolicLink()) unlinkSync(p);
      else rmSync(p, { recursive: true, force: true });
    }
    for (const [e, target] of links) symlinkSync(target, path.join(at, e));
  };
  sync(view, want, own ? [CACHE_LINK] : []);
  if (own) sync(path.join(view, CACHE_LINK), new Map([[script, path.join(cache, script)]]));
  return view;
}
