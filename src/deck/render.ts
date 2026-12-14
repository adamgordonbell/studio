// Render a Slidev deck to video from a click list, on a virtual clock. renderDeck() is the library;
// src/deck/render-cli.ts is the command (`just deck`), and materialize.ts runs that as a subprocess.
//
// clicks: [{ atMs, slide, click }, ...] in timeline order. The first entry is the state at 0.
// The deck is built with `slidev build` (kept in the deck cache under a hash of the deck's sources) and
// served from this process on a free port. `url` skips both and renders a deck
// that is already being served.
//
// The page never sees the wall clock: it runs on a clock the capture advances (clock.ts), so a frame is
// exactly what the deck shows k/fps seconds after a click, however long the capture took.
//
// After each click it renders until the page is idle (no animation running, no rAF or timeout
// pending), then holds the last frame until the next click. Continuous motion never goes idle, so it
// renders every frame up to the next click. Render cost scales with motion, not with video length.
//
// Each click's frames are a segment, kept in the deck cache by what they depend on (the deck's global
// hash, the hashes of the slides either side, size, the states either side, how the page entered; see
// hash.ts, which owns every "is this still current?" question for a deck). Moving a click moves holds, so a timing edit
// re-captures nothing, or just the segments it cut short; editing one slide re-captures that slide's
// segments; a fully cached run never opens the browser. cache: false (and url, which has no deck
// hash) captures everything afresh.
//
// Regions: an element with data-studio-region="<id>" (the deck's <Region id=…/> component) is a hole
// Studio fills with a video (`pos=region:<id>`). Every captured frame records each visible region's box,
// corner radius and opacity, so a region that pops in, moves or fades on a click carries its video
// with it. They're written beside the video as <name>.regions.json (frame → regions, changes only).
//
// Over: what the deck marks <Over> (data-studio-over) is drawn above the videos that fill its regions, so it
// can't be in the deck's video. A deck with over content is captured on two pages at once, driven by one loop:
// one shows the slide without its over content (JPEG → <name>.mp4), the other the over content alone on a
// transparent page (PNG → <name>.over.webm, VP9 with alpha). Every click and every clock step goes to both
// before either takes its picture, so the two layers are the same instants, and the pictures are taken in
// parallel, so the second layer costs little more time than the first.
//
// The parts: clock.ts (the page's clock), build.ts (slidev build, and serving it), browser.ts (the deck in a
// browser, as the controls the capture drives), segments.ts (what a segment is, on the timeline and on disk),
// encode.ts (frames to chunks to videos), hash.ts (what each of them depends on). This file is the capture: the
// loop that takes each segment from the cache or the browser, the workers that run it in parallel, and
// renderDeck, which puts it together.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DeckClicksError, openDeck, type Live } from "./browser";
import { buildDeck, serve } from "./build";
import type { Busy } from "./clock";
import { chunkEncoder, concatList, joinChunks, videoLayers } from "./encode";
import { buildName, buildsDir, deckHashes, segmentKey, segmentKeyBase } from "./hash";
import type { DeckClick } from "./materialize";
import { behindFileFor, overFileFor, usesBehind, usesOver, usesRegions } from "./over";
import {
  frameName,
  planSegments,
  readMeta,
  readRegions,
  REGIONS_FILE,
  regionsFile,
  segmentsDir,
  type Seg,
} from "./segments";
import { regionsFileFor, type RegionMap } from "../regions/regions";

export { usesOver, usesRegions, overFileFor, segmentKey, segmentKeyBase, buildsDir, segmentsDir };
export { DeckClicksError, concatList, planSegments, regionsFile };
export type { DeckClick, Seg };

export interface DeckRenderOptions {
  /** the Slidev entry file (slides.md) */
  entry: string;
  clicks: DeckClick[];
  /** the video to write */
  out: string;
  fps?: number;
  width?: number;
  height?: number;
  /**
   * Device pixels per CSS pixel. The layout stays width x height; the frames are scale times that (2 for
   * OUTPUT 4k), so slides are captured sharp instead of upscaled. Default 1.
   */
  scale?: number;
  /** query string for the deck page (e.g. "nocap") */
  query?: string;
  /** keep the captured frames in this directory instead of a temp dir */
  keepFrames?: string;
  /** the video's length; default: 3 s past the last click */
  durationMs?: number;
  /** render a deck already served here instead of building and serving it */
  url?: string;
  /** reuse and store captured segments (default true; never with `url`) */
  cache?: boolean;
  /**
   * Where segments and built decks are kept: <cacheDir>/segments, <cacheDir>/builds. A project's own
   * (paths.ts getDeckCacheDir) when Studio renders its deck; default DECK_CACHE, for a deck rendered on its own.
   */
  cacheDir?: string;
}

/** How many browsers capture at once: DECK_WORKERS, or a few that leave the machine usable. */
const captureWorkers = () =>
  Number(process.env.DECK_WORKERS) || Math.max(1, Math.min(4, Math.floor(os.availableParallelism() / 3)));

/** The deck cache of a deck rendered outside a project (`just deck`): $STUDIO_CACHE/decks, or ~/.studio-cache/decks. */
export const DECK_CACHE = path.join(process.env.STUDIO_CACHE ?? path.join(os.homedir(), ".studio-cache"), "decks");
/** What a render used from the deck cache, written beside its video: what `motion cache gc` keeps. */
export const usedFileFor = (video: string) => `${video}.used.json`;
export interface DeckCacheUse {
  segments: string[];
  build?: string;
}

export async function renderDeck(o: DeckRenderOptions): Promise<void> {
  const { entry, clicks, out } = o;
  // url renders a deck someone else serves; otherwise it's built and served on the first miss
  const own = !o.url;
  let served: Promise<string> | undefined;
  let server: { url: string; close: () => void } | undefined;
  const fps = o.fps ?? 30;
  const W = o.width ?? 1920;
  const H = o.height ?? 1080;
  const S = o.scale ?? 1;
  const query = o.query ?? "";
  const cacheDir = o.cacheDir ?? DECK_CACHE;
  // The build comes first: it says what each slide is made of (hash.ts), which the segment keys are made from.
  // It is kept under the deck's source hash, so an unchanged deck's is already there.
  const build = own ? buildDeck(entry, cacheDir) : undefined;
  const withOver = usesOver(entry, build);
  const overOut = overFileFor(out);
  const withBehind = usesBehind(entry, build);
  const behindOut = behindFileFor(out);
  const keep = o.keepFrames;
  const durationMs = o.durationMs ?? clicks.at(-1)!.atMs + 3000;
  const totalFrames = Math.round((durationMs / 1000) * fps);
  const dt = 1000 / fps;

  const dir = keep ?? fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "deck-"));
  fs.mkdirSync(dir, { recursive: true });

  // Open the deck in a browser; it is served once, whichever worker asks first.
  const launch = async (): Promise<Live> => {
    served ??= o.url ? Promise.resolve(o.url) : serve(build!).then((sv) => ((server = sv), sv.url));
    return openDeck({ url: await served, entry, clicks, width: W, height: H, scale: S, query, withOver, withBehind });
  };

  const { segs, warnings } = planSegments(clicks, fps, totalFrames);

  const hashes = own ? deckHashes(entry, build) : undefined;
  const withRegions = usesRegions(entry, build);
  const cacheRoot = hashes && o.cache !== false ? segmentsDir(cacheDir) : undefined;
  const base = segmentKeyBase(hashes, W * S, H * S, query, fps, withOver, withBehind);

  const layers = videoLayers(out, overOut, fps, withOver, withBehind ? behindOut : undefined);
  const encoder = chunkEncoder(fps);
  /** the video opens on a slide other than the deck's first: it arrives there on the record */
  const arrives = segs.length > 0 && segs[0].click.slide !== 1;
  let rendered = 0;
  /** the segments captured in this run, by key */
  const captured = new Set<string>();
  const started = Date.now();
  // Capture segments [from, to) of `segs` in order, each from the cache or from a browser of this call's own.
  // The browser starts on the first miss; a fully cached range never opens one.
  const capture = async (segs: Seg[], from: number, to: number, id: number) => {
    let live: Live | undefined;
    let liveAt = -2; // the page shows the end of segment liveAt, exactly as rendered (-2: nothing yet)
    try {
      for (let i = from; i < to; i++) {
        const seg = segs[i];
        seg.key = segmentKey(base, segs, i, hashes);
        const cdir = cacheRoot && path.join(cacheRoot, seg.key);
        const meta = cdir && readMeta(cdir);
        // a segment that went idle fits any gap at least as long; one cut short fits any gap no longer
        const cachedRegions = withRegions && cdir ? readRegions(cdir) : undefined;
        if (meta && (meta.idle || seg.cap <= meta.count) && (!withRegions || cachedRegions)) {
          const n = Math.min(meta.count, seg.cap);
          seg.frames = Array.from({ length: n }, (_, k) => path.join(cdir, frameName(k)));
          if (cachedRegions) seg.regions = cachedRegions.slice(0, n);
          seg.settled = meta.idle && seg.cap >= meta.count;
          // used now: `motion cache gc --days` keeps what was used lately
          const now = new Date();
          fs.utimesSync(cdir, now, now);
        } else {
          live ??= await launch();
          if (liveAt !== i - 1) {
            // bring the page to exactly where segment i-1 left it: from the last settled entry point,
            // replaying any cut-short segments in between off the record
            let j = i;
            while (j > 0 && !segs[j - 1].settled) j--;
            // From the top, the page settles where it loaded (the deck's first slide). A video that opens on a later
            // slide then arrives at it on the record, so that slide's entrance plays in the video's first frames.
            if (j > 0) await live.go(segs[j - 1].click.slide, segs[j - 1].click.click, segs[j - 1].click.face);
            else if (!arrives) await live.go(segs[0].click.slide, segs[0].click.click, segs[0].click.face);
            await live.settle();
            for (let k = j; k < i; k++) {
              if (k > 0 || arrives) await live.go(segs[k].click.slide, segs[k].click.click, segs[k].click.face);
              for (let f = 1; f < segs[k].frames!.length; f++) await live.advance(dt);
            }
          }
          const out = cdir ?? path.join(dir, `seg-${String(i).padStart(4, "0")}`);
          const tmp = `${out}.tmp-${process.pid}-${id}`;
          fs.rmSync(tmp, { recursive: true, force: true });
          fs.mkdirSync(tmp, { recursive: true });
          if (i > 0 || arrives) await live.go(seg.click.slide, seg.click.click, seg.click.face);
          let k = 0;
          let busy: Busy;
          let idle: boolean;
          const regions: RegionMap[] = [];
          for (;;) {
            const marks = await live.marks();
            await live.shot(path.join(tmp, frameName(k)), { over: marks.overShown, behind: marks.behindShown });
            // Whether a deck has regions or over content is read from its files (over.ts) before the browser opens.
            // The page is the truth: if it shows one the reading missed, stop rather than render a video without it.
            const missed = [
              ...(!withRegions && Object.keys(marks.regions).length ? ["a region (data-studio-region)"] : []),
              ...(!withOver && marks.over ? ["over content (data-studio-over)"] : []),
              ...(!withBehind && marks.behind ? ["behind content (data-studio-behind)"] : []),
            ];
            if (missed.length)
              throw new Error(
                `deck ${entry}: slide ${seg.click.slide} shows ${missed.join(" and ")} that Studio did not find in its build or by ` +
                  `reading the deck's files (src/deck/over.ts looks for the tag in the slides and components/). ` +
                  `Write the tag where it can be read, or teach over.ts where this one comes from.`,
              );
            if (withRegions) regions.push(marks.regions);
            rendered++;
            busy = await live.busy();
            idle = !busy.anims && !busy.rafs && !busy.timeouts.length;
            if (k + 1 >= seg.cap || (idle && k >= 1)) break;
            await live.advance(dt);
            k++;
          }
          const count = k + 1;
          // an idle stop records idle; so does a one-frame gap on a page with nothing moving
          const wentIdle = idle && (k >= 1 || seg.cap === 1);
          fs.writeFileSync(path.join(tmp, "meta.json"), JSON.stringify({ count, idle: wentIdle }));
          if (withRegions) fs.writeFileSync(path.join(tmp, REGIONS_FILE), JSON.stringify(regions));
          await encoder.release(out);
          fs.rmSync(out, { recursive: true, force: true });
          fs.renameSync(tmp, out);
          captured.add(seg.key);
          seg.frames = Array.from({ length: count }, (_, f) => path.join(out, frameName(f)));
          seg.settled = wentIdle;
          if (withRegions) seg.regions = regions;
          // start on its chunks now; a failure is raised when the videos are joined
          for (const layer of layers) encoder.encodeChunk(seg, layer).catch(() => undefined);
          liveAt = i;
          const ranToCap = !wentIdle && seg.cap > 1;
          // cut short by the next click while only timers or rAF (no animation) kept the page busy
          if (ranToCap && !busy.anims && (busy.rafs || busy.timeouts.length))
            warnings.push(
              `slide ${seg.click.slide}:${seg.click.click} ran to the next click with no animation running: ${JSON.stringify(busy)}`,
            );
          console.log(
            `${(seg.click.atMs / 1000).toFixed(2)}s ${seg.click.slide}:${seg.click.click}  ${count} frames of ${seg.cap}${ranToCap ? " (to next click)" : ""}`,
          );
        }
      }
    } finally {
      await live?.close();
    }
  };
  try {
    // Workers, as Remotion renders frames on several tabs: the segment list is cut into runs and each run is
    // captured by a browser of its own, at once. A segment depends on the one before it only when that one was
    // cut short mid-motion, which a run can't know about the run before, so each run assumes it starts from a
    // settled page and stores what it captures under the key that says so. Then the pass below goes through the
    // whole list in order with the real keys: it finds nearly everything in the cache, and captures the few
    // segments a wrong guess left out. Needs the cache; a small job isn't worth the browsers.
    const workers = cacheRoot ? Math.min(captureWorkers(), Math.floor(segs.length / 4)) : 1;
    if (workers > 1) {
      // runs of about equal work: a segment costs its frames, up to the few seconds a slide takes to settle
      const cost = segs.map((sg) => Math.min(sg.cap, 3 * fps));
      const total = cost.reduce((a, b) => a + b, 0);
      const cuts = [0];
      for (let i = 0, sum = 0; i < segs.length; i++) {
        if (sum >= (cuts.length * total) / workers) cuts.push(i);
        sum += cost[i];
      }
      cuts.push(segs.length);
      await Promise.all(
        cuts.slice(0, -1).map((from, id) => {
          const mine = segs.map((sg) => ({ ...sg }));
          if (from > 0) mine[from - 1].settled = true;
          return capture(mine, from, cuts[id + 1], id + 1);
        }),
      );
    }
    await capture(segs, 0, segs.length, 0);
  } finally {
    server?.close();
  }
  const reused = segs.filter((sg) => !captured.has(sg.key!)).length;
  const renderMs = Date.now() - started;
  const encodeStarted = Date.now();
  // what these videos are made of, for `motion cache gc`: the segments, and the build the next capture will open
  const use: DeckCacheUse = {
    segments: segs.flatMap((sg) => (sg.key ? [sg.key] : [])),
    build: own ? buildName(entry) : undefined,
  };
  // the chunks not made while capturing: a timing change's (same frames, a new hold), or all of them without a cache
  const chunksOf = layers.map((layer) =>
    segs.filter((sg) => sg.frames?.length).map((sg) => encoder.encodeChunk(sg, layer)),
  );
  await Promise.all(chunksOf.flat());
  for (const [l, layer] of layers.entries()) {
    joinChunks(layer, await Promise.all(chunksOf[l]), dir, durationMs);
    if (cacheRoot) fs.writeFileSync(usedFileFor(layer.video), JSON.stringify(use));
  }
  if (!withOver) for (const f of [overOut, usedFileFor(overOut)]) fs.rmSync(f, { force: true });
  if (!withBehind) for (const f of [behindOut, usedFileFor(behindOut)]) fs.rmSync(f, { force: true });
  const regionsPath = regionsFileFor(out);
  if (withRegions) fs.writeFileSync(regionsPath, JSON.stringify(regionsFile(segs, fps)));
  else fs.rmSync(regionsPath, { force: true });
  for (const w of warnings) console.warn("warning:", w);
  console.log(
    `${segs.length} segments: ${reused} cached, ${segs.length - reused} rendered (${rendered} frames` +
      (rendered ? `, ${(renderMs / rendered).toFixed(0)} ms/frame` : "") +
      `), ${(renderMs / 1000).toFixed(1)} s capture, ${((Date.now() - encodeStarted) / 1000).toFixed(1)} s encode (${encoder.encoded()} of ${chunksOf.flat().length} chunks) → ${out}${withOver ? ` + ${path.basename(overOut)}` : ""}${withBehind ? ` + ${path.basename(behindOut)}` : ""}`,
  );
  if (!keep) fs.rmSync(dir, { recursive: true });
}
