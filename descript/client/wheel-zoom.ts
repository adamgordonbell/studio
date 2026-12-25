// client/wheel-zoom.ts — how much one wheel event zooms a lane.
//
// Input: the event's delta and whether ctrl is on it. Output: the factor to multiply px/s by. A
// trackpad pinch reaches the page as a ctrl wheel with deltas of a few px, where a scroll or a
// mouse wheel sends tens to hundreds; at the scroll's rate a whole pinch barely moved the lane.

const PER_PX = 0.0015;
const PER_PINCH_PX = 0.01;
/** a ctrl wheel this small is a pinch; past it, a real wheel with ctrl held */
const PINCH_MAX = 40;

export function zoomFactor(e: Pick<WheelEvent, "deltaY" | "ctrlKey">): number {
  const pinch = e.ctrlKey && Math.abs(e.deltaY) < PINCH_MAX;
  return Math.exp(-e.deltaY * (pinch ? PER_PINCH_PX : PER_PX));
}
