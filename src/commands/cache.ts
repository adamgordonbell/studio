// `motion cache <example> [gc|clear]`: what a project's deck cache holds, and taking it back.
//
// The deck cache (paths.ts getDeckCacheDir) is every segment a project's decks ever captured and every deck it
// built. Each deck video records what it is made of beside it (render.ts usedFileFor), so:
//   cache          sizes, and how much of it the current videos use
//   cache gc       remove what nothing current uses (--dry-run: say what would go; --days N: keep what was used
//                  in the last N days too). A full render ends with one.
//   cache clear    remove the whole deck cache: the next deck change captures every slide again
//
// What gc removes, and how it knows:
//   deck segments and builds   on no deck video's record
//   proxies, pre-cut sound     named by no script's composition, timeline or proxied props (one folder per project)
//   stills, clips, filmstrips  nothing uses these: they are for looking at, so the ones over a day old go
//   activity measurements      ~/.cache/studio/activity, shared by every project and any video file
//                              (studio activity): those no one has queried in 14 days; its sheets
//                              (~/.cache/studio/activity-sheets) after a day
// Anything made or used in the last hour stays whatever the records say: a compile that is still capturing has
// segments on disk that no record names yet.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { getDeckCacheDir } from "../paths";
// from where they are defined, not through deck/render: that loads the browser (0.2 s on every render and clip)
import { buildsDir } from "../deck/hash";
import type { DeckCacheUse } from "../deck/render";
import { segmentsDir } from "../deck/segments";
import { resolveExample } from "./common";
import { staleMeasurements, staleSheets } from "../tools/activity";

const kb = (p: string): number =>
  existsSync(p) ? Number(execFileSync("du", ["-sk", p], { encoding: "utf-8" }).split("\t")[0]) : 0;
const size = (k: number): string =>
  k >= 1024 * 1024 ? `${(k / 1024 / 1024).toFixed(1)} GB` : `${Math.round(k / 1024)} MB`;
const list = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).filter((n) => !n.includes(".tmp-")) : []);

/** Every deck video under a project's cache, with what it uses (undefined: rendered before use was recorded). */
function deckVideos(projectCache: string): { video: string; use?: DeckCacheUse }[] {
  const found: { video: string; use?: DeckCacheUse }[] = [];
  const walk = (dir: string, depth: number) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name === "decks") continue;
      const p = path.join(dir, e.name);
      if (e.name.startsWith("deck-") && path.basename(dir) === "out") {
        for (const f of readdirSync(p).filter((n) => /\.(mp4|over\.webm)$/.test(n) && !n.includes(".partial-"))) {
          const used = path.join(p, `${f}.used.json`);
          found.push({
            video: path.join(p, f),
            use: existsSync(used) ? (JSON.parse(readFileSync(used, "utf-8")) as DeckCacheUse) : undefined,
          });
        }
      } else if (depth < 4) walk(p, depth + 1);
    }
  };
  if (existsSync(projectCache)) walk(projectCache, 0);
  return found;
}

/** Kept whatever the records say: a compile under way has made things its video doesn't record until it ends. */
const IN_FLIGHT_MS = 3_600_000;
/** How long a still, clip or filmstrip is kept. */
const SCREENSHOT_MS = 86_400_000;

interface Dead {
  what: string;
  paths: string[];
}

/** The script caches of a project: every `out` dir under its cache that holds a composition. */
function scriptOuts(projectCache: string): string[] {
  const outs: string[] = [];
  const walk = (dir: string, depth: number) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory() || ["decks", "proxies", "audio"].includes(e.name) || e.name.startsWith("public-")) continue;
      const p = path.join(dir, e.name);
      if (e.name === "out" && existsSync(path.join(p, "composition.json"))) outs.push(p);
      else if (depth < 3) walk(p, depth + 1);
    }
  };
  if (existsSync(projectCache)) walk(projectCache, 0);
  return outs;
}

/**
 * What a project's cache holds that nothing current uses. `unknown`: deck videos with no record of what they are
 * made of; while there are any, the deck cache can't be judged and is left alone.
 */
export function findDead(projectDir: string, days = 0): { dead: Dead[]; unknown: string[]; cache: string } {
  const cache = getDeckCacheDir(projectDir);
  const projectCache = path.dirname(cache);
  const now = Date.now();
  // used lately: written, or touched by a compile that used it (its access time, compiler/proxies.ts touch)
  const old = (p: string, ms: number) => {
    const s = statSync(p);
    return now - Math.max(s.mtimeMs, s.atimeMs) > ms;
  };
  const grace = Math.max(IN_FLIGHT_MS, days * 86_400_000);
  const videos = deckVideos(projectCache);
  const unknown = videos.filter((v) => !v.use).map((v) => v.video);
  const dead: Dead[] = [];
  if (!unknown.length) {
    const usedSegments = new Set(videos.flatMap((v) => v.use?.segments ?? []));
    const usedBuilds = new Set(videos.flatMap((v) => (v.use?.build ? [v.use.build] : [])));
    const unused = (dir: string, used: Set<string>) =>
      list(dir)
        .filter((n) => !used.has(n))
        .map((n) => path.join(dir, n))
        .filter((p) => old(p, grace));
    dead.push({ what: "deck segments", paths: unused(segmentsDir(cache), usedSegments) });
    dead.push({ what: "deck builds", paths: unused(buildsDir(cache), usedBuilds) });
  }
  const proxies: string[] = [];
  const shots: string[] = [];
  const outs = scriptOuts(projectCache);
  // the composition names the recordings and their pre-cut sound; the proxied copy the last proxy-reading command
  // played names the proxies (commands/pipeline.ts, propsFor). Each compile hit touches what it uses. Every
  // script's names count: out/proxies and out/audio are one folder the project's scripts share (paths.ts
  // sharedOutDir), so a proxy another script plays is in use.
  const named = outs
    .flatMap((out) => ["composition.json", "timeline.json", "composition.proxied.json"].map((f) => path.join(out, f)))
    .filter((f) => existsSync(f))
    .map((f) => readFileSync(f, "utf-8"))
    .join("\n");
  const seen = new Set<string>();
  for (const out of outs)
    for (const dir of ["proxies", "audio"]) {
      const at = path.join(out, dir);
      if (!existsSync(at) || seen.has(realpathSync(at))) continue;
      seen.add(realpathSync(at));
      for (const n of list(at)) {
        const p = path.join(at, n);
        if (!n.endsWith(".json") && !named.includes(n) && old(p, grace)) proxies.push(p);
      }
    }
  for (const out of outs) {
    for (const n of list(path.join(out, "screenshots"))) {
      const p = path.join(out, "screenshots", n);
      if (old(p, Math.max(SCREENSHOT_MS, days * 86_400_000))) shots.push(p);
    }
  }
  dead.push(
    { what: "proxies and pre-cut sound", paths: proxies },
    { what: "stills and clips", paths: shots },
    { what: "activity measurements", paths: staleMeasurements(days) },
    { what: "activity sheets", paths: staleSheets(days) },
  );
  return { dead, unknown, cache };
}

/** Remove what findDead found. Returns the line that says what went. */
export function collect(projectDir: string, opts: { days?: number; dry?: boolean } = {}): string {
  const { dead, unknown } = findDead(projectDir, opts.days);
  let freed = 0;
  const parts: string[] = [];
  for (const { what, paths } of dead) {
    if (!paths.length) continue;
    for (const p of paths) {
      freed += kb(p);
      if (!opts.dry) rmSync(p, { recursive: true, force: true });
    }
    parts.push(`${paths.length} ${what}`);
  }
  const skipped = unknown.length
    ? `; deck cache left alone: ${unknown.length} deck video(s) have no record of what they use (compile their scripts)`
    : "";
  if (!parts.length) return `→ cache: nothing unused${skipped}`;
  return `→ cache: ${opts.dry ? "would remove" : "removed"} ${parts.join(", ")} (${size(freed)})${skipped}`;
}

export function cmdCache(example: string, args: string[]): void {
  const projectDir = resolveExample(example);
  const cache = getDeckCacheDir(projectDir);
  const projectCache = path.dirname(cache);
  const sub = args.find((a) => !a.startsWith("--") && Number.isNaN(Number(a))) ?? "status";
  const dry = args.includes("--dry-run");
  const days = args.includes("--days") ? Number(args[args.indexOf("--days") + 1]) : 0;
  if (Number.isNaN(days)) {
    console.error("✗ cache: --days takes a number");
    process.exit(1);
  }

  if (sub === "clear") {
    const k = kb(cache);
    if (!dry) rmSync(cache, { recursive: true, force: true });
    console.log(`→ ${dry ? "would remove" : "removed"} ${cache} (${size(k)})`);
    return;
  }
  if (sub === "gc") {
    console.log(collect(projectDir, { days, dry }));
    return;
  }
  if (sub !== "status") {
    console.error(`✗ cache: ${sub}? (status, gc [--days N] [--dry-run], clear [--dry-run])`);
    process.exit(1);
  }
  const videos = deckVideos(projectCache);
  const segments = list(segmentsDir(cache));
  const builds = list(buildsDir(cache));
  console.log(`project cache  ${projectCache} (${size(kb(projectCache))})`);
  console.log(`  deck segments  ${segments.length} (${size(kb(segmentsDir(cache)))})`);
  console.log(`  deck builds    ${builds.length} (${size(kb(buildsDir(cache)))})`);
  for (const out of scriptOuts(projectCache))
    console.log(`  ${path.relative(projectCache, out).padEnd(32)} ${size(kb(out))}`);
  console.log(`  deck videos: ${videos.length}`);
  console.log(collect(projectDir, { days, dry: true }).replace("would remove", "gc would remove"));
}
