// Regions: holes a deck slide leaves for Studio to fill (`pos=region:<id>` on a shot, `pip=head
// pos=region:<id>` on an active). The deck renderer records each region's box on every frame
// (src/deck/render.ts, <deck>.regions.json); the pipeline hands each region entry the boxes for its
// window (attachRegions), and the renderer places the video in the box at each frame (regionAt).
import type { Composition, OverlayEntry } from "../types/composition";

/** A region's box in one frame: x, y, w, h as fractions of the frame; r its corner radius (a CSS
 *  percentage, or a fraction of the frame's width); o its opacity (its own times its ancestors'). */
export interface RegionBox {
  x: number;
  y: number;
  w: number;
  h: number;
  r: string | number;
  o: number;
  /** blur on the video (CSS filter: blur() on the region or around it), as a fraction of the frame's width */
  b?: number;
  /** "frame": the video keeps its full-frame size and place, and the region is a window onto it (an iris, a wipe) */
  fit?: "frame";
  /** the region's CSS mix-blend-mode, when it has one (screen: dark footage becomes a light overlay) */
  m?: string;
  /** a camera's place: the slide's <Hole> (global-top.vue draws each as a region). `region:*` takes only these */
  hole?: boolean;
  /** a <Clip>'s region: the file the slide wants played in it (a path in the project), and whether it loops */
  src?: string;
  loop?: boolean;
  /** a hole drawn as a cut-out (<Hole cutout>): above this fraction of the box's height only the person shows (the
   *  recording through its person matte), below it the whole picture. 1 = the person alone (green screen) */
  cut?: number;
}
export type RegionMap = Record<string, RegionBox>;
/** <name>.regions.json: the regions from frame f on, at each frame where any changed. */
export interface RegionsFile {
  fps: number;
  keys: { f: number; regions: RegionMap }[];
}

/** Composition-time windows where some region of some deck is drawn as a cut-out (box.cut > 0). */
export function holeCutWindows(decks: Record<string, RegionsFile>): [number, number][] {
  const out: [number, number][] = [];
  for (const d of Object.values(decks)) {
    let from: number | undefined;
    for (const k of d.keys) {
      const ms = (k.f / d.fps) * 1000;
      const cut = Object.values(k.regions).some((b) => (b.cut ?? 0) > 0);
      if (cut && from === undefined) from = ms;
      else if (!cut && from !== undefined) {
        out.push([from, ms]);
        from = undefined;
      }
    }
    if (from !== undefined) out.push([from, Number.MAX_SAFE_INTEGER]);
  }
  return out;
}

/** Where a deck video's regions go: deck.mp4 → deck.regions.json. */
export const regionsFileFor = (video: string): string => video.replace(/\.mp4$/, "") + ".regions.json";

/** From `ms` (composition clock) on, the region is at `box` (null: not on screen). */
export interface RegionKey {
  ms: number;
  box: RegionBox | null;
}

export const regionId = (pos: unknown): string | undefined =>
  typeof pos === "string" && pos.startsWith("region:") ? pos.slice("region:".length) : undefined;

/** One region's keys from a deck's regions file, within [fromMs, toMs] (plus the one in force at fromMs). */
export function regionKeys(file: RegionsFile, id: string, fromMs: number, toMs: number): RegionKey[] {
  const all: RegionKey[] = [];
  let last = "";
  for (const k of file.keys) {
    const box = k.regions[id] ?? null;
    const json = JSON.stringify(box);
    if (json === last) continue;
    last = json;
    all.push({ ms: (k.f / file.fps) * 1000, box });
  }
  const firstIn = all.findIndex((k) => k.ms > fromMs);
  const start = firstIn === -1 ? all.length - 1 : Math.max(0, firstIn - 1);
  return all.slice(start).filter((k, i) => i === 0 || k.ms <= toMs);
}

/**
 * Give every shot and PiP entry with pos=region:<id> its region's keys (props.regionKeys) and its start
 * (props.regionFromMs), from whichever deck has that region. Run after entries are split and moved
 * (postProcessEdits), so each entry's own window is final. Throws on a region no deck has.
 */
export function attachRegions(
  composition: Composition,
  decks: Record<string, RegionsFile>,
  /** regions that are a slide's own clips (src/deck/clip.ts): never the hole `region:*` means */
  clips = new Set<string>(),
  /** each deck's video as the video layer names it: captions sit in a deck's region only while it is the picture */
  deckSrcs: Record<string, string> = {},
): void {
  // region:* (the scene default): whichever camera hole a deck shows during the entry: a <Hole>, or a
  // <Region id="host"> (the camera's region before <Hole>). Never another <Region>: a captions or screen region is
  // not a place for the camera. Without one, the entry goes back to its usual place (region:*) or goes away
  // (region:*?).
  const isHole = (id: string, b: RegionBox) => !clips.has(id) && (b.hole === true || id === "host");
  const shownIn = (fromMs: number, toMs: number): string | undefined => {
    for (const d of Object.values(decks)) {
      let at: string | undefined;
      for (const k of d.keys) {
        const ms = (k.f / d.fps) * 1000;
        if (ms >= toMs) break;
        const id = Object.keys(k.regions).find((r) => isHole(r, k.regions[r]));
        if (ms <= fromMs) at = id;
        else if (id) return at ?? id;
      }
      if (at) return at;
    }
    return undefined;
  };
  for (const layer of composition.layers) {
    const gone = new Set<unknown>();
    for (const entry of layer.entries) {
      if (!("component" in entry)) continue;
      const e = entry as OverlayEntry;
      // the video entry the PiP was planned from keeps its copy of the position
      const planned = regionId(e.props.pipPos);
      if (planned === "*" || planned === "*?") {
        const found = shownIn(e.startMs, e.endMs);
        if (found) e.props.pipPos = `region:${found}`;
        else delete e.props.pipPos;
      }
      // a slide that zooms (the script's camera verbs) yields the zoom to the camera in its region while the
      // region is on screen: it needs to know when that is
      const held = regionId(e.props.pipPos);
      if (held && e.props.zoomSegments) {
        const deck = Object.values(decks).find((d) => d.keys.some((k) => held in k.regions));
        if (deck) e.props.pipRegionKeys = regionKeys(deck, held, e.startMs, e.endMs);
      }
      const any = regionId(e.props.pos);
      if (any === "*" || any === "*?") {
        const found = shownIn(e.startMs, e.endMs);
        if (found) e.props.pos = `region:${found}`;
        else if (any === "*") delete e.props.pos;
        else gone.add(entry);
      }
    }
    if (gone.size) layer.entries = layer.entries.filter((x) => !gone.has(x));
    for (const entry of layer.entries) {
      if (!("component" in entry)) continue;
      const e = entry as OverlayEntry;
      const id = regionId(e.props.pos);
      if (!id) continue;
      const deck = Object.values(decks).find((d) => d.keys.some((k) => id in k.regions));
      if (!deck) {
        const have = [...new Set(Object.values(decks).flatMap((d) => d.keys.flatMap((k) => Object.keys(k.regions))))];
        throw new Error(
          `pos=region:${id} at ${(e.startMs / 1000).toFixed(1)}s: no deck has a region "${id}"` +
            (have.length ? ` (regions: ${have.join(", ")})` : " (no deck marks any regions: <Region id=…/>)"),
        );
      }
      e.props.regionKeys = regionKeys(deck, id, e.startMs, e.endMs);
      e.props.regionFromMs = e.startMs;
      // captions follow the picture: while the script has cut away from the deck (to the camera, a screen), the
      // slide's region is not on screen, so the captions go back to the script's y=
      const deckName = Object.keys(decks).find((n) => decks[n] === deck);
      const src = deckName !== undefined ? deckSrcs[deckName] : undefined;
      if (e.component === "caption" && src !== undefined)
        e.props.regionKeys = onlyWhile(e.props.regionKeys as RegionKey[], pictureWindows(composition, src));
    }
  }
}

/** The stretches (ms) the video layer shows `src` as the picture. */
export function pictureWindows(composition: Composition, src: string): [number, number][] {
  const video = composition.layers.find((l) => l.name === "video");
  const out: [number, number][] = [];
  for (const e of (video?.entries ?? []) as OverlayEntry[]) {
    if (e.props.src !== src) continue;
    const last = out.at(-1);
    if (last && e.startMs <= last[1] + 1) last[1] = Math.max(last[1], e.endMs);
    else out.push([e.startMs, e.endMs]);
  }
  return out;
}

/** A region's keys with the box taken away (null) outside the windows. */
export function onlyWhile(keys: RegionKey[], windows: [number, number][]): RegionKey[] {
  const inside = (ms: number) => windows.some(([a, b]) => ms >= a && ms < b);
  const boxAt = (ms: number) => {
    let box: RegionBox | null = null;
    for (const k of keys) {
      if (k.ms > ms) break;
      box = k.box;
    }
    return box;
  };
  const times = [...new Set([...keys.map((k) => k.ms), ...windows.flat()])].sort((a, b) => a - b);
  const out: RegionKey[] = [];
  for (const ms of times) {
    const box = inside(ms) ? boxAt(ms) : null;
    if (out.length && JSON.stringify(out.at(-1)!.box) === JSON.stringify(box)) continue;
    out.push({ ms, box });
  }
  return out;
}

/**
 * The composition time at frame `frame` of an entry that starts at `fromMs`. Remotion starts the entry on the whole
 * frame nearest fromMs, so its frames are on the composition's frame grid, not fromMs's: an entry starting between
 * two frames (a piece of a cut recording, src/pipeline.ts postProcessEdits) would otherwise read every key up to a
 * frame early or late.
 */
export function entryMs(fromMs: number | undefined, frame: number, fps: number): number {
  return ((Math.round(((fromMs ?? 0) / 1000) * fps) + frame) / fps) * 1000;
}

/** The region's box at frame `frame` of an entry (null: the slide isn't showing it). */
export function regionAt(props: Record<string, unknown>, frame: number, fps: number): RegionBox | null {
  const keys = props.regionKeys as RegionKey[] | undefined;
  if (!keys?.length) return null;
  const ms = entryMs(props.regionFromMs as number | undefined, frame, fps) + 0.5;
  let box: RegionBox | null = null;
  for (const k of keys) {
    if (k.ms > ms) break;
    box = k.box;
  }
  return box;
}

/**
 * The move the region is in at frame `frame` of an entry: the box it set out from and the box it comes to rest
 * at (a slide's transition or a click reshaping it). The deck records a key only when the box changes, so a move
 * is a run of keys one frame apart. Null when the box is still.
 */
export function regionMoveAt(
  props: Record<string, unknown>,
  frame: number,
  fps: number,
): { from: RegionBox; to: RegionBox } | null {
  const keys = props.regionKeys as RegionKey[] | undefined;
  if (!keys?.length) return null;
  const ms = entryMs(props.regionFromMs as number | undefined, frame, fps) + 0.5;
  let i = -1;
  for (let lo = 0, hi = keys.length - 1; lo <= hi; ) {
    const mid = (lo + hi) >> 1;
    if (keys[mid].ms <= ms) {
      i = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (i < 0 || !keys[i].box) return null;
  const step = (1000 / fps) * 1.5;
  const next = (j: number) => j + 1 < keys.length && keys[j + 1].box && keys[j + 1].ms - keys[j].ms <= step;
  let a = i;
  while (a > 0 && keys[a - 1].box && keys[a].ms - keys[a - 1].ms <= step) a--;
  let b = i;
  while (next(b)) b++;
  // a lone change is a cut, not a move; and past a run's last key the box is at rest there
  if (a === b || (i === b && ms - keys[b].ms > step)) return null;
  // the box before the run's first key is where it was at rest (the run's first key is one frame into the move)
  const from = (a > 0 ? keys[a - 1].box : null) ?? keys[a].box!;
  const to = keys[b].box!;
  const same = (p: RegionBox, q: RegionBox) => p.x === q.x && p.y === q.y && p.w === q.w && p.h === q.h;
  return same(from, to) ? null : { from, to };
}

/** Whether a region is on screen (more there than not) at `ms` on the composition clock. */
export function regionShownAt(keys: RegionKey[] | undefined, ms: number): boolean {
  if (!keys?.length) return false;
  let box: RegionBox | null = null;
  for (const k of keys) {
    if (k.ms > ms + 0.5) break;
    box = k.box;
  }
  return !!box && box.o > 0.5;
}

/** The CSS for a box filling the region: absolutely placed, its corners, its opacity. */
export function regionStyle(box: RegionBox, outW: number): Record<string, string | number> {
  return {
    position: "absolute",
    left: `${box.x * 100}%`,
    top: `${box.y * 100}%`,
    width: `${box.w * 100}%`,
    height: `${box.h * 100}%`,
    borderRadius: typeof box.r === "string" ? box.r : box.r * outW,
    opacity: box.o,
    overflow: "hidden",
  };
}
