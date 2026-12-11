import type { FlatAction } from "../types/timeline";

/**
 * What ends a `dur=next` shot (sorted[i], starting at startMs): the next shot, or the next `active` that changes the
 * picture. An `active` that keeps the same camera and PiP and only moves the PiP's corner isn't a picture change: the
 * shot carries on under it. Undefined: nothing does, and the shot runs to the end of the video.
 */
export function nextPictureChange(sorted: FlatAction[], i: number, startMs: number): FlatAction | undefined {
  const cornerOnly = (j: number): boolean => {
    const a = sorted[j] as { name?: string; pip?: string };
    const prev = sorted
      .slice(0, j)
      .reverse()
      .find((p) => p.verb === "active") as { name?: string; pip?: string } | undefined;
    return !!prev && prev.name === a.name && prev.pip === a.pip;
  };
  return sorted.find(
    (a, j) =>
      j > i &&
      (a.verb === "shot" || (a.verb === "active" && !cornerOnly(j))) &&
      a.startMs + (typeof a.padStart === "number" ? a.padStart : 0) > startMs,
  );
}
