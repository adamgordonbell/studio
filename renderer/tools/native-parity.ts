// native-parity: is a native renderer a drop-in for Remotion on the real projects? (docs/native-renderer-parity.md)
//
//   npx tsx renderer/tools/native-parity.ts fixtures [name…] [--max 40] [--seed N]
//   npx tsx renderer/tools/native-parity.ts refs     [name…] [--force] [--concurrency 4]
//   npx tsx renderer/tools/native-parity.ts run      [name…] --native '<command>' [--label skc] [--drawlists DIR|none]
//                                             [--threshold 0.99] [--sheets 3] [--report DIR]
//   npx tsx renderer/tools/native-parity.ts report   [--report DIR]
//   npx tsx renderer/tools/native-parity.ts list
//
// A name is <project>/<script>, <project>-<script> or a whole <project>; none means every fixture.
//
// fixtures  one fixture per <projects>/*/lock/*.composition.json (not studio-ex-*), in <parity>/<project>/<script>/:
//           composition.json (the lock file as a full-quality 1080 render reads it), public/ (links into the project,
//           nothing copied), manifest.json, frames.json (the sample frames, each with its reasons).
// refs      the sample frames as lossless PNGs from Remotion (this checkout's renderer), ref/f<frame>.png, and
//           ref/timings.json. Only what is missing is rendered.
// run       the same frames from the native renderer, SSIM and PSNR against the references, one JSON per
//           composition and summary.md in <parity>/report/.
// report    summary.md again from the JSON files there.
//
// --native is a shell command with placeholders:
//   {drawlist}  a draw-list JSONL holding the header and only the sample frames (src/compositor/types.ts)
//   {public}    the fixture's public dir: every src in the draw list resolves under it
//   {out}       an empty folder to write one PNG per frame into, the frame number last in its name (f00123.png)
//   {frames}    the frame numbers, comma-separated
// A frame the command leaves out is rendered once more on its own, so one bad frame does not cost the composition.
//
// Nothing is ever written into a project: a fixture only links to it, and every output is under <parity>
// (STUDIO_PARITY_DIR, default ~/sandbox/studio-next/parity). STUDIO_PROJECTS_DIR (default ~/para/projects) is
// where the projects are.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { drawListHeader, evaluateFrame, FPS, sourcesIn } from "../../src/compositor/evaluate";
import { msToFrame } from "../../src/compositor/frames";
import { probeSources } from "../../src/compositor/probe";
import type { DrawList, DrawListHeader, Sources } from "../../src/compositor/types";
import { bundleKey } from "../../src/render/bundle";
import type { Composition, LayerEntry } from "../../src/types/composition";

const ROOT = path.resolve(import.meta.dirname, "../..");
const HOME = os.homedir();
const PARITY = path.resolve(process.env.STUDIO_PARITY_DIR ?? path.join(HOME, "sandbox/studio-next/parity"));
const PROJECTS = path.resolve(process.env.STUDIO_PROJECTS_DIR ?? path.join(HOME, "para/projects"));
const COMPARE = path.join(ROOT, "renderer/tools/native-parity-compare.py");

/** Top-level names of a project a composition never loads from (src/paths.ts, NOT_PUBLIC). */
const NOT_PUBLIC = new Set(["deck", "out", "lock", "notes", "node_modules"]);
const MEDIA = /\.(mp4|mov|m4v|webm|mkv|png|jpe?g|webp|gif|svg|wav|mp3|m4a|aac)$/i;

// ---------------------------------------------------------------------------------------------------------------
// small things

function args(): {
  cmd: string;
  names: string[];
  opt: (name: string) => string | undefined;
  has: (n: string) => boolean;
} {
  const [cmd = "", ...rest] = process.argv.slice(2);
  const valued = new Set([
    "max",
    "seed",
    "concurrency",
    "native",
    "label",
    "drawlists",
    "threshold",
    "sheets",
    "report",
  ]);
  const names: string[] = [];
  const opts = new Map<string, string>();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith("--")) names.push(a);
    else if (valued.has(a.slice(2))) opts.set(a.slice(2), rest[++i] ?? "");
    else opts.set(a.slice(2), "1");
  }
  return { cmd, names, opt: (n) => opts.get(n), has: (n) => opts.has(n) };
}

const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, "utf-8")) as T;
const writeJson = (file: string, value: unknown): void => writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
const sha1 = (s: string | Buffer): string => createHash("sha1").update(s).digest("hex");
const round = (v: number, places = 5): number => Number(v.toFixed(places));
const frameFile = (frame: number): string => `f${String(frame).padStart(5, "0")}.png`;
const mean = (v: number[]): number => v.reduce((a, b) => a + b, 0) / (v.length || 1);

function inside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Outputs go under <parity> and <parity> is not in a project: checked once, before anything is written. */
function guardOutputs(...dirs: string[]): void {
  for (const dir of dirs) {
    let at = path.resolve(dir);
    while (!existsSync(at)) at = path.dirname(at);
    const real = path.join(realpathSync(at), path.relative(at, path.resolve(dir)));
    if (inside(real, realpathSync(PROJECTS))) throw new Error(`${dir} is inside ${PROJECTS}: outputs never go there`);
  }
}

/** Remove a folder of links (a fixture's public dir). Links are unlinked, never followed; a real file is a bug. */
function removeLinkTree(dir: string): void {
  if (!lstatSync(dir, { throwIfNoEntry: false })) return;
  for (const e of readdirSync(dir)) {
    const p = path.join(dir, e);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) unlinkSync(p);
    else if (st.isDirectory()) removeLinkTree(p);
    else throw new Error(`${p} is a real file in a folder of links: not removing it`);
  }
  rmdirSync(dir);
}

function gitCommit(): string {
  try {
    return execFileSync("git", ["-C", ROOT, "rev-parse", "--short", "HEAD"], { encoding: "utf-8" }).trim();
  } catch {
    return "unknown";
  }
}

// ---------------------------------------------------------------------------------------------------------------
// fixtures

interface FixtureSource {
  src: string;
  exists: boolean;
  /** component.prop, each place the composition names it */
  usedBy: string[];
  /** a DVC pointer sits beside the missing file: the footage exists, just not on this machine */
  dvc?: boolean;
}

interface Manifest {
  name: string;
  project: string;
  script: string;
  projectDir: string;
  lock: { path: string; sha1: string; modified: string };
  builtAt: string;
  status: "ok" | "skipped";
  /** why it is skipped: the files the composition names that are not on this machine */
  missing: string[];
  /** what was changed from the lock file to make the 1080 composition */
  changes: string[];
  /** what the references read: the recordings themselves, as the full-quality `motion render` does */
  reads: "recording";
  width: number;
  height: number;
  fps: number;
  durationMs: number;
  totalFrames: number;
  components: Record<string, number>;
  sources: FixtureSource[];
  /** public/<link> → target */
  links: Record<string, string>;
}

interface SampleFrame {
  frame: number;
  tMs: number;
  reason: string;
  reasons: string[];
}

interface FramesFile {
  composition: string;
  fps: number;
  totalFrames: number;
  seed: number;
  max: number;
  /** how many frames each rule proposed and how many were kept */
  rules: Record<string, { candidates: number; kept: number }>;
  frames: SampleFrame[];
}

interface Fixture {
  name: string;
  project: string;
  script: string;
  dir: string;
}

const fixtureOf = (project: string, script: string): Fixture => ({
  name: `${project}/${script}`,
  project,
  script,
  dir: path.join(PARITY, project, script),
});

/** Every real project's locked compositions. */
function discover(): Fixture[] {
  const out: Fixture[] = [];
  for (const project of readdirSync(PROJECTS).sort()) {
    if (project.startsWith("studio-ex-") || project.startsWith(".")) continue;
    const lock = path.join(PROJECTS, project, "lock");
    if (!existsSync(lock)) continue;
    for (const f of readdirSync(lock).sort()) {
      const m = /^(.+)\.composition\.json$/.exec(f);
      if (m) out.push(fixtureOf(project, m[1]));
    }
  }
  return out;
}

function pick(all: Fixture[], names: string[]): Fixture[] {
  if (!names.length) return all;
  const out = all.filter((f) => names.some((n) => n === f.name || n === `${f.project}-${f.script}` || n === f.project));
  const unknown = names.filter(
    (n) => !all.some((f) => n === f.name || n === `${f.project}-${f.script}` || n === f.project),
  );
  if (unknown.length) throw new Error(`no such composition: ${unknown.join(", ")} (see: native-parity.ts list)`);
  return out;
}

/** The files an entry loads: string props that name a media file (src, pipSrc, a caption's badge…). Region keys
 *  carry the deck's own names for its clips (box.src); those are not loaded and are not looked at. */
function namedFiles(composition: Composition): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const layer of composition.layers) {
    for (const entry of layer.entries) {
      for (const [k, v] of Object.entries(entry.props as Record<string, unknown>)) {
        if (typeof v !== "string" || !MEDIA.test(v) || /^(https?|data):/.test(v)) continue;
        if (!out.has(v)) out.set(v, new Set());
        out.get(v)?.add(`${entry.component}.${k}`);
      }
    }
  }
  return out;
}

function buildFixture(fx: Fixture, max: number, seedArg: number | undefined): Manifest {
  const projectDir = path.join(PROJECTS, fx.project);
  const lockPath = path.join(projectDir, "lock", `${fx.script}.composition.json`);
  let text = readFileSync(lockPath, "utf-8");
  const lockSha = sha1(text);
  const changes: string[] = [];

  // `OUTPUT 4k` (renderScale 2): the 1080 compile of the same script names the 1080 deck and has no renderScale.
  // The recording stays the recording: a full-quality render never reads a proxy (src/commands/pipeline.ts, Reads).
  const locked = JSON.parse(text) as Composition;
  if ((locked.renderScale ?? 1) !== 1) {
    for (const src of namedFiles(locked).keys()) {
      if (!src.includes("@2x")) continue;
      const at1080 = src.replace("@2x", "");
      if (existsSync(path.join(projectDir, at1080))) {
        text = text.split(JSON.stringify(src)).join(JSON.stringify(at1080));
        changes.push(`${src} → ${at1080}`);
      } else changes.push(`${src} kept: no 1080 build of it (${at1080})`);
    }
    changes.push(`renderScale ${locked.renderScale} dropped`);
  }
  const composition = JSON.parse(text) as Composition;
  delete composition.renderScale;

  const components: Record<string, number> = {};
  for (const layer of composition.layers) {
    for (const e of layer.entries) components[e.component] = (components[e.component] ?? 0) + 1;
  }
  const sources: FixtureSource[] = [...namedFiles(composition)].map(([src, usedBy]) => {
    const file = path.join(projectDir, src);
    const exists = existsSync(file); // follows links: a DVC link to a file that was not pulled does not exist
    return { src, exists, usedBy: [...usedBy].sort(), ...(!exists && existsSync(`${file}.dvc`) ? { dvc: true } : {}) };
  });
  const missing = sources.filter((s) => !s.exists).map((s) => s.src);

  mkdirSync(fx.dir, { recursive: true });
  const publicDir = path.join(fx.dir, "public");
  removeLinkTree(publicDir);
  const links: Record<string, string> = {};
  // as publicDirFor (src/paths.ts): every top-level entry of the project a composition may name, and under
  // .studio the cache folders this composition names (its script's, the shared proxies/audio/decks)
  mkdirSync(path.join(publicDir, ".studio"), { recursive: true });
  for (const e of readdirSync(projectDir).sort()) {
    if (e.startsWith(".") || NOT_PUBLIC.has(e)) continue;
    if (!statSync(path.join(projectDir, e), { throwIfNoEntry: false })?.isDirectory()) continue;
    links[e] = path.join(projectDir, e);
  }
  const cacheNames = new Set([fx.script]);
  for (const s of sources) {
    const m = /^\.studio\/([^/]+)\//.exec(s.src);
    if (m) cacheNames.add(m[1]);
  }
  for (const n of [...cacheNames].sort()) {
    if (existsSync(path.join(projectDir, ".studio", n))) links[`.studio/${n}`] = path.join(projectDir, ".studio", n);
  }
  for (const [link, target] of Object.entries(links)) symlinkSync(target, path.join(publicDir, link));

  const totalFrames = Math.ceil((composition.durationMs / 1000) * FPS);
  const manifest: Manifest = {
    name: fx.name,
    project: fx.project,
    script: fx.script,
    projectDir,
    lock: { path: lockPath, sha1: lockSha, modified: statSync(lockPath).mtime.toISOString() },
    builtAt: new Date().toISOString(),
    status: missing.length ? "skipped" : "ok",
    missing,
    changes,
    reads: "recording",
    width: composition.width,
    height: composition.height,
    fps: FPS,
    durationMs: composition.durationMs,
    totalFrames,
    components,
    sources,
    links,
  };
  writeJson(path.join(fx.dir, "manifest.json"), manifest);
  writeFileSync(path.join(fx.dir, "composition.json"), JSON.stringify(composition));
  if (manifest.status === "ok") {
    const seed = seedArg ?? parseInt(sha1(fx.name).slice(0, 8), 16);
    writeJson(path.join(fx.dir, "frames.json"), selectFrames(composition, fx.name, max, seed));
  }
  return manifest;
}

function loadFixture(fx: Fixture): { manifest: Manifest; composition: Composition; frames: FramesFile } | null {
  const m = path.join(fx.dir, "manifest.json");
  if (!existsSync(m)) return null;
  const manifest = readJson<Manifest>(m);
  if (manifest.status !== "ok") return null;
  return {
    manifest,
    composition: readJson<Composition>(path.join(fx.dir, "composition.json")),
    frames: readJson<FramesFile>(path.join(fx.dir, "frames.json")),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// sample frames

/** One thing that happens in the composition and the frames that show it. */
interface Happening {
  rule: "switch" | "pip" | "overlay" | "caption" | "punch";
  /** happenings of one kind are alike (a fade switch, a caption page): each kind is sampled across the timeline */
  kind: string;
  frames: { frame: number; reason: string }[];
}

type Props = Record<string, unknown>;
const propsOf = (e: LayerEntry): Props => e.props as Props;

function happenings(composition: Composition): Happening[] {
  const f = (ms: number) => msToFrame(ms, FPS);
  const sec = (ms: number) => `${(ms / 1000).toFixed(2)}s`;
  const out: Happening[] = [];
  const seams = new Set<number>();
  const base = (src: unknown) => path.basename(String(src));

  for (const layer of composition.layers) {
    const entries = layer.entries;
    entries.forEach((e, i) => {
      const p = propsOf(e);
      const at = `${layer.name}[${i}] ${sec(e.startMs)}`;
      for (const ms of (p.seamsMs as number[] | undefined) ?? []) seams.add(ms);

      // a region the deck moves is keyed once per frame while it moves: a run of close keys is one move
      const keys = ((p.regionKeys as { ms: number; box: unknown }[] | undefined) ?? []).filter(
        (k) => k.ms >= e.startMs && k.ms < e.endMs,
      );
      for (let a = 0; a < keys.length; ) {
        let b = a;
        while (b + 1 < keys.length && keys[b + 1].ms - keys[b].ms < 50) b++;
        if (b - a >= 3 && JSON.stringify(keys[a].box) !== JSON.stringify(keys[b].box)) {
          const name = `${e.component} region move`;
          const mid = keys[(a + b) >> 1].ms;
          out.push({
            rule: e.component === "pip" ? "pip" : "overlay",
            kind: `${e.component}-region-move`,
            frames: [
              { frame: f(mid), reason: `${name} middle (${sec(mid)}, ${layer.name}[${i}])` },
              { frame: f(keys[a].ms), reason: `${name} start (${sec(keys[a].ms)}, ${layer.name}[${i}])` },
              { frame: f(keys[b].ms), reason: `${name} end (${sec(keys[b].ms)}, ${layer.name}[${i}])` },
            ],
          });
        }
        a = b + 1;
      }
      // a seam: the same recording goes on from another place in it (a cut in Descript). The frame after it shows
      // whether the source frame is picked exactly
      const before = i > 0 ? entries[i - 1] : undefined;
      if (
        before &&
        (e.component === "pip" || e.component === "video") &&
        before.component === e.component &&
        propsOf(before).src === p.src &&
        before.endMs === e.startMs &&
        !p.enter
      ) {
        out.push({
          rule: "switch",
          kind: `seam:${e.component}`,
          frames: [{ frame: f(e.startMs), reason: `seam in ${base(p.src)}: first frame after (${at})` }],
        });
      }

      if (e.component === "video") {
        const prev = i > 0 ? entries[i - 1] : undefined;
        if (!prev || prev.component !== "video") return;
        const pp = propsOf(prev);
        const enter = p.enter as { type: string; durationMs: number; dir?: string } | undefined;
        const what = `${base(pp.src)} → ${base(p.src)}`;
        if (enter) {
          const half = enter.durationMs / 2;
          const name = `${enter.type}${enter.dir ? ` ${enter.dir}` : ""} switch`;
          out.push({
            rule: "switch",
            kind: `switch:${enter.type}`,
            frames: [
              { frame: f(e.startMs), reason: `${name} middle (${what}, ${at})` },
              { frame: f(e.startMs - half) + 1, reason: `${name} start (${what}, ${at})` },
              { frame: f(e.startMs + half) - 1, reason: `${name} end (${what}, ${at})` },
            ],
          });
        } else if (pp.src !== p.src) {
          out.push({
            rule: "switch",
            kind: "switch:cut",
            frames: [
              { frame: f(e.startMs), reason: `cut: first frame after (${what}, ${at})` },
              { frame: f(e.startMs) - 1, reason: `cut: last frame before (${what}, ${at})` },
            ],
          });
        } else if (JSON.stringify(pp.layout) !== JSON.stringify(p.layout)) {
          // ContinuousVideo: the layout changes over 15 frames from the entry's start
          const name = `layout change ${JSON.stringify(pp.layout)} → ${JSON.stringify(p.layout)}`;
          out.push({
            rule: "switch",
            kind: "layout",
            frames: [
              { frame: f(e.startMs) + 7, reason: `${name} middle (${at})` },
              { frame: f(e.startMs), reason: `${name} start (${at})` },
              { frame: f(e.startMs) + 15, reason: `${name} end (${at})` },
            ],
          });
        }
        return;
      }

      if (e.component === "pip") {
        const where = typeof p.pos === "string" ? p.pos : "corner";
        const enter = p.enter as { type: string; durationMs: number } | undefined;
        const exit = p.exit as { type: string; durationMs: number } | undefined;
        if (enter) {
          out.push({
            rule: "pip",
            kind: `pip-enter:${enter.type}`,
            frames: [
              {
                frame: f(e.startMs + enter.durationMs / 2),
                reason: `PiP ${enter.type} enter middle (${where}, ${at})`,
              },
              { frame: f(e.startMs), reason: `PiP ${enter.type} enter start (${where}, ${at})` },
              { frame: f(e.startMs + enter.durationMs), reason: `PiP ${enter.type} enter end (${where}, ${at})` },
            ],
          });
        }
        if (exit) {
          out.push({
            rule: "pip",
            kind: `pip-exit:${exit.type}`,
            frames: [
              { frame: f(e.endMs - exit.durationMs / 2), reason: `PiP ${exit.type} exit middle (${where}, ${at})` },
              { frame: f(e.endMs - exit.durationMs), reason: `PiP ${exit.type} exit start (${where}, ${at})` },
              { frame: f(e.endMs) - 1, reason: `PiP ${exit.type} exit last frame (${where}, ${at})` },
            ],
          });
        }
        if (typeof p.moveFrom === "string" && p.moveFrom !== where) {
          // the glide from where the PiP was (pip-geometry.ts MOVE_S = 0.45 s)
          out.push({
            rule: "pip",
            kind: "pip-move",
            frames: [{ frame: f(e.startMs + 225), reason: `PiP move ${p.moveFrom} → ${where}, middle (${at})` }],
          });
        }
        return;
      }

      if (e.component === "caption") {
        const pages =
          (p.pages as { tokens: { text: string; startMs: number; endMs: number }[]; startMs: number }[]) ?? [];
        pages.forEach((page, k) => {
          const frames = [{ frame: f(page.startMs), reason: `caption page ${k + 1} start (${layer.name}[${i}])` }];
          const tok = page.tokens[Math.floor(page.tokens.length / 2)];
          if (tok) {
            const mid = (tok.startMs + tok.endMs) / 2;
            frames.push({ frame: f(mid), reason: `caption mid-word "${tok.text}" (page ${k + 1}, ${sec(mid)})` });
          }
          out.push({ rule: "caption", kind: `caption:${String(p.style)}`, frames });
        });
        return;
      }

      if (e.component === "audio" || e.component === "mask") return;

      // everything else sits over the video: shot, overlay, deck-over, and the React-drawn overlays
      const name = `${e.component}${p.src ? ` ${base(p.src)}` : ""}`;
      const kind = `${e.component}${typeof p.enter === "string" ? `:${p.enter}` : ""}${p.zoom ? ":zoom" : ""}`;
      const frames = [
        { frame: f(e.startMs), reason: `${name} start (${at})` },
        { frame: f(e.startMs) + 6, reason: `${name} 6 frames in (${at})` },
      ];
      out.push({ rule: "overlay", kind, frames });
      if (typeof p.zoom === "number" && p.zoom !== 1) {
        const zoomAt = e.startMs + (typeof p.zoomAtMs === "number" ? p.zoomAtMs : (e.endMs - e.startMs) / 2);
        const ms = Math.min(e.endMs - 34, Math.max(e.startMs, zoomAt + 150));
        out.push({
          rule: "punch",
          kind: "shot-zoom",
          frames: [{ frame: f(ms), reason: `${name} zoom ×${p.zoom} (${sec(ms)})` }],
        });
      }
      for (const z of (p.zoomSegments as { type: string; startMs: number; endMs: number }[] | undefined) ?? []) {
        if (z.type !== "jump") continue;
        out.push({
          rule: "punch",
          kind: "jump-zoom",
          frames: [{ frame: f(z.startMs), reason: `jump zoom start (${at})` }],
        });
      }
    });
  }

  // punch-ins: a jump zoom on the video, and the theme's seam punch at each Descript seam
  for (const layer of composition.layers) {
    for (const e of layer.entries) {
      if (e.component !== "video") continue;
      for (const z of (propsOf(e).zoomSegments as { type: string; startMs: number; endMs: number }[] | undefined) ??
        []) {
        if (z.type !== "jump" || z.startMs < e.startMs || z.startMs >= e.endMs) continue;
        out.push({
          rule: "punch",
          kind: "jump-zoom",
          frames: [
            { frame: f(z.startMs), reason: `jump zoom: first frame (${sec(z.startMs)})` },
            { frame: f((z.startMs + z.endMs) / 2), reason: `jump zoom: middle (${sec((z.startMs + z.endMs) / 2)})` },
          ],
        });
      }
    }
  }
  if (composition.theme.seamPunch) {
    for (const ms of [...seams].sort((a, b) => a - b)) {
      out.push({
        rule: "punch",
        kind: "seam-punch",
        frames: [
          { frame: f(ms), reason: `seam punch-in: first frame (${sec(ms)})` },
          { frame: f(ms) - 1, reason: `seam punch-in: last frame before (${sec(ms)})` },
        ],
      });
    }
  }
  return out;
}

/** 0, n−1, then the middles of what is left: the first k of it are spread over the whole range for any k. */
function spreadOrder(n: number): number[] {
  if (n <= 0) return [];
  const out = n > 1 ? [0, n - 1] : [0];
  const seen = new Set(out);
  let spans: [number, number][] = [[0, n - 1]];
  while (out.length < n) {
    const next: [number, number][] = [];
    for (const [a, b] of spans) {
      if (b - a < 2) continue;
      const m = (a + b) >> 1;
      if (!seen.has(m)) {
        seen.add(m);
        out.push(m);
      }
      next.push([a, m], [m, b]);
    }
    spans = next;
  }
  return out;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const RANDOM_FRAMES = 5;
const MIN_FRAMES = 20;
const RULES = ["switch", "pip", "overlay", "caption", "punch"] as const;

/**
 * The frames to compare: the first and last, the frames where something happens (a switch, a PiP entering or
 * leaving, an overlay starting, a caption page, a punch-in) and five at random. At most `max`: when more happens
 * than fits, each rule gets an equal share, and within a rule each kind of happening is sampled across the timeline.
 */
function selectFrames(composition: Composition, name: string, max: number, seed: number): FramesFile {
  const total = Math.ceil((composition.durationMs / 1000) * FPS);
  const chosen = new Map<number, string[]>();
  const add = (frame: number, reason: string): boolean => {
    const fr = Math.min(total - 1, Math.max(0, Math.round(frame)));
    const had = chosen.get(fr);
    if (had) {
      if (!had.includes(reason)) had.push(reason);
      return false;
    }
    chosen.set(fr, [reason]);
    return true;
  };
  add(0, "first frame");
  add(total - 1, "last frame");

  const all = happenings(composition);
  // per rule, the happenings in the order they are taken: kinds in turn, each kind spread over the timeline
  const queues = RULES.map((rule) => {
    const byKind = new Map<string, Happening[]>();
    for (const h of all.filter((x) => x.rule === rule)) byKind.set(h.kind, [...(byKind.get(h.kind) ?? []), h]);
    const lists = [...byKind.values()].map((hs) => spreadOrder(hs.length).map((i) => hs[i]));
    const order: Happening[] = [];
    for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (i < l.length) order.push(l[i]);
    return { rule, order, next: 0, kept: 0, candidates: order.reduce((n, h) => n + h.frames.length, 0) };
  });
  // one happening from each rule in turn until the budget is spent: a rule with little to show leaves its share
  // to the others
  const budget = Math.max(2, max - RANDOM_FRAMES);
  for (let progressed = true; progressed && chosen.size < budget; ) {
    progressed = false;
    for (const q of queues) {
      const h = q.order[q.next];
      if (!h || chosen.size >= budget) continue;
      q.next++;
      progressed = true;
      for (const fr of h.frames) if (chosen.size < budget && add(fr.frame, fr.reason)) q.kept++;
    }
  }

  // a composition where little happens still gets MIN_FRAMES: evenly spaced ones
  const fill = Math.min(MIN_FRAMES, max, total) - RANDOM_FRAMES - chosen.size;
  for (let i = 1; i <= fill; i++)
    add(Math.round((i * (total - 1)) / (fill + 1)), "evenly spaced (little happens here)");

  const rand = mulberry32(seed);
  for (let i = 0, tries = 0; i < RANDOM_FRAMES && tries < 1000 && chosen.size < total; tries++) {
    const fr = Math.floor(rand() * total);
    if (chosen.has(fr)) continue;
    add(fr, "random");
    i++;
  }

  return {
    composition: name,
    fps: FPS,
    totalFrames: total,
    seed,
    max,
    rules: Object.fromEntries(queues.map((q) => [q.rule, { candidates: q.candidates, kept: q.kept }])),
    frames: [...chosen.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([frame, reasons]) => ({ frame, tMs: round((frame * 1000) / FPS, 3), reason: reasons.join("; "), reasons })),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Remotion references

interface Timings {
  renderer: string;
  commit: string;
  bundle: string;
  /** the composition.json the frames were rendered from: another one means the references are stale */
  compositionSha1: string;
  concurrency: number;
  /** wall seconds of each pass that rendered something, and how many frames it rendered */
  passes: { at: string; frames: number; wallS: number; loadAvg1m: number }[];
  /** seconds each frame took (frames render `concurrency` at a time, so these overlap) */
  frameS: Record<string, number>;
}

/** The renderer's bundle, built once per code change into <parity>/.bundle/<key>. Its `public` is relinked to the
 *  fixture being rendered, so only one `refs` runs at a time (heavy.sh sees to that). */
function ensureBundle(): { dir: string; key: string } {
  const key = bundleKey(ROOT);
  const dir = path.join(PARITY, ".bundle", key);
  if (!existsSync(path.join(dir, "index.html"))) {
    const empty = path.join(PARITY, ".bundle", "empty-public");
    mkdirSync(empty, { recursive: true });
    const tmp = `${dir}.partial`;
    spawnSync("rm", ["-rf", tmp]);
    console.log("bundling the renderer…");
    execFileSync(
      "node_modules/.bin/remotion",
      ["bundle", "src/renderer/index.ts", `--out-dir=${tmp}`, `--public-dir=${empty}`],
      {
        cwd: ROOT,
        stdio: ["ignore", "ignore", "inherit"],
      },
    );
    renameSync(tmp, dir);
  }
  return { dir, key };
}

function linkPublic(bundle: string, publicDir: string): void {
  const link = path.join(bundle, "public");
  const st = lstatSync(link, { throwIfNoEntry: false });
  if (st?.isSymbolicLink()) unlinkSync(link);
  else if (st) spawnSync("rm", ["-rf", link]); // the empty folder `remotion bundle` copied in
  symlinkSync(publicDir, link);
}

async function renderRefs(fixtures: Fixture[], force: boolean, concurrency: number): Promise<void> {
  const { openBrowser, renderStill, selectComposition } = await import("@remotion/renderer");
  const bundle = ensureBundle();
  const commit = gitCommit();
  const envVariables = Object.fromEntries(
    Object.entries(process.env).filter(([k, v]) => k.startsWith("REMOTION_") && v !== undefined),
  ) as Record<string, string>;
  const browser = await openBrowser("chrome");
  try {
    for (const fx of fixtures) {
      const loaded = loadFixture(fx);
      if (!loaded) {
        console.log(`${fx.name}: no fixture (skipped or not built)`);
        continue;
      }
      const refDir = path.join(fx.dir, "ref");
      mkdirSync(refDir, { recursive: true });
      const compositionSha1 = sha1(readFileSync(path.join(fx.dir, "composition.json")));
      const timingsPath = path.join(refDir, "timings.json");
      let timings = existsSync(timingsPath) ? readJson<Timings>(timingsPath) : undefined;
      // another composition means other frames; another renderer build usually does not, so that is only said
      const stale = !timings || timings.compositionSha1 !== compositionSha1;
      if (timings && !stale && !force && timings.bundle !== bundle.key) {
        console.log(
          `${fx.name}: references are from renderer build ${timings.bundle} (${timings.commit}), now ${bundle.key}: --force re-renders them`,
        );
      }
      if (stale || force) {
        for (const f of readdirSync(refDir)) if (f.endsWith(".png")) unlinkSync(path.join(refDir, f));
        timings = undefined;
      }
      const todo = loaded.frames.frames.filter((s) => !existsSync(path.join(refDir, frameFile(s.frame))));
      if (!todo.length) {
        console.log(`${fx.name}: ${loaded.frames.frames.length} references already there`);
        continue;
      }
      linkPublic(bundle.dir, path.join(fx.dir, "public"));
      const inputProps = loaded.composition as unknown as Record<string, unknown>;
      const t0 = Date.now();
      const composition = await selectComposition({
        serveUrl: bundle.dir,
        id: "Timeline",
        inputProps,
        puppeteerInstance: browser,
        envVariables,
      });
      const frameS: Record<string, number> = { ...(timings?.frameS ?? {}) };
      let next = 0;
      let failed = 0;
      const worker = async (): Promise<void> => {
        for (let i = next++; i < todo.length; i = next++) {
          const { frame } = todo[i];
          const t = Date.now();
          const output = path.join(refDir, frameFile(frame));
          try {
            await renderStill({
              serveUrl: bundle.dir,
              composition,
              output: `${output}.partial.png`,
              frame,
              inputProps,
              imageFormat: "png",
              puppeteerInstance: browser,
              envVariables,
              overwrite: true,
              timeoutInMilliseconds: 300_000,
              logLevel: "error",
            });
            renameSync(`${output}.partial.png`, output);
            frameS[String(frame)] = round((Date.now() - t) / 1000, 2);
          } catch (err) {
            failed++;
            console.error(`${fx.name} frame ${frame}: ${(err as Error).message.split("\n")[0]}`);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, todo.length) }, worker));
      const wallS = round((Date.now() - t0) / 1000, 1);
      writeJson(timingsPath, {
        renderer: "remotion renderStill, png",
        commit,
        bundle: bundle.key,
        compositionSha1,
        concurrency,
        passes: [
          ...(timings?.passes ?? []),
          { at: new Date().toISOString(), frames: todo.length - failed, wallS, loadAvg1m: round(os.loadavg()[0], 1) },
        ],
        frameS,
      } satisfies Timings);
      console.log(
        `${fx.name}: ${todo.length - failed} references in ${wallS}s (${round(wallS / todo.length, 1)} s/frame)` +
          (failed ? `, ${failed} FAILED` : ""),
      );
    }
  } finally {
    await browser.close({ silent: true });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// the native side

interface FrameResult {
  frame: number;
  tMs: number;
  reason: string;
  ssim: number | null;
  psnrDb: number | null;
  /** components the draw list draws on this frame, in paint order */
  drawn: string[];
  /** what the ops carry beyond a plain picture: blur, opacity, radius, border, shadow, blend, alpha, grade… */
  features: string[];
  /** components on screen at this frame that the draw list has no op for (caption, the React overlays) */
  notInDrawList: string[];
  error?: string;
}

interface Result {
  kind: "native-parity";
  composition: string;
  project: string;
  script: string;
  label: string;
  nativeCommand: string;
  ranAt: string;
  commit: string;
  size: [number, number];
  threshold: number;
  drawlist: { path: string; from: string; note?: string; unsupported: Record<string, number> };
  native: { wallS: number; batchOk: boolean; retriedAlone: number; candidateResized: boolean; error?: string };
  reference: { dir: string; wallS: number | null; sPerFrame: number | null };
  summary: {
    frames: number;
    compared: number;
    missing: number;
    ssimMean: number | null;
    ssimMin: number | null;
    psnrMeanDb: number | null;
    psnrMinDb: number | null;
    belowThreshold: number;
  };
  worst: { frame: number; ssim: number; psnrDb: number | null; reason: string; sheet?: string }[];
  frames: FrameResult[];
}

interface Prepared {
  path: string;
  from: string;
  note?: string;
  header: DrawListHeader;
  lists: Map<number, DrawList>;
  errors: Map<number, string>;
}

/** The fixture's sources, probed once (fixture/sources.json). */
function fixtureSources(fx: Fixture, composition: Composition): Sources {
  const file = path.join(fx.dir, "sources.json");
  const wanted = sourcesIn(composition).video;
  if (existsSync(file)) {
    const have = readJson<Sources>(file);
    if (wanted.every((s) => have[s])) return have;
  }
  const sources = probeSources(wanted, path.join(fx.dir, "public"));
  writeJson(file, sources);
  return sources;
}

/** The sample frames of a dump someone else made (<dir>/<project>-<script>.jsonl), when it is of this composition. */
async function fromDump(
  file: string,
  composition: Composition,
  frames: number[],
  publicDir: string,
): Promise<Prepared | string> {
  const want = new Set(frames);
  const lists = new Map<number, DrawList>();
  let header: DrawListHeader | undefined;
  const rl = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line) continue;
    if (!header) {
      header = JSON.parse(line) as DrawListHeader;
      continue;
    }
    // the frame number leads each line: skip the parse for the frames that are not sampled
    const m = /^\{"frame":(\d+),/.exec(line);
    if (m && !want.has(Number(m[1]))) continue;
    const list = JSON.parse(line) as DrawList;
    if (want.has(list.frame)) lists.set(list.frame, list);
  }
  if (!header) return "empty file";
  if (header.width !== composition.width || header.height !== composition.height || (header.renderScale ?? 1) !== 1) {
    return `it is ${header.width}×${header.height} ×${header.renderScale}, the fixture ${composition.width}×${composition.height} ×1`;
  }
  const foreign = Object.keys(header.sources).filter((s) => !existsSync(path.join(publicDir, s)));
  if (foreign.length) return `it names files the fixture does not have (${foreign.slice(0, 3).join(", ")})`;
  const absent = frames.filter((f) => !lists.has(f));
  if (absent.length) return `it lacks ${absent.length} of the sample frames (${absent.slice(0, 5).join(", ")}…)`;
  return { path: file, from: file, header, lists, errors: new Map() };
}

async function prepareDrawlist(
  fx: Fixture,
  composition: Composition,
  frames: number[],
  outDir: string,
  dumps: string | null,
): Promise<Prepared> {
  let prepared: Prepared | undefined;
  let note: string | undefined;
  const dump = dumps ? path.join(dumps, `${fx.project}-${fx.script}.jsonl`) : null;
  if (dump && existsSync(dump)) {
    const got = await fromDump(dump, composition, frames, path.join(fx.dir, "public"));
    if (typeof got === "string") note = `${dump} not used: ${got}`;
    else prepared = got;
  }
  if (!prepared) {
    const sources = fixtureSources(fx, composition);
    const lists = new Map<number, DrawList>();
    const errors = new Map<number, string>();
    for (const frame of frames) {
      try {
        lists.set(frame, evaluateFrame(composition, frame, { sources, fps: FPS }));
      } catch (err) {
        errors.set(frame, `evaluate: ${(err as Error).message}`);
      }
    }
    prepared = {
      path: "",
      from: `evaluate() at ${gitCommit()}`,
      note,
      header: drawListHeader(composition, sources, FPS),
      lists,
      errors,
    };
  }
  prepared.path = path.join(outDir, "drawlist.jsonl");
  writeDrawlist(prepared.path, prepared.header, [...prepared.lists.values()]);
  return prepared;
}

function writeDrawlist(file: string, header: DrawListHeader, lists: DrawList[]): void {
  const sorted = [...lists].sort((a, b) => a.frame - b.frame);
  writeFileSync(file, [header, ...sorted].map((l) => JSON.stringify(l)).join("\n") + "\n");
}

/** frame → PNG, for every PNG in the folder: the frame number is the last run of digits in the name. */
function framesIn(dir: string): Map<number, string> {
  const out = new Map<number, string>();
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir)) {
    const m = /(\d+)\.png$/i.exec(f);
    if (m) out.set(Number(m[1]), path.join(dir, f));
  }
  return out;
}

function runNative(
  template: string,
  v: { drawlist: string; publicDir: string; out: string; frames: number[] },
): { ok: boolean; wallS: number; tail: string } {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const cmd = template
    .replaceAll("{drawlist}", q(v.drawlist))
    .replaceAll("{public}", q(v.publicDir))
    .replaceAll("{out}", q(v.out))
    .replaceAll("{frames}", v.frames.join(","));
  const t = Date.now();
  const r = spawnSync("sh", ["-c", cmd], { encoding: "utf-8", maxBuffer: 64 << 20, timeout: 30 * 60_000 });
  const err = `${r.stderr ?? ""}`.trim().split("\n").slice(-3).join(" | ");
  return { ok: r.status === 0, wallS: (Date.now() - t) / 1000, tail: err || (r.error ? r.error.message : "") };
}

function opFeatures(list: DrawList | undefined): { drawn: string[]; features: string[] } {
  const drawn: string[] = [];
  const features = new Set<string>();
  for (const op of list?.ops ?? []) {
    const o = op as unknown as Record<string, unknown> & typeof op;
    if (!drawn.includes(op.component)) drawn.push(op.component);
    for (const e of op.effects ?? []) features.add(e.type === "blur" ? `${e.stage}-blur` : e.type);
    if (op.opacity < 1) features.add("opacity");
    if (op.cornerRadius && (op.cornerRadius.rx > 0 || op.cornerRadius.ry > 0)) features.add("radius");
    if (op.alpha) features.add("alpha");
    // anything else an op carries is a thing to draw: border, shadow, blend, and whatever the list grows next
    for (const k of ["border", "shadow", "blend", "rotation", "still", "mask"]) if (o[k] != null) features.add(k);
    if (typeof o.kind === "string" && o.kind !== "picture") features.add(`kind:${o.kind}`);
  }
  return { drawn, features: [...features].sort() };
}

/** Components with an entry on screen at this frame that the draw list has no op for. */
function notDrawn(
  composition: Composition,
  frame: number,
  list: DrawList | undefined,
  header: DrawListHeader,
): string[] {
  const tMs = (frame * 1000) / FPS;
  const drawn = new Set((list?.ops ?? []).map((o) => o.component));
  const out = new Set<string>();
  for (const layer of composition.layers) {
    for (const e of layer.entries) {
      if (e.component === "audio" || tMs < e.startMs || tMs >= e.endMs) continue;
      if (e.component in header.unsupported && !drawn.has(e.component)) out.add(e.component);
    }
  }
  return [...out].sort();
}

async function runFixture(
  fx: Fixture,
  o: { native: string; label: string; dumps: string | null; reportDir: string; threshold: number; sheets: number },
): Promise<Result | null> {
  const loaded = loadFixture(fx);
  if (!loaded) {
    console.log(`${fx.name}: no fixture (skipped or not built)`);
    return null;
  }
  const refs = framesIn(path.join(fx.dir, "ref"));
  const samples = loaded.frames.frames.filter((s) => refs.has(s.frame));
  if (!samples.length) {
    console.log(`${fx.name}: no Remotion references yet (native-parity.ts refs ${fx.name})`);
    return null;
  }
  const id = `${fx.project}-${fx.script}`;
  const outDir = path.join(fx.dir, "native", o.label);
  spawnSync("rm", ["-rf", outDir]);
  mkdirSync(path.join(outDir, "frames"), { recursive: true });
  const publicDir = path.join(fx.dir, "public");
  const frames = samples.map((s) => s.frame);

  const dl = await prepareDrawlist(fx, loaded.composition, frames, outDir, o.dumps);
  const errors = new Map(dl.errors);
  const renderable = frames.filter((f) => dl.lists.has(f));

  // all the frames in one go, then alone whatever that left out
  const framesDir = path.join(outDir, "frames");
  const batch = runNative(o.native, { drawlist: dl.path, publicDir, out: framesDir, frames: renderable });
  let wallS = batch.wallS;
  let got = framesIn(framesDir);
  const alone = renderable.filter((f) => !got.has(f));
  for (const frame of alone) {
    const one = path.join(outDir, "alone", `drawlist-${frame}.jsonl`);
    mkdirSync(path.dirname(one), { recursive: true });
    writeDrawlist(one, dl.header, [dl.lists.get(frame) as DrawList]);
    const r = runNative(o.native, { drawlist: one, publicDir, out: framesDir, frames: [frame] });
    wallS += r.wallS;
    if (!framesIn(framesDir).has(frame)) errors.set(frame, r.tail || (r.ok ? "no PNG written" : "command failed"));
  }
  got = framesIn(framesDir);

  // compare what both sides have, paired by position in two folders of links
  const both = samples.filter((s) => got.has(s.frame));
  const scores = new Map<number, { ssim: number; psnr: number | null }>();
  const sheets = new Map<number, string>();
  let candidateResized = false;
  const diffDir = path.join(o.reportDir, "diff", id);
  spawnSync("rm", ["-rf", diffDir]);
  if (both.length) {
    const pairDir = path.join(outDir, "pairs");
    for (const side of ["ref", "native"]) mkdirSync(path.join(pairDir, side), { recursive: true });
    both.forEach((s, i) => {
      const n = `${String(i).padStart(5, "0")}.png`;
      symlinkSync(refs.get(s.frame) as string, path.join(pairDir, "ref", n));
      symlinkSync(got.get(s.frame) as string, path.join(pairDir, "native", n));
    });
    mkdirSync(diffDir, { recursive: true });
    const r = spawnSync(
      "python3",
      [
        COMPARE,
        path.join(pairDir, "ref"),
        path.join(pairDir, "native"),
        "--out",
        diffDir,
        "--worst",
        "10",
        "--sheets",
        String(o.sheets),
      ],
      { encoding: "utf-8" },
    );
    if (r.status !== 0) throw new Error(`${fx.name}: compare failed: ${r.stderr || r.stdout}`);
    const rows = readFileSync(path.join(diffDir, "frames.csv"), "utf-8").trim().split("\n").slice(1);
    for (const row of rows) {
      const c = row.split(",");
      const psnr = Number(c[5]);
      scores.set(both[Number(c[0])].frame, { ssim: Number(c[1]), psnr: Number.isFinite(psnr) ? psnr : null });
    }
    const sum = readJson<{ candidateResized: boolean; sheets: string[] }>(path.join(diffDir, "summary.json"));
    candidateResized = sum.candidateResized;
    // the sheets are named by position: rename them by composition frame
    for (const sheet of sum.sheets) {
      const m = /worst-(\d+)-f(\d+)\.png$/.exec(sheet);
      if (!m) continue;
      const frame = both[Number(m[2])].frame;
      const to = path.join(diffDir, `worst-${m[1]}-${frameFile(frame)}`);
      renameSync(sheet, to);
      sheets.set(frame, path.relative(o.reportDir, to));
    }
    for (const f of ["summary.json", "ssim.log", "psnr.log"]) spawnSync("rm", ["-f", path.join(diffDir, f)]);
    spawnSync("rm", ["-rf", pairDir]);
  }

  const results: FrameResult[] = samples.map((s) => {
    const list = dl.lists.get(s.frame);
    const sc = scores.get(s.frame);
    const error = errors.get(s.frame);
    return {
      frame: s.frame,
      tMs: s.tMs,
      reason: s.reason,
      ssim: sc ? sc.ssim : null,
      psnrDb: sc ? sc.psnr : null,
      ...opFeatures(list),
      notInDrawList: notDrawn(loaded.composition, s.frame, list, dl.header),
      ...(error ? { error } : {}),
    };
  });
  const scored = results.filter((r) => r.ssim !== null) as (FrameResult & { ssim: number })[];
  const ssims = scored.map((r) => r.ssim);
  const psnrs = scored.map((r) => Math.min(r.psnrDb ?? 100, 100));
  const timingsPath = path.join(fx.dir, "ref", "timings.json");
  const timings = existsSync(timingsPath) ? readJson<Timings>(timingsPath) : undefined;
  const refWall = timings ? timings.passes.reduce((n, p) => n + p.wallS, 0) : null;
  const refFrames = timings ? timings.passes.reduce((n, p) => n + p.frames, 0) : 0;

  const result: Result = {
    kind: "native-parity",
    composition: fx.name,
    project: fx.project,
    script: fx.script,
    label: o.label,
    nativeCommand: o.native,
    ranAt: new Date().toISOString(),
    commit: gitCommit(),
    size: [loaded.composition.width, loaded.composition.height],
    threshold: o.threshold,
    drawlist: {
      path: dl.path,
      from: dl.from,
      ...(dl.note ? { note: dl.note } : {}),
      unsupported: dl.header.unsupported,
    },
    native: {
      wallS: round(wallS, 2),
      batchOk: batch.ok && alone.length === 0,
      retriedAlone: alone.length,
      candidateResized,
      ...(batch.ok && !alone.length ? {} : { error: batch.tail }),
    },
    reference: {
      dir: path.join(fx.dir, "ref"),
      wallS: refWall === null ? null : round(refWall, 1),
      sPerFrame: refWall === null || !refFrames ? null : round(refWall / refFrames, 2),
    },
    summary: {
      frames: results.length,
      compared: scored.length,
      missing: results.length - scored.length,
      ssimMean: ssims.length ? round(mean(ssims)) : null,
      ssimMin: ssims.length ? round(Math.min(...ssims)) : null,
      psnrMeanDb: psnrs.length ? round(mean(psnrs), 2) : null,
      psnrMinDb: psnrs.length ? round(Math.min(...psnrs), 2) : null,
      belowThreshold: scored.filter((r) => r.ssim < o.threshold).length,
    },
    worst: [...scored]
      .sort((a, b) => a.ssim - b.ssim)
      .slice(0, 5)
      .map((r) => ({
        frame: r.frame,
        ssim: r.ssim,
        psnrDb: r.psnrDb,
        reason: r.reason,
        ...(sheets.has(r.frame) ? { sheet: sheets.get(r.frame) } : {}),
      })),
    frames: results,
  };
  writeJson(path.join(o.reportDir, `${id}.json`), result);
  const s = result.summary;
  console.log(
    `${fx.name}: ${s.compared}/${s.frames} frames, SSIM mean ${s.ssimMean ?? "–"} min ${s.ssimMin ?? "–"}, ` +
      `${s.belowThreshold} under ${o.threshold}` +
      (s.missing ? `, ${s.missing} not rendered` : "") +
      `, native ${result.native.wallS}s`,
  );
  return result;
}

// ---------------------------------------------------------------------------------------------------------------
// the report

function writeSummary(reportDir: string, all: Fixture[]): void {
  const results = readdirSync(reportDir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => readJson<Result>(path.join(reportDir, f)))
    .filter((r) => r.kind === "native-parity")
    .sort((a, b) => a.composition.localeCompare(b.composition));
  const n = (v: number | null, places = 4) => (v === null ? "–" : v.toFixed(places));
  const lines: string[] = [];
  const labels = [...new Set(results.map((r) => r.label))];
  const commands = [...new Set(results.map((r) => r.nativeCommand))];
  lines.push("# Native renderer parity", "");
  lines.push(`Written ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC by \`renderer/tools/native-parity.ts\`.`);
  lines.push(
    `Renderer: ${labels.map((l) => `\`${l}\``).join(", ") || "–"}. Reference: Remotion stills (lossless PNG), 1080.`,
  );
  for (const c of commands) lines.push("", "```", c, "```");
  lines.push("");

  lines.push(
    "| composition | frames | mean SSIM | min SSIM | mean PSNR dB | under threshold | not rendered | not in the draw list | worst frames |",
  );
  lines.push("|---|---|---|---|---|---|---|---|---|");
  for (const r of results) {
    const s = r.summary;
    const gaps = Object.entries(r.drawlist.unsupported).map(([k, v]) => `${k} ×${v}`);
    const worst = r.worst
      .slice(0, 3)
      .map((w) => (w.sheet ? `[f${w.frame}](${w.sheet}) ${w.ssim.toFixed(3)}` : `f${w.frame} ${w.ssim.toFixed(3)}`));
    lines.push(
      `| ${r.composition} | ${s.compared}/${s.frames} | ${n(s.ssimMean)} | ${n(s.ssimMin)} | ${n(s.psnrMeanDb, 1)} | ` +
        `${s.belowThreshold} (< ${r.threshold}) | ${s.missing || ""} | ${gaps.join(", ")} | ${worst.join(", ")} |`,
    );
  }
  const scoredAll = results.flatMap((r) => r.frames.filter((f) => f.ssim !== null)) as (FrameResult & {
    ssim: number;
  })[];
  if (scoredAll.length) {
    const ss = scoredAll.map((f) => f.ssim);
    const below = results.reduce((k, r) => k + r.summary.belowThreshold, 0);
    const lost = results.reduce((k, r) => k + r.summary.missing, 0);
    lines.push(
      `| **all ${results.length}** | ${scoredAll.length}/${results.reduce((k, r) => k + r.summary.frames, 0)} | ` +
        `${n(mean(ss))} | ${n(Math.min(...ss))} | | ${below} | ${lost || ""} | | |`,
    );
  }
  lines.push("");

  // which frames fail: by what is on them
  const tags = new Map<string, number[]>();
  const tag = (t: string, v: number) => tags.set(t, [...(tags.get(t) ?? []), v]);
  for (const f of scoredAll) {
    for (const c of f.drawn) tag(`draws ${c}`, f.ssim);
    for (const c of f.features) tag(`op has ${c}`, f.ssim);
    for (const c of f.notInDrawList) tag(`not in the draw list: ${c}`, f.ssim);
    if (!f.notInDrawList.length) tag("everything on screen is in the draw list", f.ssim);
  }
  if (tags.size) {
    lines.push("## By what is on the frame", "");
    lines.push("A frame counts in every row that is true of it, so a low row can be the company it keeps.", "");
    lines.push("| frames with | frames | mean SSIM | min SSIM | under 0.99 |", "|---|---|---|---|---|");
    for (const [t, v] of [...tags].sort((a, b) => mean(a[1]) - mean(b[1]))) {
      lines.push(`| ${t} | ${v.length} | ${n(mean(v))} | ${n(Math.min(...v))} | ${v.filter((x) => x < 0.99).length} |`);
    }
    lines.push("");
  }

  lines.push("## Worst frames", "");
  for (const r of results) {
    if (!r.worst.length && !r.summary.missing) continue;
    lines.push(`### ${r.composition}`, "");
    if (r.drawlist.note) lines.push(`Draw list: ${r.drawlist.from}. ${r.drawlist.note}`, "");
    for (const w of r.worst.slice(0, 3)) {
      const f = r.frames.find((x) => x.frame === w.frame);
      const gap = f?.notInDrawList.length ? `; not in the draw list: ${f.notInDrawList.join(", ")}` : "";
      const has = f?.features.length ? `; ops have ${f.features.join(", ")}` : "";
      lines.push(
        `- frame ${w.frame}, SSIM ${w.ssim.toFixed(4)}, PSNR ${n(w.psnrDb, 1)} dB: ${w.reason}. Draws ${f?.drawn.join(", ") || "nothing"}${has}${gap}`,
      );
      if (w.sheet) lines.push("", `  ![frame ${w.frame}: Remotion, native, difference × 8](${w.sheet})`, "");
    }
    const failed = r.frames.filter((f) => f.error);
    if (failed.length) {
      lines.push("", `Not rendered (${failed.length}):`, "");
      const byError = new Map<string, number[]>();
      for (const f of failed) byError.set(f.error as string, [...(byError.get(f.error as string) ?? []), f.frame]);
      for (const [e, fr] of byError) lines.push(`- frames ${fr.join(", ")}: \`${e.slice(0, 300)}\``);
    }
    lines.push("");
  }

  const ran = new Set(results.map((r) => r.composition));
  const rest = all.filter((f) => !ran.has(f.name));
  if (rest.length) {
    lines.push("## Not compared", "");
    for (const fx of rest) {
      const m = path.join(fx.dir, "manifest.json");
      if (!existsSync(m)) lines.push(`- ${fx.name}: no fixture built`);
      else {
        const manifest = readJson<Manifest>(m);
        if (manifest.status === "skipped")
          lines.push(`- ${fx.name}: skipped, media not on this machine: ${manifest.missing.join(", ")}`);
        else if (!framesIn(path.join(fx.dir, "ref")).size) lines.push(`- ${fx.name}: no Remotion references yet`);
        else lines.push(`- ${fx.name}: not run`);
      }
    }
    lines.push("");
  }
  writeFileSync(path.join(reportDir, "summary.md"), lines.join("\n"));
  console.log(`→ ${path.join(reportDir, "summary.md")}`);
}

// ---------------------------------------------------------------------------------------------------------------

async function main(): Promise<void> {
  const a = args();
  const reportDir = path.resolve(a.opt("report") ?? path.join(PARITY, "report"));
  guardOutputs(PARITY, reportDir);
  const all = discover();

  if (a.cmd === "list") {
    for (const fx of all) {
      const m = path.join(fx.dir, "manifest.json");
      const manifest = existsSync(m) ? readJson<Manifest>(m) : undefined;
      const refs = framesIn(path.join(fx.dir, "ref")).size;
      const sampled =
        manifest?.status === "ok" ? readJson<FramesFile>(path.join(fx.dir, "frames.json")).frames.length : 0;
      console.log(`${fx.name.padEnd(48)} ${manifest ? manifest.status : "no fixture"}  ${refs}/${sampled} references`);
    }
    return;
  }
  if (a.cmd === "fixtures") {
    const max = Number(a.opt("max") ?? 40);
    const seed = a.opt("seed") ? Number(a.opt("seed")) : undefined;
    for (const fx of pick(all, a.names)) {
      const m = buildFixture(fx, max, seed);
      const frames = m.status === "ok" ? readJson<FramesFile>(path.join(fx.dir, "frames.json")).frames.length : 0;
      console.log(
        `${fx.name}: ${m.status}` +
          (m.status === "ok" ? `, ${frames} sample frames of ${m.totalFrames}` : `, missing ${m.missing.join(", ")}`) +
          (m.changes.length ? ` (${m.changes.join("; ")})` : ""),
      );
    }
    return;
  }
  if (a.cmd === "refs") {
    await renderRefs(pick(all, a.names), a.has("force"), Number(a.opt("concurrency") ?? 4));
    return;
  }
  if (a.cmd === "run") {
    const native = a.opt("native");
    if (!native) throw new Error("--native '<command with {drawlist} {public} {out} {frames}>' is needed");
    const dumpsArg = a.opt("drawlists") ?? path.join(PARITY, "..", "drawlists");
    mkdirSync(reportDir, { recursive: true });
    for (const fx of pick(all, a.names)) {
      await runFixture(fx, {
        native,
        label: a.opt("label") ?? "native",
        dumps: dumpsArg === "none" ? null : path.resolve(dumpsArg),
        reportDir,
        threshold: Number(a.opt("threshold") ?? 0.99),
        sheets: Number(a.opt("sheets") ?? 3),
      });
    }
    writeSummary(reportDir, all);
    return;
  }
  if (a.cmd === "report") {
    mkdirSync(reportDir, { recursive: true });
    writeSummary(reportDir, all);
    return;
  }
  console.error(
    readFileSync(import.meta.filename, "utf-8")
      .split("\n")
      .slice(0, 30)
      .join("\n"),
  );
  process.exit(2);
}

await main();
process.exit(0);
