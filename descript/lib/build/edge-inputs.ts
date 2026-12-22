/**
 * edge-inputs.ts — what the sound and the labeling say about where a clip may start and end.
 *
 * Types only, all in sequence time. The CLI makes the values (build/ may not import audio/); the
 * edge placement reads them.
 */


/** One track's level: an RMS envelope at `hz` samples a second, and the level under which it is silent. */
export type TrackE = { rms: Float64Array; hz: number; threshold: number };

/**
 * Per-mediaRef source energy for boundary snapping. Built in the CLI layer
 * (so build/ never imports audio/) and threaded into the edit computation.
 * `rms` is a high-res energy envelope at `hz` samples/sec; `threshold` is the
 * adaptive silence cutoff for that source.
 */
export type EnergyLookup = Map<string, TrackE>;

/**
 * Per-track source energy keyed by speakerId, for word-boundary snapping on the
 * KEPT word's own speaker track (not the combined max-energy envelope, which is
 * masked in overlaps). `othersBySpeaker[sid]` is the max-energy of all OTHER
 * speakers — used to stop an end-cut carrying into the other speaker. Built in
 * the CLI. See docs/snap-cut-points.md. */
export type TrackEnergy = {
  bySpeaker: Map<string, TrackE>;
  othersBySpeaker: Map<string, TrackE>;
};

/** Corrected word anchors per speaker, read from the labeling file (the producer
 *  already floor-walked them — the same cut points snapStartPost/snapEndPost
 *  re-derive). `{s,e}` spans in source time, sorted by `s`. `tail` is the end of
 *  the silence/noise run following the word (= the next own-track word's onset,
 *  or the end of the labeled timeline) — the span a content-cut end may carry. */
export type LabelAnchor = {
  s: number;
  e: number;
  tail?: number;
};
export type LabelAnchors = Map<string, LabelAnchor[]>;
/** The labeling's NOISE tiles per speaker (breaths, clicks, room sound: what is neither a word
 *  nor silence), sequence time, sorted by `s`. Edge placement reads them as sound: an end stops
 *  before the other speaker's noise, a start is not slid back into the kept speaker's. */
export type LabelNoise = Map<string, { s: number; e: number }[]>;

/** What there is of one voice in a recording: its own level, its word tiles, its noise tiles. */
export interface VoiceSound {
  level?: TrackE;
  words?: readonly LabelAnchor[];
  noise?: readonly { s: number; e: number }[];
}

/** One recording as its edges are placed by: every voice in it, on its one clock. */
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
 * All of it, for one build: what `place-edges.ts` places by. A value left out is one the project does
 * not have (no audio, no labeling), and the placement falls back to the next best; none at all leaves
 * every edge on the transcript's word times.
 */
export interface EdgeInputs {
  /** Per recording: the level of all its tracks together. */
  snap?: EnergyLookup;
  /** Per speaker: their own track's level, and everyone else's. */
  trackSnap?: TrackEnergy;
  labelAnchors?: LabelAnchors;
  /** The labeling's noise tiles per speaker (the last stage of an edge reads them as sound). */
  labelNoise?: LabelNoise;
  /** The loud-edge slide; left out, no edge slides. */
  refine?: RefineLoudCuts;
}
