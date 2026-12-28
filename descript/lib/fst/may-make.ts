/**
 * may-make.ts — what else a resolution may leave behind.
 *
 * A resolution is a row's offer (row-offer.ts) or a rule's repair (lint/repairs.ts). Each owes the same:
 * the finding it was made for is gone, and any finding it makes is of a rule named here for its kind. A new
 * offer or a rule with a new repair does not compile until it has a row. test/resolution-law.test.ts applies
 * every one of them and compares the findings before and after (delta.ts).
 *
 * What is made is not wrong: closing a seam leaves two clips that play on into each other, which is a
 * finding with a repair of its own.
 */
import type { RepairedRule } from "../lint/repairs.js";
import type { LiveRule } from "../lint/rule-names.js";
import type { RowActionSpec } from "./row-offer.js";

/** One speaker silent where they spoke: a longer pause, two turns with less between them, a cut where the
 *  other is now the louder, the rest of an overlap. */
const SILENCED = ["tau-silence", "tau-suspect-gap", "tau-room-hole", "tau-room-noise", "tau-tight-seam", "tau-cut-sound", "tau-crosstalk", "tau-run-on"] as const satisfies readonly LiveRule[];
/** One speaker's phrase later than it was: the pause it leaves, the next pair of turns. */
const PARTED = [...SILENCED, "tau-suspect-sliver"] as const satisfies readonly LiveRule[];

/** How loud counts as silence is measured over all a composition plays, so any change to that can bring a
 *  pause anywhere in it over the bar, or take one under it: then a stretch without words is not silent.
 *  Likewise what is a hole or a noise, by the quiet near it. */
const LEVEL = ["tau-silence", "tau-suspect-gap", "tau-room-hole", "tau-room-noise"] as const satisfies readonly LiveRule[];

export const MAY_MAKE: Record<RowActionSpec["kind"] | RepairedRule, readonly LiveRule[]> = {
  // a row's offers
  mute: SILENCED,
  "silence-filler": SILENCED,
  spread: PARTED,
  "spread-out": PARTED,
  // what the cut was hiding plays again, and the two clips are one in two pieces
  "close-seam": [...LEVEL, "tau-contiguous-split", "tau-filler", "tau-crosstalk", "tau-suspect-sliver"],
  "move-edge": [...LEVEL, "tau-suspect-seam", "tau-run-on", "tau-filler", "tau-crosstalk"],
  // a cut in place of the word, and what is left of its clip on each side of it
  "remove-filler": [...LEVEL, "tau-suspect-seam", "tau-run-on", "tau-suspect-sliver", "tau-cut-sound", "tau-contiguous-split"],
  "remove-sliver": [...LEVEL, "tau-suspect-seam", "tau-run-on", "tau-cut-sound"],
  "trim-silence": [...LEVEL, "tau-suspect-sliver"],
  merge: [],
  // the clip that grows over it can be a wordless one itself
  absorb: [...LEVEL, "tau-suspect-sliver"],
  // a rule's repair
  "alignment-word-overlong": [],
  "anchor-location-fractional": [],
  "tau-text-drift": [],
  "comp-components-unordered": [],
  "comp-video-card-no-source": [],
  "doc-duplicate-id": [],
  "seq-alignment-source-schema": [],
  "seq-stored-vs-rebuilt": [],
  "tau-contiguous-split": [],
  "track-speaker-change-break": [],
};
