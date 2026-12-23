/** View segments for the client's tests: a clip and a removed stretch of recording "seq". */
import { asComp, asRef } from "../lib/clock-types.js";
import type { KeptSegment, RemovedSegment } from "../lib/fst/types.js";

export const keptSeg = (sourceStart: number, sourceEnd: number, outStart: number, o: Partial<KeptSegment> = {}): KeptSegment => ({
  type: "kept", playable: true, tauId: `t${sourceStart}`, sourceId: "seq", sourceStart: asRef(sourceStart), sourceEnd: asRef(sourceEnd), outStart: asComp(outStart), outEnd: asComp(outStart + (sourceEnd - sourceStart) / (o.speed ?? 1)),
  dur: sourceEnd - sourceStart, gain: 1, speed: 1, text: "", ...o,
});
export const removedSeg = (sourceStart: number, sourceEnd: number, type: RemovedSegment["type"] = "visible-cut"): RemovedSegment => {
  const at = { sourceId: "seq", sourceStart: asRef(sourceStart), sourceEnd: asRef(sourceEnd), playable: false } as const;
  return type === "visible-cut" ? { type, ...at } : { type, ...at, duration: sourceEnd - sourceStart };
};
