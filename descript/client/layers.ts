// client/layers.ts — which overlay layers are on, and the colour of a label kind.
//
// In: a layer id, or a lane and label kind. Out: whether it is shown, its key, its colour.
// Must not know: the sidebar that toggles layers or the lanes that draw them (main.ts, widgets/).

import { store } from "./store.js";

/** Is this layer on? */
export const LON = (id: string): boolean => !!store.state.prefs.layerOn[id];
/** The layer id of one label kind on one lane; also its key in localStorage. */
export const labelKey = (lane: string, kind: string): string => lane + "::" + kind;

const FIXED: Record<string, string> = { word: "#6fce6f", silence: "#8a93a3", noise: "#e0a44e" };
const PALETTE = ["#4ea3e0", "#c77dff", "#ff7b9c", "#67d0c0", "#d9b24e", "#8a93a3", "#e0a44e"];

/** A label kind's colour, solid and as a faint fill. A kind without one of its own gets a
 *  palette colour from its name, the same one every time. */
export function labelColour(kind: string): { line: string; fill: string } {
  let line = FIXED[kind];
  if (!line) {
    let h = 0;
    for (let i = 0; i < kind.length; i++) h = (h * 31 + kind.charCodeAt(i)) | 0;
    line = PALETTE[Math.abs(h) % PALETTE.length];
  }
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(line.slice(i, i + 2), 16));
  return { line, fill: `rgba(${r},${g},${b},0.16)` };
}
