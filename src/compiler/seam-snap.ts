// Hide Descript cuts under picture changes. A seam (where two kept pieces of the take meet) is a
// jump in the host's face; a cut to a shot, a camera switch or a graphic landing on the same frame
// hides it. So a picture change that starts a little after a seam (up to AFTER_MS: the visual
// arrives a beat ahead of its word) or a little before it (up to BEFORE_MS) is moved onto the seam.
// Runs right after resolve, before graphics materialize and syncs fold, so beats and sync points
// are measured from the snapped start.

import type { Phrase } from "../types/timeline";

const AFTER_MS = 1000;
const BEFORE_MS = 300;
/** Verbs whose start changes the whole picture (or the host's place in it). */
const PICTURE_VERBS = new Set(["shot", "active", "graphic", "overlay", "img", "camera"]);

export interface SeamSnap {
  verb: string;
  fromMs: number;
  toMs: number;
}

/** Move picture changes near a seam onto it, by adjusting padStart. Mutates; returns what moved. */
export function snapToSeams(
  phrases: Phrase[],
  seamsMs: number[],
  skip?: (action: Phrase["actions"][number]) => boolean,
): SeamSnap[] {
  const seams = [...new Set(seamsMs)].sort((a, b) => a - b);
  const moved: SeamSnap[] = [];
  if (seams.length === 0) return moved;
  const shifted = new Map<string, number>();
  for (const phrase of phrases) {
    for (const action of phrase.actions) {
      if (!PICTURE_VERBS.has(action.verb) || skip?.(action)) continue;
      const a = action as { anchor: number | "^"; padStart?: number; verb: string };
      const base = a.anchor === "^" ? phrase.startMs : phrase.anchors.find((x) => x.index === a.anchor)?.startMs;
      if (base === undefined) continue;
      const at = base + (a.padStart ?? 0);
      // the nearest seam in the window: [at - AFTER_MS, at + BEFORE_MS]
      let best: number | undefined;
      for (const s of seams) {
        if (s < at - AFTER_MS || s > at + BEFORE_MS) continue;
        if (best === undefined || Math.abs(s - at) < Math.abs(best - at)) best = s;
      }
      if (best === undefined || best === at) continue;
      a.padStart = (a.padStart ?? 0) + (best - at);
      moved.push({ verb: a.verb, fromMs: at, toMs: best });
      shifted.set(`${String(a.anchor)}@${at}`, best - at);
    }
    // A slide cue on the anchor of a picture change that moved, at the same time, goes with it: in a deck that
    // is the whole frame (the camera in a slide's hole), the slide change is that picture change
    for (const action of phrase.actions) {
      if (action.verb !== "slide") continue;
      const a = action as { anchor: number | "^"; padStart?: number; verb: string };
      const base = a.anchor === "^" ? phrase.startMs : phrase.anchors.find((x) => x.index === a.anchor)?.startMs;
      if (base === undefined) continue;
      const at = base + (a.padStart ?? 0);
      const by = shifted.get(`${String(a.anchor)}@${at}`);
      if (!by) continue;
      a.padStart = (a.padStart ?? 0) + by;
      moved.push({ verb: a.verb, fromMs: at, toMs: at + by });
    }
    shifted.clear();
  }
  return moved;
}
