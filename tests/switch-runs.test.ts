/**
 * The incoming half of a switch transition draws the new shot from before its cut. Near the start of
 * a source, or at a keep boundary under cuts=/edits=, there is not that much source to show: the
 * window shrinks to what exists, and the trim it asks the player for is never negative.
 */
import { describe, it, expect } from "vitest";
import { groupRuns, incomingTrim, planSwitches } from "../src/renderer/switch-runs";
import { postProcessEdits, stampSwitchHandles } from "../src/pipeline";
import { EditMap } from "../src/compiler/edit-map";
import type { Composition, SwitchEnter, VideoProps } from "../src/types/composition";

const FPS = 30;
const seg = (src: string, sourceStartMs: number, enter?: SwitchEnter): Record<string, unknown> => ({
  src,
  layout: "full",
  sourceStartMs,
  ...(enter ? { enter } : {}),
});
const timings = (...bounds: [number, number][]) => bounds.map(([startMs, endMs]) => ({ startMs, endMs }));
const fade = (durationMs = 600, extra: Partial<SwitchEnter> = {}): SwitchEnter => ({
  type: "fade",
  durationMs,
  ...extra,
});

describe("switch-runs — runs and phases", () => {
  it("groups contiguous playback into one run and starts a new one on a source jump or a switch", () => {
    const runs = groupRuns(
      [seg("a.mp4", 0), seg("a.mp4", 1000), seg("a.mp4", 5000), seg("b.mp4", 10000, fade())],
      timings([0, 1000], [1000, 2000], [2000, 3000], [3000, 4000]),
    );
    expect(runs.map((r) => [r.startMs, r.endMs, r.sourceStartMs, r.segIndices])).toEqual([
      [0, 2000, 0, [0, 1]],
      [2000, 3000, 5000, [2]],
      [3000, 4000, 10000, [3]],
    ]);
    expect(runs[2].enter).toEqual(fade());
  });

  it("a switch well inside both sources takes the whole window: half before the cut, half after", () => {
    const { phases, frames } = planSwitches(
      [seg("a.mp4", 0), seg("b.mp4", 20000, fade(600))],
      timings([0, 10000], [10000, 20000]),
      FPS,
    );
    expect(phases[1]).toEqual({ type: "fade", cutFrame: 300, halfFrames: 9, dir: undefined });
    expect(incomingTrim(frames[1], phases[1]!)).toBe(600 - 9);
  });

  it("a shot switched in from the very start of its source has no handle: the window closes to a cut", () => {
    const { phases } = planSwitches(
      [seg("a.mp4", 0), seg("b.mp4", 0, fade(600))],
      timings([0, 10000], [10000, 20000]),
      FPS,
    );
    expect(phases[1]).toBeUndefined();
  });

  it("a shot switched in a few frames into its source keeps only those frames of window", () => {
    // source starts 100 ms (3 frames) in: the incoming half can reach back 3 frames, not 9
    const { phases, frames } = planSwitches(
      [seg("a.mp4", 0), seg("b.mp4", 100, fade(600))],
      timings([0, 10000], [10000, 20000]),
      FPS,
    );
    expect(phases[1]?.halfFrames).toBe(3);
    expect(incomingTrim(frames[1], phases[1]!)).toBe(0);
  });

  it("the trim is never negative even for a phase computed elsewhere", () => {
    expect(
      incomingTrim({ startFrame: 300, endFrame: 600, srcFrame: 2 }, { type: "fade", cutFrame: 300, halfFrames: 9 }),
    ).toBe(0);
  });

  it("a handle from the planner (the keep the shot starts in) caps the window too", () => {
    // the incoming shot's source has plenty before it, but its keep started 67 ms (2 frames) earlier
    const { phases } = planSwitches(
      [seg("a.mp4", 0), seg("b.mp4", 30000, fade(600, { handleMs: 67 }))],
      timings([0, 10000], [10000, 20000]),
      FPS,
    );
    expect(phases[1]?.halfFrames).toBe(2);
    const zero = planSwitches(
      [seg("a.mp4", 0), seg("b.mp4", 30000, fade(600, { handleMs: 0 }))],
      timings([0, 10000], [10000, 20000]),
      FPS,
    );
    expect(zero.phases[1]).toBeUndefined();
  });
});

// --- planner side: the handle comes from the edit map's keeps ---

const comp = (entries: { startMs: number; endMs: number; props: Partial<VideoProps> }[]): Composition =>
  ({
    name: "t",
    durationMs: 60000,
    width: 1920,
    height: 1080,
    theme: {},
    layers: [
      {
        name: "video",
        zIndex: 0,
        entries: entries.map((e) => ({
          startMs: e.startMs,
          endMs: e.endMs,
          component: "video",
          props: { src: "b.mp4", layout: "full", ...e.props },
        })),
      },
    ],
  }) as unknown as Composition;
const videoProps = (c: Composition, i: number) => c.layers[0].entries[i].props as unknown as VideoProps;

describe("switch handles from cuts=/edits=", () => {
  // keeps: source 0–10 s → comp 0–10 s, source 20–30 s → comp 10–20 s
  const edits = new EditMap([
    { sourceStartMs: 0, sourceEndMs: 10000 },
    { sourceStartMs: 20000, sourceEndMs: 30000 },
  ]);

  it("a switch 100 ms into a keep gets a 100 ms handle; one with no edit map is left alone", () => {
    const c = comp([
      { startMs: 0, endMs: 10100, props: { src: "a.mp4" } },
      { startMs: 10100, endMs: 20000, props: { enter: fade() } },
    ]);
    const out = stampSwitchHandles(c, { b: edits }, { a: "a.mp4", b: "b.mp4" });
    expect(videoProps(out, 1).enter).toEqual({ type: "fade", durationMs: 600, handleMs: 100 });
    expect(videoProps(out, 0).enter).toBeUndefined();

    const untouched = stampSwitchHandles(c, { a: edits }, { a: "a.mp4", b: "b.mp4" });
    expect(videoProps(untouched, 1).enter).toEqual(fade());
  });

  it("a switch right on a keep boundary gets a 0 handle", () => {
    const c = comp([
      { startMs: 0, endMs: 10000, props: { src: "a.mp4" } },
      { startMs: 10000, endMs: 20000, props: { enter: fade() } },
    ]);
    expect(videoProps(stampSwitchHandles(c, { b: edits }, { b: "b.mp4" }), 1).enter?.handleMs).toBe(0);
  });

  it("an entry split at a keep boundary keeps its switch on the first piece only", () => {
    const c = comp([{ startMs: 5000, endMs: 15000, props: { enter: fade() } }]);
    const out = postProcessEdits(c, { b: edits }, { b: "b.mp4" });
    const entries = out.layers[0].entries;
    expect(entries.map((e) => [e.startMs, e.endMs])).toEqual([
      [5000, 10000],
      [10000, 15000],
    ]);
    expect((entries[0].props as unknown as VideoProps).enter).toEqual(fade());
    expect((entries[0].props as unknown as VideoProps).sourceStartMs).toBe(5000);
    expect((entries[1].props as unknown as VideoProps).enter).toBeUndefined();
    expect((entries[1].props as unknown as VideoProps).sourceStartMs).toBe(20000);
  });
});
