// client/paint.ts — the colours and scales both lanes draw with. Constants only.

/** Canvas px per CSS px. */
export const DPR = 2;
/** Below this many px per second, words, labels and edit handles are hidden. */
export const WORD_MIN_PXPS = 14;
export const COL = { cut: "#33363e", silence: "#d99a4e" };
/** One colour per source track: bright, and dimmed for context. */
export const TRACKCOLS = ["#7c5cff", "#e0913b", "#3bd07f", "#d04ec0"];
export const TRACKDIM = ["#6450c8", "#b0742f", "#34a868", "#aa3f9c"];
/** A clip's word edge before it was snapped. */
export const RAWCOL = "#ff5cf0";
