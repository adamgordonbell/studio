/**
 * reality-buffers.ts — source-page buffer plumbing for client reality playback
 * (Handoff C: raw immutable pages).
 *
 * Pages are the track's RAW FILE audio (/audition?track=i&raw=1 — label clock, no
 * scene taus), so they are immutable under EVERY edit: comp cuts and trims never
 * touched them, and since Handoff C track redact/restore/spread are pure schedule
 * math too (the client applies the scene itself — reality-schedule.ts mapWindowToRaw).
 * No rev, no invalidation, no confirm-gap guard: a decoded page is correct forever.
 *
 * Pages make the span axis canonical: page k of a ref covers raw [k·30, (k+1)·30),
 * a fixed grid (30s windows on 10s-aligned boundaries), so every play over the same
 * material hits the same keys no matter where the window starts. The server serves a
 * fixed-length, zero-padded WAV for any aligned span, including past EOF.
 *
 * The cache itself is the existing PreviewBufferCache (per-site lane LRU) keyed by
 * `page:<k>` sites. Nothing fancier.
 *
 * pageWindowSlices splits a schedule's ABSOLUTE-srcOffset slices at page boundaries
 * into per-(track,page) groups with buffer-relative offsets. Interior split points
 * get explicit ZERO fades — the two parts are sample-contiguous source in different
 * buffers, so any fade there would dip what must be seamless. All fades are explicit
 * on the way in (the reality schedule sets them), so buildPreviewSchedule's
 * adjacency inference never fires on paged slices.
 */

import type { TrackWindowSlices } from "./preview-schedule.js";
import type { PreviewBufferCache } from "./preview-player.js";
import { RENDER_SR } from "./reality-schedule.js";

export const PAGE_SEC = 30;
/** One lane of a page as the server sends it, unzipped: a WAV of 16-bit samples. */
export const PAGE_BYTES = 44 + 2 * PAGE_SEC * RENDER_SR;

const pageIdx = (t: number): number => Math.floor(t / PAGE_SEC);

/** Buffer id for one lane of one page: `${ref}:${trackIdx}@${page}`. */
export function pagedBufferKey(ref: string, trackIdx: number, page: number): string {
  return `${ref}:${trackIdx}@${page}`;
}

/**
 * Split ABSOLUTE-srcOffset window slices (raw clock, mapWindowToRaw output) at page
 * boundaries. Returns per-(track,page) slice groups whose srcOffsets are relative to
 * their page buffer, plus the page set to ensure. Pure math; destTime axis untouched
 * except the split (a part starts exactly where the previous part ends).
 */
export function pageWindowSlices(
  ref: string,
  windowSlices: TrackWindowSlices[],
): { windowSlices: TrackWindowSlices[]; pages: number[] } {
  const groups = new Map<string, TrackWindowSlices>();
  const pages = new Set<number>();
  for (const tw of windowSlices) {
    for (const sl of tw.slices) {
      let srcAt = sl.srcOffset;
      let destAt = sl.destTime;
      let left = sl.dur;
      let first = true;
      while (left > 1e-12) {
        const page = pageIdx(srcAt);
        const pageEnd = (page + 1) * PAGE_SEC;
        const take = Math.min(left, pageEnd - srcAt);
        const last = left - take <= 1e-12;
        const key = pagedBufferKey(ref, tw.trackIdx, page);
        let g = groups.get(key);
        if (!g) {
          g = { trackIdx: tw.trackIdx, bufferKey: key, slices: [] };
          groups.set(key, g);
        }
        pages.add(page);
        g.slices.push({
          srcOffset: srcAt - page * PAGE_SEC,
          destTime: destAt,
          dur: take,
          speed: sl.speed,
          // Exterior fades survive on their edge part; interior split points are
          // seamless source continuations — explicit zero, never inferred.
          xfadeIn: first ? (sl.xfadeIn ?? 0) : 0,
          xfadeOut: last ? (sl.xfadeOut ?? 0) : 0,
        });
        srcAt += take;
        destAt += take / sl.speed;
        left -= take;
        first = false;
      }
    }
  }
  return { windowSlices: [...groups.values()], pages: [...pages].sort((a, b) => a - b) };
}

/** Cache site id for one page. Raw file audio is immutable — no rev, ever. */
export function pageSiteId(page: number): string {
  return `page:${page}`;
}

/**
 * Ensure the decoded RAW lane buffers for a page set through the shared
 * PreviewBufferCache (site = pageSiteId), returning the paged-key buffer map the
 * player consumes. A page fetch is one /audition?raw=1 per lane over the aligned span.
 */
export async function ensurePages(
  cache: PreviewBufferCache,
  ref: string,
  pages: number[],
  trackCount: number,
): Promise<Map<string, AudioBuffer>> {
  const out = new Map<string, AudioBuffer>();
  await Promise.all(
    pages.map(async (k) => {
      const lanes = await cache.ensure(ref, pageSiteId(k), k * PAGE_SEC, (k + 1) * PAGE_SEC, trackCount, { raw: true });
      for (const [trackIdx, buf] of lanes) out.set(pagedBufferKey(ref, trackIdx, k), buf);
    }),
  );
  return out;
}
