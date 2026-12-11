// A kit graphic that leaves a column for the host (`host: { side, widthFrac }`) shoves the base video into that
// column and hides the PiP. When the PiP is in a slide's region, the slide lays the frame out: no split, no gap.
import { describe, expect, it } from "vitest";
import { planComposition } from "../src/planner/plan-composition";
import type { FlatAction, Timeline } from "../src/types/timeline";
import type { Composition, VideoProps } from "../src/types/composition";

const VIDEOS = { head: "head.mp4", deck: "deck.mp4" };
const plan = (actions: FlatAction[]): Composition =>
  planComposition({
    timeline: { videos: VIDEOS, durationMs: 10_000, tokens: [], actions } as Timeline,
    width: 1920,
    height: 1080,
  });
const panel: FlatAction = {
  verb: "overlay",
  startMs: 2000,
  endMs: 6000,
  src: "panel.webm",
  pos: "full",
  host: { side: "right", widthFrac: 0.427 },
} as unknown as FlatAction;
const pipSpans = (c: Composition) =>
  c.layers.filter((l) => l.name.startsWith("pip")).flatMap((l) => l.entries.map((e) => [e.startMs, e.endMs]));
const layouts = (c: Composition) =>
  c.layers.find((l) => l.name === "video")!.entries.map((e) => (e.props as VideoProps).layout ?? "full");

describe("a host-claiming graphic over a deck", () => {
  it("leaves a PiP in a region and the deck's layout alone", () => {
    const c = plan([
      { verb: "active", startMs: 0, name: "deck", pip: "head", pipPos: "region:host" } as FlatAction,
      panel,
    ]);
    expect(pipSpans(c).flat()).not.toContain(2000);
    expect(layouts(c).every((l) => l === "full")).toBe(true);
  });

  it("still hides a corner PiP and splits the video", () => {
    const c = plan([{ verb: "active", startMs: 0, name: "deck", pip: "head", pipPos: "br" } as FlatAction, panel]);
    expect(pipSpans(c).some(([s, e]) => s < 3000 && e > 3000)).toBe(false);
    expect(layouts(c).some((l) => l !== "full")).toBe(true);
  });
});

describe("a slide change with the camera in a slide's hole", () => {
  const active = { verb: "active", startMs: 0, name: "deck", pip: "head", pipPos: "region:host" } as FlatAction;
  const slide = (startMs: number, slideName: string) =>
    ({ verb: "slide", startMs, slideName }) as unknown as FlatAction;
  const overlay = (pos: string) =>
    ({ verb: "overlay", startMs: 1000, endMs: 8000, src: "panel.webm", pos }) as unknown as FlatAction;
  const ends = (c: Composition) =>
    c.layers.flatMap((l) => l.entries.filter((e) => e.component === "overlay").map((e) => e.endMs));

  it("ends a graphic drawn over the frame, as a change of active would", () => {
    expect(ends(plan([active, slide(0, "a"), slide(3000, "b"), overlay("full")]))).toEqual([3000]);
  });

  it("lets a graphic placed in a region play through it", () => {
    expect(ends(plan([active, slide(0, "a"), slide(3000, "b"), overlay("region:screen")]))).toEqual([8000]);
  });
});
