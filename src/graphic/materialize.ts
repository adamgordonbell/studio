// Word-timed graphics: `graphic` cues render a graphic from a Remotion kit (`KIT <path>` header) with
// its moments placed on spoken words.
//
//   KIT <path to the kit>
//   …Deploy to **dev**, and run a **smoke test**. … Then an **approval** … each production **region**. **It works**.
//   > [1]: graphic panel-stages pos=full      (overlay, alpha; `as=shot` for an opaque shot)
//   > [2]: beat stages
//   > [3]: beat smoke
//   > [4]: beat gate
//   > [5]: beat regions
//   > [6]: beat end                           (where it ends; or dur= on the graphic)
//
// Each `beat <name>` sets that beat to its word's time (pad= shifts it; it fires DECK_PAD_MS early by
// default, like a deck click), measured from the graphic's own start. A beat belongs to the most
// recent graphic above it in the script. `beat end` is the graphic's length; without it, dur=,
// else the kit's default length. Beats not cued keep the kit's default time.
//
// This runs on the compiler's phrases, before proxies: every `graphic` action becomes an ordinary
// overlay (or shot) whose src is the rendered file, and the `beat` actions are dropped. Renders are cached in
// out/graphics/ by kit contents + id + props, so a re-timed script re-renders only what moved.
// The kit's side: scripts/render-graphic.mjs (`--list`, and a jobs file).
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Action, GraphicAction, Phrase } from "../types/timeline";
import { toPublicPath } from "../paths";

/** A kit graphic as `render-graphic.mjs --list` describes it. */
export interface KitGraphic {
  id: string;
  seconds: number;
  beats: Record<string, number>;
  alpha: boolean;
  /** The part of the frame the graphic leaves for the host (e.g. a panel down the left leaves the
   *  right 43%): the host video moves there with its face centred, as beside a list panel. */
  host?: { side: "left" | "right"; widthFrac: number };
  /** The kit's component name and the graphic's full props: with the component's own source they
   *  key the render, so editing one component re-renders only its graphics. Absent on older kits. */
  component?: string;
  props?: unknown;
}

/** What the script says about one graphic, in composition time. */
export interface GraphicCue {
  id: string;
  startMs: number;
  durMs?: number;
  beats: { name: string; atMs: number }[];
}

/** The props one graphic renders with: its length and the beats the script set (seconds from its start). */
export interface GraphicPlan {
  id: string;
  seconds: number;
  beats: Record<string, number>;
}

/** A beat this far before its graphic starts is a mistake; less than this (a beat on the same word, fired early) clamps to 0. */
const EARLY_TOLERANCE_MS = 500;

/** Turn one graphic's cues into its render props, checked against what the kit says it has. */
export function planGraphic(cue: GraphicCue, kit: KitGraphic): GraphicPlan {
  const where = `graphic ${cue.id}`;
  const beats: Record<string, number> = {};
  let endMs: number | undefined;
  for (const b of cue.beats) {
    let offset = b.atMs - cue.startMs;
    if (offset < 0) {
      if (offset < -EARLY_TOLERANCE_MS)
        throw new Error(`${where}: beat ${b.name} is ${(-offset / 1000).toFixed(2)}s before the graphic starts`);
      offset = 0;
    }
    if (b.name === "end") {
      endMs = offset;
      continue;
    }
    if (!(b.name in kit.beats)) {
      const known = Object.keys(kit.beats);
      throw new Error(`${where}: no beat "${b.name}" (has: ${known.length ? known.join(", ") : "none"}, end)`);
    }
    if (b.name in beats) throw new Error(`${where}: beat ${b.name} is cued twice`);
    beats[b.name] = Math.round(offset) / 1000;
  }
  if (endMs !== undefined && cue.durMs !== undefined) throw new Error(`${where}: give it dur= or a beat end, not both`);
  const seconds = (endMs ?? cue.durMs ?? kit.seconds * 1000) / 1000;
  // The kit's defaults still apply to beats the script didn't cue; every beat has to land inside the graphic.
  for (const [name, at] of Object.entries({ ...kit.beats, ...beats })) {
    if (at >= seconds)
      throw new Error(
        `${where}: beat ${name} at ${at.toFixed(2)}s is past its end (${seconds.toFixed(2)}s)${name in beats ? "" : " (kit default; cue it)"}`,
      );
  }
  return { id: cue.id, seconds: Math.round(seconds * 1000) / 1000, beats };
}

function actionTimeMs(phrase: Phrase, anchor: number | "^", padStart?: number): number | undefined {
  const base = anchor === "^" ? phrase.startMs : phrase.anchors.find((a) => a.index === anchor)?.startMs;
  return base === undefined ? undefined : base + (padStart ?? 0);
}

/** Expand a leading ~ (the KIT header is written by hand). */
export function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") ? path.join(os.homedir(), p.slice(1)) : p;
}

/** Content hash of everything in the kit that changes what it renders. */
function kitHash(kitDir: string): string {
  const h = crypto.createHash("sha256");
  const walk = (rel: string): void => {
    const abs = path.join(kitDir, rel);
    if (!existsSync(abs)) return;
    if (statSync(abs).isDirectory()) {
      for (const name of readdirSync(abs).sort()) walk(path.join(rel, name));
    } else {
      h.update(rel).update("\0").update(readFileSync(abs)).update("\0");
    }
  };
  for (const rel of ["src", "public", "scripts/render-graphic.mjs", "package-lock.json"]) walk(rel);
  return h.digest("hex").slice(0, 16);
}

/** Node for the kit's scripts: never the harness's preload (NODE_OPTIONS breaks the renderer's browser). */
function runKit(kitDir: string, args: string[], capture: boolean): string {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  const out = execFileSync("node", ["scripts/render-graphic.mjs", ...args], {
    cwd: kitDir,
    env,
    encoding: "utf-8",
    stdio: ["ignore", capture ? "pipe" : "inherit", "inherit"],
    maxBuffer: 64 * 1024 * 1024,
  });
  return typeof out === "string" ? out : "";
}

/** Fingerprint of the files every graphic depends on (the runner, the shell, public assets, deps). */
function kitBaseHash(kitDir: string): string {
  const h = crypto.createHash("sha256");
  const walk = (rel: string): void => {
    const abs = path.join(kitDir, rel);
    if (!existsSync(abs)) return;
    if (statSync(abs).isDirectory()) {
      for (const name of readdirSync(abs).sort()) walk(path.join(rel, name));
    } else {
      h.update(rel).update("\0").update(readFileSync(abs)).update("\0");
    }
  };
  // not scripts/render-graphic.mjs: the runner (encoder speed, parallelism) doesn't change what a graphic shows
  for (const rel of ["public", "package-lock.json", "src/root.tsx", "src/index.ts"]) walk(rel);
  return h.digest("hex");
}

/** A relative import, resolved the way the bundler would (.ts, .tsx, then index). */
function resolveImport(fromFile: string, spec: string): string | undefined {
  const base = path.resolve(path.dirname(fromFile), spec);
  for (const c of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), path.join(base, "index.tsx")])
    if (existsSync(c) && statSync(c).isFile()) return c;
  return undefined;
}

/** Hash of a module and everything it imports, relatively, within the kit. Files count by their path in the kit,
 *  so the same kit at another location keeps its keys (as kitHash does). */
function closureHash(kitDir: string, entry: string, memo: Map<string, string>): string {
  const cached = memo.get(entry);
  if (cached) return cached;
  const seen = new Set<string>();
  const files: string[] = [];
  const visit = (f: string): void => {
    if (seen.has(f)) return;
    seen.add(f);
    files.push(f);
    const src = readFileSync(f, "utf-8");
    for (const m of src.matchAll(/(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g)) {
      const dep = resolveImport(f, m[1]);
      if (dep) visit(dep);
    }
  };
  visit(entry);
  const h = crypto.createHash("sha256");
  const rel = files.map((f) => [path.relative(kitDir, f), f] as const).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [r, f] of rel) h.update(r).update("\0").update(readFileSync(f)).update("\0");
  const out = h.digest("hex");
  memo.set(entry, out);
  return out;
}

/** The kit's component name → the file that defines it, from src/components.ts's imports and table. */
function componentFiles(kitDir: string): Record<string, string> {
  const reg = path.join(kitDir, "src/components.ts");
  if (!existsSync(reg)) return {};
  const src = readFileSync(reg, "utf-8");
  const symbolFile: Record<string, string> = {};
  for (const m of src.matchAll(/import\s*\{([^}]*)\}\s*from\s*["'](\.{1,2}\/[^"']+)["']/g)) {
    const file = resolveImport(reg, m[2]);
    if (!file) continue;
    for (const s of m[1].split(",")) symbolFile[s.trim().replace(/^type\s+/, "")] = file;
  }
  const out: Record<string, string> = {};
  for (const m of src.matchAll(/["']?([\w-]+)["']?\s*:\s*\{\s*component:\s*(\w+)/g)) {
    if (symbolFile[m[2]]) out[m[1]] = symbolFile[m[2]];
  }
  return out;
}

function kitList(kitDir: string, cacheDir: string, hash: string): Record<string, KitGraphic> {
  const listPath = path.join(cacheDir, `kit-${hash}.json`);
  if (!existsSync(listPath)) {
    console.log(`Graphics: reading the kit at ${kitDir}`);
    const out = runKit(kitDir, ["--list"], true).trim().split("\n").pop() ?? "[]";
    writeFileSync(listPath, out);
  }
  const list = JSON.parse(readFileSync(listPath, "utf-8")) as KitGraphic[];
  return Object.fromEntries(list.map((g) => [g.id, g]));
}

/**
 * Render every `graphic` in the phrases and rewrite it to an ordinary overlay/shot on the rendered
 * file; drop the `beat` cues. Mutates `phrases`.
 */
export function materializeGraphics(opts: {
  phrases: Phrase[];
  kit: string | undefined;
  projectDir: string;
  outDir: string;
}): void {
  const { phrases, projectDir, outDir } = opts;
  interface Slot {
    phrase: Phrase;
    index: number;
    action: GraphicAction;
    cue: GraphicCue;
  }
  const slots: Slot[] = [];
  let current: Slot | undefined;

  for (const phrase of phrases) {
    const kept: Action[] = [];
    for (const action of phrase.actions) {
      if (action.verb === "graphic") {
        const startMs = actionTimeMs(phrase, action.anchor, action.padStart);
        if (startMs === undefined) throw new Error(`graphic ${action.id}: its anchor has no time`);
        current = { phrase, index: kept.length, action, cue: { id: action.id, startMs, durMs: action.dur, beats: [] } };
        slots.push(current);
        kept.push(action);
      } else if (action.verb === "beat") {
        if (!current) throw new Error(`beat ${action.name}: no graphic above it`);
        const atMs = actionTimeMs(phrase, action.anchor, action.padStart);
        if (atMs !== undefined) current.cue.beats.push({ name: action.name, atMs });
      } else {
        kept.push(action);
      }
    }
    phrase.actions = kept;
  }
  if (slots.length === 0) return;
  if (!opts.kit) throw new Error("graphic cues need a kit: add a `KIT <path>` line to the header");

  const kitDir = path.resolve(projectDir, expandHome(opts.kit));
  if (!existsSync(path.join(kitDir, "scripts/render-graphic.mjs")))
    throw new Error(`KIT ${opts.kit}: no scripts/render-graphic.mjs in ${kitDir}`);
  const cacheDir = path.join(outDir, "graphics");
  mkdirSync(cacheDir, { recursive: true });
  const hash = kitHash(kitDir);
  const kit = kitList(kitDir, cacheDir, hash);
  // Key each graphic on what it actually renders from: the shared base, its component's import
  // closure and its own props. Falls back to the whole kit when the kit doesn't say.
  const base = kitBaseHash(kitDir);
  const files = componentFiles(kitDir);
  const memo = new Map<string, string>();
  const graphicHash = (g: KitGraphic): string => {
    const file = g.component ? files[g.component] : undefined;
    if (!file || g.props === undefined) return hash;
    return crypto
      .createHash("sha256")
      .update(JSON.stringify([base, closureHash(kitDir, file, memo), g.props]))
      .digest("hex")
      .slice(0, 16);
  };

  const jobs: { id: string; props: object; out: string; alpha: boolean }[] = [];
  for (const slot of slots) {
    const g = kit[slot.cue.id];
    if (!g) throw new Error(`graphic ${slot.cue.id}: not in the kit (${Object.keys(kit).join(", ")})`);
    const plan = planGraphic(slot.cue, g);
    const alpha = slot.action.as === "overlay";
    const props = { seconds: plan.seconds, beats: plan.beats };
    const key = crypto
      .createHash("sha256")
      .update(JSON.stringify([graphicHash(g), plan.id, props, alpha]))
      .digest("hex")
      .slice(0, 12);
    const base = path.join(cacheDir, `${plan.id}-${key}`);
    const file = `${base}.${alpha ? "webm" : "mp4"}`;
    if (!existsSync(file) && !jobs.some((j) => j.out === base)) jobs.push({ id: plan.id, props, out: base, alpha });
    // From here on it's an ordinary overlay (or shot) on the rendered file.
    const { anchor, padStart, padEnd, pos } = slot.action;
    slot.phrase.actions[slot.index] = {
      anchor,
      verb: slot.action.as,
      src: toPublicPath(projectDir, file),
      // dur=next on a graphic shown as a shot: hold (its last frame) until the next shot or switch
      ...((slot.action as { untilNext?: boolean }).untilNext && slot.action.as === "shot"
        ? { untilNext: true }
        : { dur: Math.round(plan.seconds * 1000) }),
      ...(pos ? { pos } : {}),
      // its beats, relative to its start: picture changes `motion pacing` counts
      ...(Object.keys(plan.beats).length ? { marks: Object.values(plan.beats).map((s) => Math.round(s * 1000)) } : {}),
      ...(g.host && slot.action.as === "overlay" ? { host: g.host } : {}),
      ...(padStart !== undefined ? { padStart } : {}),
      ...(padEnd !== undefined ? { padEnd } : {}),
    };
    console.log(
      `Graphic ${plan.id}: ${plan.seconds.toFixed(2)}s` +
        (Object.keys(plan.beats).length
          ? `, ${Object.entries(plan.beats)
              .map(([n, t]) => `${n}@${t.toFixed(2)}`)
              .join(" ")}`
          : ""),
    );
  }
  if (jobs.length > 0) {
    console.log(`Graphics: rendering ${jobs.length} with the kit`);
    const jobsPath = path.join(cacheDir, `jobs-${process.pid}.json`);
    writeFileSync(jobsPath, JSON.stringify(jobs, null, 2));
    try {
      runKit(kitDir, [jobsPath], false);
    } catch (e) {
      // The kit renders several graphics in one browser, and that browser can crash under them on a
      // many-core machine. What it finished is kept; the rest gets one more run.
      const left = jobs.filter((j) => !existsSync(`${j.out}.${j.alpha ? "webm" : "mp4"}`));
      console.error(`Graphics: the kit failed with ${left.length} of ${jobs.length} left; once more`);
      if (left.length === 0) throw e;
      writeFileSync(jobsPath, JSON.stringify(left, null, 2));
      runKit(kitDir, [jobsPath], false);
    }
  }
}
