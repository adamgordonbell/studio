// Segments: a deck video is made of one per click, the frames from that click until the page settles (or the
// next click cuts it short), with the last frame held to the next click. This is what a segment is, how the
// click list is cut into them, and how one is laid out on disk.
import fs from "node:fs";
import path from "node:path";
import type { DeckClick } from "./materialize";
import type { RegionMap, RegionsFile } from "../regions/regions";

/** One segment: the frames from a click to the next, `cap` frames long on the timeline */
export interface Seg {
  click: DeckClick;
  cap: number;
  key?: string;
  frames?: string[];
  /** it went idle within its gap, so the next segment starts from a settled page */
  settled?: boolean;
  /** each frame's regions, when the deck has any */
  regions?: RegionMap[];
}
/** Captured segments in a deck cache: segments/<key>/000000.jpg (and .png, its over picture)… plus meta.json and chunks */
export const segmentsDir = (cacheDir: string) => path.join(cacheDir, "segments");
export const frameName = (k: number) => `${String(k).padStart(6, "0")}.jpg`;
/** A frame's over picture, beside it. */
export const overFrame = (frame: string) => frame.replace(/\.jpg$/, ".png");
/** A frame's behind picture (<Behind>), beside it. */
export const behindFrame = (frame: string) => frame.replace(/\.jpg$/, ".behind.png");
export const readMeta = (dir: string): { count: number; idle: boolean } | undefined => {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8")) as { count: number; idle: boolean };
  } catch {
    return undefined;
  }
};

/**
 * Segments: the frames after each effective click, tiled from a running cursor so a click earlier
 * than the one before it (or two in one frame) shortens a segment to nothing instead of shifting
 * everything after it. Out-of-order clicks are reported as warnings.
 */
export function planSegments(
  clicks: DeckClick[],
  fps: number,
  totalFrames: number,
): { segs: Seg[]; warnings: string[] } {
  const warnings: string[] = [];
  const segs: Seg[] = [];
  let cursor = 0;
  for (const [i, c] of clicks.entries()) {
    if (i > 0 && c.atMs < clicks[i - 1].atMs)
      warnings.push(`click ${c.slide}:${c.click} at ${c.atMs} ms is earlier than the click before it`);
    const f0 = Math.max(Math.round((c.atMs / 1000) * fps), cursor);
    const f1 = Math.max(i + 1 < clicks.length ? Math.round((clicks[i + 1].atMs / 1000) * fps) : totalFrames, f0);
    cursor = f1;
    if (f1 > f0) segs.push({ click: c, cap: f1 - f0 });
  }
  return { segs, warnings };
}

/** A segment's per-frame regions, beside its frames. */
export const REGIONS_FILE = "regions.json";

export const readRegions = (dir: string): RegionMap[] | undefined => {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, REGIONS_FILE), "utf8")) as RegionMap[];
  } catch {
    return undefined;
  }
};

/** The segments' per-frame regions on the video's frames (each segment's last frame held to its gap), changes only. */
export function regionsFile(segs: Seg[], fps: number): RegionsFile {
  const keys: RegionsFile["keys"] = [];
  let f0 = 0;
  let last = "";
  for (const seg of segs) {
    for (const [k, r] of (seg.regions ?? []).entries()) {
      const json = JSON.stringify(r);
      if (json !== last) keys.push({ f: f0 + k, regions: r });
      last = json;
    }
    f0 += seg.cap;
  }
  return { fps, keys };
}
