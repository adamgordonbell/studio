/**
 * edge-inputs.ts — what the sound and the labeling say about where a clip may start and end.
 *
 * Types only, one value per recording, on its clock. The CLI makes the values (build/ may not import audio/); the
 * edge placement reads them.
 */


/** One track's level: an RMS envelope at `hz` samples a second, and the level under which it is silent. */
export type TrackE = { rms: Float64Array; hz: number; threshold: number };

/** A word's tile, read from the labeling file (the producer already floor-walked it:
 *  the same cut points snapStartPost/snapEndPost re-derive). `tail` is the end of
 *  the silence/noise run following the word (= the next own-track word's onset,
 *  or the end of the labeled timeline) — the span a content-cut end may carry. */
export type LabelAnchor = {
  s: number;
  e: number;
  tail?: number;
};

/** What there is of one voice in a recording. */
export interface VoiceSound {
  /** Its own track's level: in an overlap the mix never dips, the speaker's own track does. */
  level?: TrackE;
  /** Its word tiles, sorted by `s`. */
  words?: readonly LabelAnchor[];
  /** Its NOISE tiles (breaths, clicks, room sound: neither a word nor silence), sorted by `s`. The
   *  last stage of an edge reads them as sound. */
  noise?: readonly { s: number; e: number }[];
}

/** One recording as its edges are placed by: every voice in it, on its one clock (sequence time). An
 *  edge is compared with nothing else: another recording's sound is at other moments. */
export interface RecordingSound {
  /** The level of all its tracks together. */
  mix?: TrackE;
  /** By speaker id. */
  voices: ReadonlyMap<string, VoiceSound>;
}

/** Slide options for the loud-edge cut round-up — the tunable superset of the
 *  shared `NotchParams` (see lib/notch-gate.ts).
 *  `loudDb` = activation, only slide a cut whose edge is louder than this (dB);
 *  `gainDb` = target depth, the landing dip must be this much quieter than the
 *  edge — these two ARE the notch gate, defaulted from and shared with the seam
 *  lint that detects the same gate. `reach` = base search distance (s, defaults
 *  to NOTCH_REACH); `reachScale` couples reach to loudness — a louder edge earns
 *  proportionally more reach (`reach += reachScale·(edgeDb − loudDb)`), so a
 *  barely-loud cut barely moves and a very loud one searches farther. `reachScale:
 *  0` = fixed reach. reach/reachScale are the build's OWN search, not shared. */
/** The loud-cut slide's knobs. The slide never takes in a word: an end stops at the next
 *  word's onset, a start at the previous word's end, so a build cannot add text its draft
 *  does not have. A cut with no quiet inside those bounds stays put and the lint reports it. */
export type RefineLoudCuts = {
  reach: number;
  loudDb: number;
  gainDb: number;
  reachScale: number;
};

/**
 * All of it, for one build: what the edges are placed by. What is left out the project does not have
 * (no audio, no labeling), and the placement falls back to the next best; a recording left out keeps
 * its edges on the transcript's word times.
 */
export interface EdgeInputs {
  /** By the media ref the clips play. */
  recordings?: ReadonlyMap<string, RecordingSound>;
  /** The loud-edge slide; left out, no edge slides. */
  refine?: RefineLoudCuts;
}
