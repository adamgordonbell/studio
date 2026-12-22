/**
 * row-policy.ts — where the editor's Problems panel and `descript problems` do different things
 * with the same row. Each difference is one value here, passed in by the caller, so settling one is
 * changing one word in PANEL or CLI. test/row-policy.test.ts pins what both do today.
 *
 * Types and two constants; the browser client imports it.
 */

/** The fixes a cut through a sound can carry. */
export type CutFix = "close-seam" | "mute" | "spread-out" | "move-edge";

export interface RowPolicy {
  /** A cut through a sound with several fixes: which is offered (and applied) first. */
  cutFixOrder: readonly [CutFix, CutFix, CutFix, CutFix];
  /** A row that asks which speaker gives way (crosstalk, a tight seam, two mutes).
   *  "ask": nothing is applied until someone picks. "apply": the turn's way on crosstalk, the smaller
   *  move at a tight seam, the first mute at a cut. */
  speakerChoice: "ask" | "apply";
  /** The clip edges a spread leaves on the wrong audio.
   *  "own-clip": only the cut's own clip is put back, after a spread made for that cut.
   *  "every-clip": every clip with an edge in the parted turn follows its own speaker's word. */
  afterSpread: "own-clip" | "every-clip";
  /** Removing a filler while someone else talks over it (their words go too). */
  fillerUnderSpeech: "silence-only" | "cut";
  /** A row on a clip that plays at another speed. */
  spedClip: "refuse" | "edit";
  /** Which clip a seam is closed against.
   *  "nearest-same-recording": the nearest clip that way on the same recording, whatever is between.
   *  "next-clip": the next clip, whatever its recording, silences skipped.
   *  "beside": what plays right beside it, and only if that is the same recording — the lint rule's
   *  own reading, and what `descript edge --to seam` holds a close to (lib/close-seam.ts). */
  seamNeighbour: "nearest-same-recording" | "next-clip" | "beside";
  /** What an ignore remembers of a row with no words of its own. */
  ignoreText: "text-or-message" | "text";
}

/** The editor: its buttons, and the f / m / x keys. */
export const PANEL: RowPolicy = {
  cutFixOrder: ["close-seam", "mute", "spread-out", "move-edge"],
  speakerChoice: "ask",
  afterSpread: "own-clip",
  fillerUnderSpeech: "silence-only",
  spedClip: "refuse",
  seamNeighbour: "nearest-same-recording",
  ignoreText: "text-or-message",
};

/** `descript problems resolve` and `problems fix`. */
export const CLI: RowPolicy = {
  cutFixOrder: ["spread-out", "move-edge", "mute", "close-seam"],
  speakerChoice: "apply",
  afterSpread: "every-clip",
  fillerUnderSpeech: "cut",
  spedClip: "edit",
  seamNeighbour: "next-clip",
  ignoreText: "text",
};
