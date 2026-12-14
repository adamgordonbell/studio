import { describe, expect, it } from "vitest";
import { regionsFile, type Seg } from "../src/deck/render";
import {
  attachRegions,
  regionAt,
  regionKeys,
  regionMoveAt,
  type RegionBox,
  type RegionsFile,
} from "../src/regions/regions";
import type { Composition } from "../src/types/composition";

const box = (x: number, o = 1): RegionBox => ({ x, y: 0.5, w: 0.3, h: 0.3, r: 0, o });
const seg = (cap: number, regions: Record<string, RegionBox>[]): Seg =>
  ({ click: { atMs: 0, slide: 1, click: 0 }, cap, regions }) as Seg;

describe("regionsFile", () => {
  it("places each segment's frames on the video's frames, last held, changes only", () => {
    const f = regionsFile([seg(10, [{}, {}]), seg(5, [{ a: box(0.1, 0.5) }, { a: box(0.1) }, { a: box(0.1) }])], 30);
    expect(f.keys.map((k) => k.f)).toEqual([0, 10, 11]);
    expect(f.keys[2].regions.a.o).toBe(1);
  });
});

describe("regionKeys / regionAt", () => {
  const file: RegionsFile = {
    fps: 30,
    keys: [
      { f: 0, regions: {} },
      { f: 30, regions: { a: box(0.1) } },
      { f: 60, regions: { a: box(0.2) } },
      { f: 90, regions: {} },
    ],
  };
  it("keeps the key in force at the start and the ones inside the window", () => {
    const k = regionKeys(file, "a", 1500, 2500);
    expect(k.map((x) => x.ms)).toEqual([1000, 2000]);
  });
  it("looks up the box at a frame of the entry", () => {
    const props = { regionKeys: regionKeys(file, "a", 0, 4000), regionFromMs: 1000 };
    expect(regionAt(props, 0, 30)?.x).toBe(0.1);
    expect(regionAt(props, 30, 30)?.x).toBe(0.2);
    expect(regionAt(props, 60, 30)).toBeNull();
  });
  it("attachRegions names the regions a deck has when one is missing", () => {
    const comp = {
      durationMs: 5000,
      width: 1920,
      height: 1080,
      layers: [
        {
          name: "shot",
          zIndex: 1,
          entries: [{ startMs: 0, endMs: 1000, component: "shot", props: { pos: "region:b" } }],
        },
      ],
    } as unknown as Composition;
    expect(() => {
      attachRegions(comp, { deck: file });
    }).toThrow(/regions: a/);
  });
});

describe("regionMoveAt", () => {
  const b = (x: number, w: number): RegionBox => ({ x, y: 0, w, h: 0.5, r: 0, o: 1 });
  // at rest at A until 1000 ms, a three-frame move (one key a frame), at rest at B from 1100 ms
  const step = 1000 / 30;
  const keys = [
    { ms: 0, box: b(0, 0.2) },
    { ms: 1000, box: b(0.1, 0.25) },
    { ms: 1000 + step, box: b(0.2, 0.3) },
    { ms: 1000 + 2 * step, box: b(0.3, 0.35) },
    { ms: 5000, box: b(0.6, 0.2) }, // a jump, not a move: a cut to somewhere else
  ];
  const props = { regionKeys: keys, regionFromMs: 0 };
  it("is null while the box is at rest", () => {
    expect(regionMoveAt(props, 15, 30)).toBeNull();
    expect(regionMoveAt(props, 60, 30)).toBeNull();
  });
  it("gives the box the move set out from and the one it rests at, from any frame of it", () => {
    for (const f of [30, 31, 32]) expect(regionMoveAt(props, f, 30)).toEqual({ from: b(0, 0.2), to: b(0.3, 0.35) });
  });
  it("treats a lone change after a long hold as a cut", () => {
    expect(regionMoveAt(props, 150, 30)).toBeNull();
  });
});

describe("attachRegions on captions", () => {
  it("gives a caption entry with pos=region:<id> its region's keys", () => {
    const deck: RegionsFile = {
      fps: 30,
      keys: [
        { f: 0, regions: {} },
        { f: 30, regions: { captions: box(0.1) } },
      ],
    };
    const comp = {
      layers: [
        {
          name: "captions",
          entries: [{ startMs: 500, endMs: 3000, component: "caption", props: { pages: [], pos: "region:captions" } }],
        },
      ],
    } as unknown as Composition;
    attachRegions(comp, { deck });
    const props = (comp.layers[0].entries[0] as any).props;
    expect(props.regionFromMs).toBe(500);
    expect(regionAt(props, 0, 30)).toBeNull();
    expect(regionAt(props, 15, 30)?.x).toBe(0.1);
  });
});

describe("captions in a slide region follow the picture", () => {
  it("sit in the slide's region while the deck is the picture, and at y= while the script has cut to the camera", () => {
    // the slide with the captions region is current the whole time; the script cuts to the head from 2 s to 4 s
    const deck: RegionsFile = { fps: 30, keys: [{ f: 0, regions: { captions: box(0.1) } }] };
    const video = (startMs: number, endMs: number, src: string) => ({
      startMs,
      endMs,
      component: "video",
      props: { src },
    });
    const comp = {
      layers: [
        {
          name: "video",
          entries: [
            video(0, 2000, "out/deck-main/main.mp4"),
            video(2000, 4000, "head.mp4"),
            video(4000, 6000, "out/deck-main/main.mp4"),
          ],
        },
        {
          name: "captions",
          entries: [{ startMs: 0, endMs: 6000, component: "caption", props: { pages: [], pos: "region:captions" } }],
        },
      ],
    } as unknown as Composition;
    attachRegions(comp, { main: deck }, new Set(), { main: "out/deck-main/main.mp4" });
    const props = (comp.layers[1].entries[0] as any).props;
    expect(regionAt(props, 30, 30)?.x).toBe(0.1); // 1 s: the deck
    expect(regionAt(props, 90, 30)).toBeNull(); // 3 s: the head, so the captions go back to y=
    expect(regionAt(props, 150, 30)?.x).toBe(0.1); // 5 s: the deck again
  });
});

describe("region:* takes a camera hole, never another region", () => {
  // slide 1 (0–1 s) has only a captions <Region>; slide 2 (from 1 s) has the captions and a <Hole>
  const deck: RegionsFile = {
    fps: 30,
    keys: [
      { f: 0, regions: { captions: box(0.1) } },
      { f: 30, regions: { captions: box(0.1), cam: { ...box(0.5), hole: true } } },
    ],
  };
  const pipAt = (startMs: number, endMs: number, pos: string) => {
    const comp = {
      layers: [{ name: "pip", entries: [{ startMs, endMs, component: "pip", props: { pos } }] }],
    } as unknown as Composition;
    attachRegions(comp, { deck });
    return (comp.layers[0].entries[0] as { props: { pos?: string } } | undefined)?.props.pos;
  };

  it("region:*? on a slide with only a captions region is no PiP", () => {
    expect(pipAt(0, 900, "region:*?")).toBeUndefined();
  });

  it("region:* on a slide with only a captions region goes back to the usual corner", () => {
    expect(pipAt(0, 900, "region:*")).toBeUndefined();
  });

  it("finds the slide's <Hole> past its other regions", () => {
    expect(pipAt(1000, 2000, "region:*?")).toBe("region:cam");
    expect(pipAt(0, 2000, "region:*")).toBe("region:cam");
  });

  it('still takes a <Region id="host">, the camera\'s region before <Hole>', () => {
    const old: RegionsFile = { fps: 30, keys: [{ f: 0, regions: { captions: box(0.1), host: box(0.5) } }] };
    const comp = {
      layers: [{ name: "pip", entries: [{ startMs: 0, endMs: 900, component: "pip", props: { pos: "region:*?" } }] }],
    } as unknown as Composition;
    attachRegions(comp, { deck: old });
    expect((comp.layers[0].entries[0] as { props: { pos?: string } }).props.pos).toBe("region:host");
  });
});
