/**
 * row-policy.ts — the choices the editor's Problems panel and `descript problems` could each make
 * differently with the same row. Each is one value here, passed in by the caller. They used to
 * differ; the owner settled them on the panel's side (2026-12-22, not strongly held), so CLI is PANEL.
 * To give the command line one of its old answers back, name it in CLI: test/row-policy.test.ts keeps
 * those answers and pins what each does.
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
  /** A silent sliver its plan keeps (lib/fst/sliver-plan.ts: harmless, and removing it would tighten the pause).
   *  "dismiss": the key does what "Resolve slivers" does with it. "remove": it deletes the clip. */
  keptSliver: "dismiss" | "remove";
  /** What an ignore remembers of a row with no words of its own. */
  ignoreText: "text-or-message" | "text";
}

/** The editor: its buttons, and the f / m / x keys. It only knows how to put back the cut's own clip
 *  (client/edits-controller.ts), so `every-clip` does not compile here. */
export const PANEL: RowPolicy & { afterSpread: "own-clip" } = {
  cutFixOrder: ["close-seam", "mute", "spread-out", "move-edge"],
  speakerChoice: "ask",
  afterSpread: "own-clip",
  fillerUnderSpeech: "silence-only",
  spedClip: "refuse",
  seamNeighbour: "beside",
  keptSliver: "dismiss",
  ignoreText: "text-or-message",
};

/** `descript problems resolve` and `problems fix`. */
export const CLI: RowPolicy = { ...PANEL };
