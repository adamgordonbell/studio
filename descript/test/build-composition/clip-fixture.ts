/** clip-fixture.ts — a clip of the build made by hand: two words long, on a recording "tape". */
import { asRef } from "../../lib/clock-types.js";
import type { AudioClip } from "../../lib/build/build-clip.js";
import type { ScriptSegment } from "../../lib/script.js";

/** `from`–`to` in seconds; its first word starts at `from`, its last ends at `to`. */
export function audioClip(from: number, to: number, more: Partial<AudioClip> = {}): AudioClip {
  const line: ScriptSegment = { type: "speech", speaker: "Sam", text: `${from}-${to}` };
  return {
    kind: "audio",
    lines: [line],
    headings: [],
    mediaRefId: "tape",
    offset: asRef(from),
    duration: to - from,
    first: { speaker: "sam", onset: from, end: from, prevEnd: null },
    last: { speaker: "sam", onset: (from + to) / 2, end: to, nextOnset: null },
    end: "cut",
    ...more,
  };
}
