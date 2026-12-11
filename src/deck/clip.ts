// Clips: footage a slide declares for itself (`<Clip src="shared/shots/golden-bokeh.mp4" loop />`, the add-on's
// Clip.vue). In the deck's render a clip is a region like any other, one that names its file; the capture records
// that with the region (RegionBox.src), so the clips a deck shows are read from its regions file, as the page
// had them, not from the slides' text. Studio plays the real file in that region whenever the deck is the picture
// and the slide shows it, under the deck's <Over> content. So a card's moving background is the file at full
// quality, not a capture of it.
import type { Composition, OverlayEntry } from "../types/composition";
import type { RegionsFile } from "../regions/regions";

export interface DeckClip {
  /** its region's id: the tag's id=, or clip-<file name> */
  id: string;
  /** as the slide wrote it: a path in the project */
  src: string;
  loop: boolean;
}

/** The region id of a clip without an id=: clip-<file name, without its extension>. Clip.vue derives it; this is its twin. */
export const clipId = (src: string): string =>
  "clip-" +
  src
    .replace(/^.*\//, "")
    .replace(/\.[^.]*$/, "")
    .replace(/[^\w]+/g, "-");

/** The clips a deck's video shows, from the regions its capture recorded. */
export function clipsIn(regions: RegionsFile): DeckClip[] {
  const found = new Map<string, DeckClip>();
  for (const k of regions.keys)
    for (const [id, box] of Object.entries(k.regions)) {
      if (!box.src) continue;
      const prev = found.get(id);
      if (prev && prev.src !== box.src)
        throw new Error(
          `two clips share the region id "${id}" (${prev.src}, ${box.src}) at ${(k.f / regions.fps).toFixed(1)} s: give one an id=`,
        );
      found.set(id, { id, src: box.src, loop: box.loop ?? false });
    }
  return [...found.values()];
}

/** Above the deck's video (0), below shots in regions (2), list panels (5) and the over pass (6). */
export const CLIP_Z = 1;

export interface PlacedClip extends DeckClip {
  /** the clip's file in the project; a proxy-reading command swaps in its proxy (propsFor) */
  file: string;
  srcDurationMs?: number;
}

/** The stretches (ms) a region is on the deck's frames, from its regions file. */
export function regionWindows(file: RegionsFile, id: string, endMs: number): [number, number][] {
  const out: [number, number][] = [];
  let from: number | undefined;
  for (const k of file.keys) {
    const ms = (k.f / file.fps) * 1000;
    const on = id in k.regions;
    if (on && from === undefined) from = ms;
    if (!on && from !== undefined) {
      out.push([from, ms]);
      from = undefined;
    }
  }
  if (from !== undefined) out.push([from, endMs]);
  return out;
}

/**
 * One `shot` entry per stretch where a deck is the base video and a slide shows one of its clips, placed in the
 * clip's region (attachRegions, run after this, gives each its boxes).
 * `decks`: the deck's video path (as the video entries name it) → its regions and clips.
 */
export function attachDeckClips(
  composition: Composition,
  decks: Record<string, { regions: RegionsFile; clips: PlacedClip[] }>,
): void {
  const video = composition.layers.find((l) => l.name === "video");
  if (!video) return;
  const entries: OverlayEntry[] = [];
  const all = video.entries as OverlayEntry[];
  for (let i = 0; i < all.length; i++) {
    const deck = decks[all[i].props.src as string];
    if (!deck?.clips.length) continue;
    let j = i;
    while (j + 1 < all.length && all[j + 1].props.src === all[i].props.src && all[j + 1].startMs <= all[j].endMs + 1)
      j++;
    const [from, to] = [all[i].startMs, all[j].endMs];
    for (const clip of deck.clips)
      for (const [a, b] of regionWindows(deck.regions, clip.id, composition.durationMs)) {
        const startMs = Math.round(Math.max(a, from));
        const endMs = Math.round(Math.min(b, to));
        if (endMs <= startMs) continue;
        entries.push({
          startMs,
          endMs,
          component: "shot",
          props: {
            src: clip.file,
            pos: `region:${clip.id}`,
            ...(clip.loop ? { loop: true } : {}),
            ...(clip.srcDurationMs !== undefined ? { srcDurationMs: clip.srcDurationMs } : {}),
          },
        });
      }
    i = j;
  }
  if (!entries.length) return;
  entries.sort((x, y) => x.startMs - y.startMs);
  composition.layers.push({ name: "deck-clip", zIndex: CLIP_Z, entries });
  composition.layers.sort((x, y) => x.zIndex - y.zIndex);
}
