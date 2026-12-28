/**
 * Rule: tau-room-noise (needs audio)
 *
 * A steady background far over the usual quiet: 10 dB or more over the quiet of the 20 s around it, for 0.35 s or
 * longer (lib/audio/room.ts). A fan, a hum, a stretch of another take's room. Good shows have next to none.
 *
 * Severity: warn. No fix.
 */
import { atComp } from "../finding-time.js";
import { seqSpan, type SeqSpan } from "../finding-span.js";
import { roomOfComp } from "../room.js";
import { compClip } from "../subject.js";
import { defineRule, type Issue } from "../types.js";
import type { CompT, PlayDur } from "../../clock-types.js";

export type TauRoomNoisePayload = {
  tauId: string;
  compTime: CompT;
  compTimeEnd: CompT;
  durationS: PlayDur;
  /** dB under the voice: the noise, and the usual quiet around it */
  levelDb: number;
  roomDb: number;
} & SeqSpan;

export const tauRoomNoiseRule = defineRule({
  name: "tau-room-noise",
  description: "A steady background 10 dB or more over the usual quiet around it, for 0.35 s or longer. Suspicion, never auto-fix.",
  docReads: "per-composition", // each composition on its own (lint/reuse.ts)
  needs: ["mix"],

  check(inp) {
    const issues: Issue<"tau-room-noise">[] = [];
    for (const view of inp.comps) {
      if (!view.isCut) continue;
      for (const { start, end, tauId, src, level, room } of roomOfComp(inp, view)?.noise ?? []) {
        const durationS = end - start;
        issues.push({
          rule: "tau-room-noise",
          severity: "warn",
          at: atComp(start, end),
          message: `${durationS.toFixed(2)}s of steady noise, ${(level - room).toFixed(0)} dB over the quiet around it`,
          subject: compClip(tauId, view.id),
          fixable: false,
          data: { tauId, compTime: start, compTimeEnd: end, durationS, levelDb: level, roomDb: room, ...seqSpan(...src) },
        });
      }
    }
    return issues;
  },
});
