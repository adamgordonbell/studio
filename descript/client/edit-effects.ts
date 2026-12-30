// client/edit-effects.ts — what a write changes that this page has cached.
//
// Input: the name or label a write goes by. Output: whether the sequence's own audio changed, so
// the waveform tiles (keyed on source time) are wrong. It must not know what is cached, or when to
// refetch. A write added on the server does not compile until it is placed here.
import type { WriteName } from "../lib/fst/write-request.js";

/** "comp": clips moved, went or changed length; the audio under them is the same.
 *  "track": the audio itself changed, or may have. */
const CHANGES: Record<WriteName, "comp" | "track"> = {
  trim: "comp",
  cut: "comp",
  merge: "comp",
  absorb: "comp",
  space: "comp",
  split: "comp",
  music: "comp",
  "delete-range": "comp",
  "remove-taus": "comp",
  "remove-pool": "comp",
  "resolve-slivers": "comp",
  "trim-silence": "comp",
  "edit-comp": "comp",
  repair: "comp",
  redact: "track",
  restore: "track",
  "silence-range": "track",
  "silence-fillers": "track",
  spread: "track",
  // a reversal can be of either
  undo: "track",
  redo: "track",
  revert: "track",
};

/** Did this write change the sequence's audio? A label no write goes by counts as yes. */
export function changesAudio(label: string): boolean {
  const name = label.split(":", 1)[0];
  return !(name in CHANGES) || CHANGES[name as WriteName] === "track";
}
