// The native preview's draw list, kept up to date across recompiles by evaluating only the frames an edit can have
// changed (renderer/README.md § Preview). The list lives in memory, one JSON line per frame; after a recompile the
// old and new compositions are diffed (src/changed.ts, made exact for the draw list below), the frames in the
// changed stretches are evaluated again, and only the lines that came out different go to the window, as a patch.
// The whole list is still written after each patch, so the file on disk is always the list a full evaluation gives.
//
// A patch is <list>.patch.jsonl: a header {patch: {base, gen}} and the changed frames. The list's own header
// carries `gen`. The window applies a patch whose base is the gen it shows, and otherwise reads the whole list.

import { closeSync, mkdirSync, openSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import path from "node:path";
import { fullChange, type Built, type Window } from "../changed";
import { drawListHeader, evaluateFrame, FPS, sourcesIn } from "../compositor/evaluate";
import { probeSource } from "../compositor/probe";
import type { SourceInfo, Sources } from "../compositor/types";
import { captionPageWindow } from "../compositor/caption";
import { compositionFrames, msToFrame } from "../compositor/frames";
import { incomingTrim, planSwitches } from "../renderer/switch-runs";
import type { MouthTrack } from "../compositor/mouth";
import { loadMouthTracks } from "../tools/mouth";
import { loadMattes } from "../tools/matte";
import type { MatteIndex } from "../compositor/matte";
import { drawListContext } from "./draw-context";
import type { Composition } from "../types/composition";
import type { CaptionPage } from "../types/timeline";

type Layer = Composition["layers"][number];
type Entry = Layer["entries"][number];

/** Frames of the transition at a split ↔ full layout change (evaluate.ts LAYOUT_TRANSITION_FRAMES), which draws
 *  with the segment before's layout. Only read here as a margin. */
const LAYOUT_TRANSITION_FRAMES = 15;

/** Components whose layout is decided once for the whole entry from the pictures under it (evaluate.ts). */
const LAID_OUT = new Set(["type", "screenshot", "mark"]);

export type FrameChanges = { full: string } | { full?: undefined; frames: number[] };

/** The frames of a composition-time window, rounded outward and padded a frame each side. */
function framesOf([s, e]: Window, total: number, fps: number): [number, number] {
  return [Math.max(0, Math.floor((s / 1000) * fps) - 1), Math.min(total, Math.ceil((e / 1000) * fps) + 1)];
}

/**
 * What draws a continuous video layer at each frame, as a key per frame: frames whose keys match in two
 * compositions draw the same ops. It follows videoLayerOps (evaluate.ts): each run (one video element over
 * consecutive segments, src/renderer/switch-runs.ts) is drawn from where its element starts and what it trims, with
 * its incoming switch (the outgoing one moves it only inside its window, keyed below); inside it, the segment active at the frame (its index and itself), and the segment before
 * through a layout transition; and the switch whose window the frame is in (a push blurs both shots).
 */
function videoFrameKeys(l: Layer | undefined, durationMs: number, fps: number, id: (s: string) => number): string[] {
  const total = compositionFrames(durationMs, fps);
  const keys = new Array<string>(total).fill("");
  if (!l?.entries.length || l.entries[0].component !== "video") return keys;
  const { runs, frames, phases } = planSwitches(
    l.entries.map((e) => e.props as Record<string, unknown>),
    l.entries.map((e) => ({ startMs: e.startMs, endMs: e.endMs })),
    fps,
    durationMs,
  );
  const ids = l.entries.map((e) => id(JSON.stringify(e)));
  const segStart = l.entries.map((e) => msToFrame(e.startMs, fps));
  const draw = (segIndices: number[], from: number, to: number, run: string) => {
    for (let n = Math.max(0, from); n < Math.min(total, to); n++) {
      let a = 0;
      for (let k = 0; k < segIndices.length; k++) if (n >= segStart[segIndices[k]]) a = k;
      const i = segIndices[a];
      let key = `${run}|${i}:${ids[i]}`;
      if (a > 0 && n - segStart[i] < LAYOUT_TRANSITION_FRAMES) key += `<${ids[segIndices[a - 1]]}`;
      keys[n] += key + ";";
    }
  };
  if (runs.length === 1) {
    draw(runs[0].segIndices, 0, total, `one:${frames[0].srcFrame}`);
    return keys;
  }
  runs.forEach((run, ri) => {
    const incoming = phases[ri];
    const outgoing = phases[ri + 1];
    const from = frames[ri].startFrame + (incoming?.halfFrames ?? 0);
    const to = frames[ri].endFrame + (outgoing?.halfFrames ?? 0);
    const trim = frames[ri].srcFrame + (incoming?.halfFrames ?? 0);
    draw(run.segIndices, from, to, JSON.stringify(["run", from, trim]));
  });
  runs.forEach((run, ri) => {
    const incoming = phases[ri];
    if (!incoming) return;
    const from = incoming.cutFrame - incoming.halfFrames;
    const trim = incomingTrim(frames[ri], incoming);
    draw(run.segIndices, from, from + 2 * incoming.halfFrames, JSON.stringify(["in", from, trim, incoming]));
  });
  for (const ph of phases) {
    if (!ph) continue;
    const s = JSON.stringify(ph);
    for (let n = Math.max(0, ph.cutFrame - ph.halfFrames); n < Math.min(total, ph.cutFrame + ph.halfFrames); n++)
      keys[n] += `^${s}`;
  }
  return keys;
}

/**
 * The frames of the new composition whose draw list can differ from the old's, or why the whole list has to be
 * evaluated again. On top of changedWindows (render --changed): an op names its entry by index, so an entry whose
 * index moved counts as changed; a continuous video layer is compared run by run; and anything outside the layers
 * (theme, fonts, size, fps …) or the layers' order evaluates everything.
 */
export function changedFrames(prev: Built, cur: Built, fps = FPS): FrameChanges {
  const p = prev.composition;
  const c = cur.composition;
  const rest = (x: Composition) => JSON.stringify({ ...x, layers: undefined });
  if (rest(p) !== rest(c)) return { full: "the composition's settings changed" };
  const order = (x: Composition) => JSON.stringify(x.layers.map((l) => [l.name, l.zIndex]));
  if (order(p) !== order(c)) return { full: "the layers changed" };
  // render --changed's reasons to start over (duration, size, theme, a layer's settings); its windows are not
  // needed: a deck's clicks change its pictures, not the ops, and the entries are compared more closely below
  const full = fullChange(prev, cur);
  if (full !== undefined) return { full };

  const total = compositionFrames(c.durationMs, fps);
  const ids = new Map<string, number>();
  const id = (s: string) => ids.get(s) ?? (ids.set(s, ids.size), ids.size - 1);
  const spans: [number, number][] = [];
  for (const lb of c.layers) {
    const la = p.layers.find((l) => l.name === lb.name)!;
    if (lb.continuous || la.continuous) {
      const ka = videoFrameKeys(la.continuous ? la : undefined, c.durationMs, fps, id);
      const kb = videoFrameKeys(lb.continuous ? lb : undefined, c.durationMs, fps, id);
      for (let f = 0; f < total; f++) if (ka[f] !== kb[f]) spans.push([f, f + 1]);
      continue;
    }
    // entries by index: the same entry at a new index draws ops that name the new index
    const n = Math.max(la.entries.length, lb.entries.length);
    for (let i = 0; i < n; i++) {
      const ea = la.entries[i];
      const eb = lb.entries[i];
      if (ea && eb && JSON.stringify(ea) === JSON.stringify(eb)) continue;
      const pages = ea && eb ? captionPageSpans(ea, eb, fps) : undefined;
      if (pages) {
        spans.push(...pages);
        continue;
      }
      for (const e of [ea, eb]) if (e) spans.push(framesOf([e.startMs, e.endMs], total, fps));
    }
  }
  const frames = new Set<number>();
  for (const [s, e] of spans) for (let f = Math.max(0, s); f < Math.min(total, e); f++) frames.add(f);
  // an entry laid out once against what is under it (editorial type and screenshot cards beside the face, the
  // marks drawn on a card) draws every one of its frames from that layout: a change under any of them is a change
  // to all of them
  for (const l of c.layers)
    for (const e of l.entries) {
      if (!LAID_OUT.has(e.component)) continue;
      const [s, t] = framesOf([e.startMs, e.endMs], total, fps);
      let hit = false;
      for (let f = s; f < t && !hit; f++) hit = frames.has(f);
      if (hit) for (let f = s; f < t; f++) frames.add(f);
    }
  return { frames: [...frames].sort((x, y) => x - y) };
}

interface Page {
  startMs: number;
  endMs: number;
}

/**
 * A caption entry (one phrase of pages, often the whole video) whose pages alone changed: the frames of the pages
 * that changed, old and new, as captionOps (evaluate.ts) shows them: page i from its start to the next page's start
 * (captionPageWindow), timed from the first page's start. Undefined when anything else about the entry changed.
 */
function captionPageSpans(ea: Entry, eb: Entry, fps: number): [number, number][] | undefined {
  if (ea.component !== "caption" || eb.component !== "caption") return undefined;
  const pa = (ea.props as { pages?: Page[] }).pages ?? [];
  const pb = (eb.props as { pages?: Page[] }).pages ?? [];
  const rest = (e: Entry) => JSON.stringify({ ...e, props: { ...e.props, pages: undefined } });
  if (rest(ea) !== rest(eb) || !pa.length || !pb.length || pa[0].startMs !== pb[0].startMs) return undefined;
  const phraseStartMs = pa[0].startMs;
  const at = msToFrame(ea.startMs, fps);
  const key = (ps: Page[], i: number) => (ps[i] ? JSON.stringify([ps[i], ps[i + 1]?.startMs ?? null]) : "");
  const out: [number, number][] = [];
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if (key(pa, i) === key(pb, i)) continue;
    for (const ps of [pa, pb]) {
      if (!ps[i]) continue;
      const w = captionPageWindow(ps as CaptionPage[], i, phraseStartMs, fps);
      out.push([at + w.startFrame - 1, at + w.endFrame + 2]);
    }
  }
  return out;
}

/** The frames of the entries that name a matte (props.mattes): what a matte growing can change. */
function matteFrames(composition: Composition, total: number, fps: number): number[] {
  const out = new Set<number>();
  for (const l of composition.layers)
    for (const e of l.entries) {
      if (!(e.props as { mattes?: object } | undefined)?.mattes) continue;
      const [a, b] = framesOf([e.startMs, e.endMs], total, fps);
      for (let f = a; f < b; f++) out.add(f);
    }
  return [...out];
}

/** What a source's probe depends on: its file, by mtime and size. */
function fileKey(file: string): string {
  try {
    const s = statSync(file);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return "missing";
  }
}

export interface PreviewUpdate {
  kind: "full" | "patch" | "same";
  /** why a full evaluation */
  reason?: string;
  evaluated: number;
  changed: number;
  ms: { probe: number; diff: number; evaluate: number; write: number; total: number };
}

/**
 * The preview's draw list, held between recompiles. `update` takes the composition a compile made and writes the
 * list (and a patch, when only some frames changed); `frames()` is what a full evaluation would give.
 */
export class PreviewList {
  private built?: Built;
  private header = "";
  /** sources and mouth tracks as JSON: what evaluate reads besides the composition */
  private inputs = "";
  /** the person matte indexes' files, by mtime and size: when only they changed (the analysis store's worker made
   *  more of a matte), only the frames that draw through a matte are evaluated again */
  private mattesKey = "";
  private lines: string[] = [];
  /** from the clock, so a patch left by an earlier preview never names a gen this one writes */
  private gen = Date.now();
  private mouths?: { key: string; tracks: Record<string, MouthTrack> };
  private probes = new Map<string, { key: string; info: SourceInfo }>();

  constructor(
    readonly file: string,
    readonly publicDir: string,
    /** each source's size and rate (tests); else probed with ffprobe, once per file version */
    private readonly known?: Sources,
  ) {}

  get patchFile(): string {
    return this.file.replace(/\.jsonl$/, "") + ".patch.jsonl";
  }

  /** The list's frames, one JSON line each (tests compare them with a full evaluation). */
  frames(): readonly string[] {
    return this.lines;
  }

  private probe(composition: Composition): Sources {
    if (this.known) return this.known;
    const out: Sources = {};
    for (const src of sourcesIn(composition).video) {
      const file = path.resolve(this.publicDir, src);
      const key = fileKey(file);
      let hit = this.probes.get(file);
      if (hit?.key !== key) {
        hit = { key, info: probeSource(file) };
        this.probes.set(file, hit);
      }
      out[src] = hit.info;
    }
    return out;
  }

  /** The teeth effect's mouth tracks, read again only when one of their files changed. */
  private mouthTracks(composition: Composition): { key: string; tracks: Record<string, MouthTrack> } {
    const files = new Set<string>();
    for (const l of composition.layers)
      for (const e of l.entries) {
        const track = (e.props as { teeth?: { track?: string } } | undefined)?.teeth?.track;
        if (track) files.add(track);
      }
    const key = JSON.stringify([...files].sort().map((t) => [t, fileKey(path.resolve(this.publicDir, t))]));
    if (key !== this.mouths?.key) this.mouths = { key, tracks: loadMouthTracks(composition, this.publicDir) };
    return this.mouths;
  }

  /** The person mattes the composition's pictures name (docs/layers.md), read again when one of their files changed. */
  private matteIndexes(composition: Composition): { key: string; indexes: Record<string, MatteIndex> } {
    const indexes = loadMattes(composition, this.publicDir);
    const key = JSON.stringify(
      Object.keys(indexes)
        .sort()
        .map((k) => [k, fileKey(path.resolve(this.publicDir, k))]),
    );
    return { key, indexes };
  }

  update(cur: Built, opts: { full?: boolean } = {}): PreviewUpdate {
    const t0 = performance.now();
    const composition = cur.composition;
    const sources = this.probe(composition);
    const mouths = this.mouthTracks(composition);
    const mattes = this.matteIndexes(composition);
    // the export's own context (./draw-context.ts), with what this list keeps across recompiles handed in: the
    // preview evaluates the frames the export does
    const ctx = drawListContext(composition, this.publicDir, {
      sources,
      mouths: mouths.tracks,
      mattes: mattes.indexes,
    });
    const header = JSON.stringify(drawListHeader(composition, sources, FPS));
    const inputs = JSON.stringify([sources, mouths.key]);
    const t1 = performance.now();
    const total = compositionFrames(composition.durationMs);

    let changes: FrameChanges;
    if (opts.full || !this.built) changes = { full: this.built ? "asked" : "first" };
    else if (header !== this.header) changes = { full: "the header changed (sources, sound, fonts or size)" };
    else if (inputs !== this.inputs) changes = { full: "a source or mouth track changed" };
    else if (this.lines.length !== total) changes = { full: "the length changed" };
    else if (mattes.key !== this.mattesKey) {
      const edited = changedFrames(this.built, cur);
      if (edited.full !== undefined) changes = edited;
      else {
        const all = new Set([...edited.frames, ...matteFrames(composition, total, FPS)]);
        changes = { frames: [...all].sort((a, b) => a - b) };
      }
    } else changes = changedFrames(this.built, cur);
    const t2 = performance.now();

    const evalLine = (f: number) => JSON.stringify(evaluateFrame(composition, f, ctx));
    const changed: number[] = [];
    let evaluated: number;
    try {
      if (changes.full !== undefined) {
        this.lines = Array.from({ length: total }, (_, f) => evalLine(f));
        evaluated = total;
      } else {
        for (const f of changes.frames) {
          const line = evalLine(f);
          if (line !== this.lines[f]) {
            this.lines[f] = line;
            changed.push(f);
          }
        }
        evaluated = changes.frames.length;
      }
    } catch (err) {
      // the lines are part old, part new: the next update starts over
      this.built = undefined;
      throw err;
    }
    const t3 = performance.now();

    this.built = cur;
    this.header = header;
    this.inputs = inputs;
    this.mattesKey = mattes.key;
    const kind: PreviewUpdate["kind"] = changes.full !== undefined ? "full" : changed.length ? "patch" : "same";
    if (kind !== "same") {
      const base = this.gen;
      this.gen++;
      if (kind === "full") rmSync(this.patchFile, { force: true });
      if (kind === "patch")
        writeWhole(this.patchFile, [
          JSON.stringify({ patch: { base, gen: this.gen } }),
          ...changed.map((f) => this.lines[f]),
        ]);
      // the window reads the gen off the list's first line: the gen it already shows is not read again
      writeWhole(this.file, [header.replace(/^\{/, `{"gen":${this.gen},`), ...this.lines]);
    }
    const t4 = performance.now();
    const r = (x: number) => Math.round(x);
    return {
      kind,
      ...(changes.full !== undefined ? { reason: changes.full } : {}),
      evaluated,
      changed: kind === "full" ? total : changed.length,
      ms: { probe: r(t1 - t0), diff: r(t2 - t1), evaluate: r(t3 - t2), write: r(t4 - t3), total: r(t4 - t0) },
    };
  }
}

/** Write the lines to `<file>.partial` and rename it over the file: a reader never sees half of one. */
function writeWhole(file: string, lines: string[]): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.partial`;
  const fd = openSync(tmp, "w");
  try {
    let batch = "";
    for (const l of lines) {
      batch += l + "\n";
      if (batch.length > 1 << 20) {
        writeSync(fd, batch);
        batch = "";
      }
    }
    if (batch) writeSync(fd, batch);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
}
