// Image collage (docs/image-collage.md): when each image of a `collage` enters. An image enters as the word that
// names it is spoken: the word written for it in at=, else a word of its file name heard in the block (wd40.png on
// "WD-40", race-trail.jpg on "race"), else it is spread over the block (or stagger= apart). Measured on Oren John's
// collages (~/para/projects/studio-next/research/r15-oren-image-collage.md): an image lands on a word start, a
// frame or two early (median −0.03 s, range −0.14 to +0.03 s).
import type { Token } from "../types/timeline";

export interface CollageImagePlan {
  src: string;
  /** composition ms the image enters */
  startMs: number;
  /** the word it was timed to, if any */
  word?: string;
  /** look=cutout: the edges of the photo that cut its subject off (src/tools/subject-lift.ts, after planning) */
  cut?: string[];
  /** look=cutout: where the subject ends, a share of the cut-out's height from its top (a margin is under it) */
  foot?: number;
}

/** An image enters this long before the start of its word (R15: median −0.03 s). */
export const COLLAGE_LEAD_MS = 33;
/** With no word for any image and no stagger=, images arrive over this share of the block. */
const SPREAD_SHARE = 0.5;
/** A word is looked for this far past the block's end (a cue a little ahead of its words). */
const LOOK_PAST_MS = 500;

const norm = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/** The words of a file name worth matching: `media/collage/race-trail_02.jpg` → race, trail. */
export function nameWords(src: string): string[] {
  const stem = src.replace(/^.*\//, "").replace(/\.[^.]+$/, "");
  return stem
    .split(/[-_\s.]+/)
    .map(norm)
    .filter(
      (w) => w.length >= 2 && !/^\d+$/.test(w) && !["img", "image", "photo", "pic", "shot", "screenshot"].includes(w),
    );
}

function heardAs(t: Token): string {
  return norm(t.displayText ?? t.text);
}

/** `want` heard in token `t`: equal, or one a prefix of the other for words of four letters or more. */
function matches(want: string, t: Token): boolean {
  const heard = heardAs(t);
  if (!want || !heard) return false;
  if (heard === want) return true;
  return want.length >= 4 && heard.length >= 4 && (heard.startsWith(want) || want.startsWith(heard));
}

/**
 * Each image's entry time. at= words are looked for forward in order (a repeated word binds to its next use); a name
 * word anywhere in the block; the rest are spread between the times found, or over the block's first half.
 */
export function timeCollage(
  images: string[],
  at: (string | undefined)[] | undefined,
  stagger: number | undefined,
  tokens: Token[],
  startMs: number,
  endMs: number,
): CollageImagePlan[] {
  const inBlock = tokens.filter((t) => t.startMs >= startMs - 150 && t.startMs <= endMs + LOOK_PAST_MS);
  const used = new Set<Token>();
  let from = 0;
  const found: (CollageImagePlan | undefined)[] = images.map((src, i) => {
    const written = at?.[i];
    if (written) {
      // a written word may be two (`at="salt lake"`): its first word times it
      const want = norm(written.split(/\s+/)[0]);
      for (let j = from; j < inBlock.length; j++)
        if (!used.has(inBlock[j]) && matches(want, inBlock[j])) {
          used.add(inBlock[j]);
          from = j + 1;
          return { src, startMs: inBlock[j].startMs - COLLAGE_LEAD_MS, word: written };
        }
      return undefined;
    }
    for (const w of nameWords(src))
      for (const t of inBlock)
        if (!used.has(t) && matches(w, t)) {
          used.add(t);
          return { src, startMs: t.startMs - COLLAGE_LEAD_MS, word: t.displayText ?? t.text };
        }
    return undefined;
  });
  // the images no word times: stagger= apart after the image before, or spread over the block's first half
  const spanMs = Math.max(0, endMs - startMs);
  const stepMs = stagger !== undefined ? stagger * 1000 : (spanMs * SPREAD_SHARE) / Math.max(1, images.length);
  let last = startMs - stepMs;
  return found.map((f, i) => {
    if (f) {
      last = Math.max(startMs, f.startMs);
      return { ...f, startMs: Math.round(last) };
    }
    last = Math.max(startMs, last + stepMs);
    return { src: images[i], startMs: Math.round(Math.min(last, endMs - 200)) };
  });
}
