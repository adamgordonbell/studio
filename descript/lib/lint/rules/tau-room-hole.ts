/**
 * Rule: tau-room-hole (needs audio)
 *
 * The room behind the voices stops: a quiet moment 25 dB or more under the usual quiet of the 20 s around it,
 * 0.15 s or longer, with a hard edge on both sides, where that usual quiet can be heard (lib/audio/room.ts).
 * A gate shut in the middle of talk, a muted stretch, a pause of digital silence. A show gated all through has none:
 * silence is its usual quiet.
 *
 * Good shows have 0 to 0.8 a minute, half of them under 0.2, so a few are no fault (`descript lint` prints the rate
 * beside theirs). A pause put into the composition has words and a tier of its own (lint/added-gap.ts).
 *
 * Severity: warn. No fix.
 */
import { atComp } from "../finding-time.js";
import { ADDED_GAP } from "../added-gap.js";
import { seqSpan, type SeqSpan } from "../finding-span.js";
import { roomOfComp } from "../room.js";
import { compClip } from "../subject.js";
import { defineRule, type Issue } from "../types.js";
import type { CompT, PlayDur } from "../../clock-types.js";

export type TauRoomHolePayload = {
  tauId: string;
  compTime: CompT;
  compTimeEnd: CompT;
  durationS: PlayDur;
  /** dB under the voice: the hole, and the usual quiet around it */
  levelDb: number;
  roomDb: number;
  /** it is a pause put into the composition */
  addedGap: boolean;
} & SeqSpan;

export const tauRoomHoleRule = defineRule({
  name: "tau-room-hole",
  description:
    "The room behind the voices stops for 0.15 s or more: a quiet moment 25 dB under the usual quiet around it, with a hard edge on both sides. A gated show has none. Suspicion, never auto-fix.",
  docReads: "per-composition", // each composition on its own (lint/reuse.ts)
  needs: ["mix"],

  check(inp) {
    const issues: Issue<"tau-room-hole">[] = [];
    for (const view of inp.comps) {
      if (!view.isCut) continue;
      for (const { start, end, tauId, src, gap, level, room } of roomOfComp(inp, view)?.holes ?? []) {
        const durationS = end - start;
        issues.push({
          rule: "tau-room-hole",
          severity: "warn",
          at: atComp(start, end),
          message: `${durationS.toFixed(2)}s hole in the room, ${(room - level).toFixed(0)} dB under the quiet around it${gap ? ` (${ADDED_GAP.says})` : ""}`,
          subject: compClip(tauId, view.id),
          fixable: false,
          data: { tauId, compTime: start, compTimeEnd: end, durationS, levelDb: level, roomDb: room, addedGap: gap, ...seqSpan(...src) },
        });
      }
    }
    return issues;
  },
});
