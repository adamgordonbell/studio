/** View segments for the client's tests: a clip and a removed stretch of recording "seq". */
import type { KeptSegment, RemovedSegment } from "../lib/fst/types.js";

export const keptSeg = (sourceStart: number, sourceEnd: number, outStart: number, o: Partial<KeptSegment> = {}): KeptSegment => ({
  type: "kept", playable: true, tauId: `t${sourceStart}`, sourceId: "seq", sourceStart, sourceEnd, outStart, outEnd: outStart + (sourceEnd - sourceStart) / (o.speed ?? 1),
  dur: sourceEnd - sourceStart, gain: 1, speed: 1, text: "", ...o,
});
export const removedSeg = (sourceStart: number, sourceEnd: number, type: RemovedSegment["type"] = "visible-cut"): RemovedSegment => {
  const at = { sourceId: "seq", sourceStart, sourceEnd, playable: false } as const;
  return type === "visible-cut" ? { type, ...at } : { type, ...at, duration: sourceEnd - sourceStart };
};
