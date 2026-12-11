import { describe, expect, it } from "vitest";
import { layRegionPips, OVER_Z, REGION_PIP_Z } from "../src/deck/over";
import type { Composition } from "../src/types/composition";

const pip = (startMs: number, endMs: number, pos: string) => ({ startMs, endMs, component: "pip", props: { pos } });

describe("layRegionPips", () => {
  it("moves region PiPs under Studio's graphics and keeps corner PiPs on top", () => {
    const composition = {
      durationMs: 10_000,
      layers: [
        { name: "video", zIndex: 0, entries: [] },
        { name: "overlay", zIndex: 4, entries: [] },
        { name: "deck-over", zIndex: OVER_Z, entries: [] },
        { name: "pip", zIndex: 9, entries: [pip(0, 4000, "region:host"), pip(4000, 8000, "br")] },
      ],
    } as unknown as Composition;
    layRegionPips(composition);
    const names = composition.layers.map((l) => `${l.name}:${l.zIndex}`);
    expect(names).toEqual(["video:0", `pip-region:${REGION_PIP_Z}`, "overlay:4", `deck-over:${OVER_Z}`, "pip:9"]);
    expect(composition.layers.find((l) => l.name === "pip")!.entries).toHaveLength(1);
  });

  it("drops the PiP layer when every PiP is in a region", () => {
    const composition = {
      durationMs: 1000,
      layers: [{ name: "pip", zIndex: 9, entries: [pip(0, 1000, "region:*")] }],
    } as unknown as Composition;
    layRegionPips(composition);
    expect(composition.layers.map((l) => l.name)).toEqual(["pip-region"]);
  });
});
