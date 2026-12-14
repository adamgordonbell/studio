import { describe, it, expect } from "vitest";
import { attachDeckClips, clipId, clipsIn, regionWindows } from "../src/deck/clip";
import { attachRegions, type RegionsFile } from "../src/regions/regions";
import type { Composition, OverlayEntry } from "../src/types/composition";

const box = { x: 0, y: 0, w: 1, h: 1, r: 0, o: 1 };
// 30 fps: the clip's region is up for frames 30–89 and from 150 on; the camera's hole from 30 on
const hole = { ...box, hole: true };
const regions: RegionsFile = {
  fps: 30,
  keys: [
    { f: 0, regions: {} },
    { f: 30, regions: { "clip-bokeh": box, head: hole } },
    { f: 90, regions: { head: hole } },
    { f: 150, regions: { "clip-bokeh": box, head: hole } },
  ],
};
describe("deck clips", () => {
  it("reads the clips a deck's video shows from its regions: src, loop, id", () => {
    const withClips: RegionsFile = {
      fps: 30,
      keys: [
        { f: 0, regions: { head: box } },
        { f: 30, regions: { "clip-golden-bokeh": { ...box, src: "shared/shots/golden-bokeh.mp4", loop: true } } },
        { f: 90, regions: { side: { ...box, src: "b-roll/city lights.mp4" } } },
      ],
    };
    expect(clipsIn(withClips)).toEqual([
      { id: "clip-golden-bokeh", src: "shared/shots/golden-bokeh.mp4", loop: true },
      { id: "side", src: "b-roll/city lights.mp4", loop: false },
    ]);
    expect(clipId("b-roll/city lights.mp4")).toBe("clip-city-lights");
  });

  it("two clips on one region id is an error", () => {
    const clash: RegionsFile = {
      fps: 30,
      keys: [
        { f: 0, regions: { bg: { ...box, src: "a.mp4" } } },
        { f: 30, regions: { bg: { ...box, src: "b.mp4" } } },
      ],
    };
    expect(() => clipsIn(clash)).toThrow(/share the region id "bg"/);
  });

  it("finds the stretches a region is on screen", () => {
    expect(regionWindows(regions, "clip-bokeh", 10_000)).toEqual([
      [1000, 3000],
      [5000, 10_000],
    ]);
  });

  it("plays each clip in its region while the deck is the picture, and region:* skips it", () => {
    const video = (startMs: number, endMs: number, src: string) => ({
      startMs,
      endMs,
      component: "video",
      props: { src },
    });
    const composition = {
      durationMs: 10_000,
      layers: [
        {
          name: "video",
          zIndex: 0,
          entries: [video(0, 2000, "deck.mp4"), video(2000, 6000, "head.mp4"), video(6000, 10_000, "deck.mp4")],
        },
        {
          name: "pip",
          zIndex: 9,
          entries: [{ startMs: 6000, endMs: 10_000, component: "pip", props: { pos: "region:*" } }],
        },
      ],
    } as unknown as Composition;
    const clips = [{ id: "clip-bokeh", src: "bokeh.mp4", file: "proxies/bokeh.mp4", loop: true, srcDurationMs: 4000 }];
    attachDeckClips(composition, { "deck.mp4": { regions, clips } });
    attachRegions(composition, { deck: regions }, new Set(["clip-bokeh"]));
    const layer = composition.layers.find((l) => l.name === "deck-clip")!;
    expect(layer.zIndex).toBeGreaterThan(0);
    expect((layer.entries as OverlayEntry[]).map((e) => [e.startMs, e.endMs, e.props.src, e.props.loop])).toEqual([
      [1000, 2000, "proxies/bokeh.mp4", true],
      [6000, 10_000, "proxies/bokeh.mp4", true],
    ]);
    expect((layer.entries[0] as OverlayEntry).props.regionKeys).toBeDefined();
    const pip = composition.layers.find((l) => l.name === "pip")!.entries[0] as OverlayEntry;
    expect(pip.props.pos).toBe("region:head");
  });
});
