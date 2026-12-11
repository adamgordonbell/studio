import { describe, it, expect } from "vitest";
import {
  planComposition,
  planZoomTrack,
  buildDirectiveIndex,
  lookupDirective,
  windowEndAt,
  applyLayoutHandoff,
} from "../src/planner/plan-composition";
import { CAMERA } from "../src/planner/policy";
import { scaleAt } from "../src/zoom";
import type { Timeline, Token, BreatheSegment, JumpSegment } from "../src/types/timeline";
import type { Composition } from "../src/types/composition";

function makeToken(text: string, startMs: number, endMs: number): Token {
  return { text, startMs, endMs };
}

function makeTimeline(overrides: Partial<Timeline> = {}): Timeline {
  return {
    videos: { default: "host.mp4" },
    durationMs: 60000,
    tokens: [],
    actions: [],
    ...overrides,
  };
}

function planSimple(overrides: Partial<Timeline> = {}): Composition {
  return planComposition({
    timeline: makeTimeline(overrides),
    width: 1920,
    height: 1080,
  });
}

describe("planComposition — action timing resolution", () => {
  it("resolves action with explicit dur", () => {
    const result = planSimple({
      actions: [{ verb: "title", startMs: 1000, dur: 3000, text: "Greeting" }],
    });
    const titleLayer = result.layers.find((l) => l.name.includes("title"));
    expect(titleLayer).toBeDefined();
    expect(titleLayer!.entries[0].startMs).toBe(1000);
    expect(titleLayer!.entries[0].endMs).toBe(4000);
  });

  it("uses maxMs when no dur or endMs specified", () => {
    const result = planSimple({
      actions: [{ verb: "title", startMs: 1000, text: "Greeting" }],
    });
    const titleLayer = result.layers.find((l) => l.name.includes("title"));
    expect(titleLayer!.entries[0].startMs).toBe(1000);
    // Title maxDurationMs is 3000
    expect(titleLayer!.entries[0].endMs).toBe(4000);
  });

  it("applies padStart offset to start time", () => {
    const result = planSimple({
      actions: [{ verb: "title", startMs: 1000, dur: 2000, padStart: -200, text: "Greeting" }],
    });
    const titleLayer = result.layers.find((l) => l.name.includes("title"));
    expect(titleLayer!.entries[0].startMs).toBe(800);
    expect(titleLayer!.entries[0].endMs).toBe(2800);
  });

  it("uses range duration for actions with endMs", () => {
    const result = planSimple({
      actions: [{ verb: "img", startMs: 1000, endMs: 2000, src: "test.png" }],
    });
    const imgLayer = result.layers.find((l) => l.name === "img+stack+info-card");
    expect(imgLayer!.entries[0].startMs).toBe(1000);
    expect(imgLayer!.entries[0].endMs).toBe(2000);
  });

  it("uses next action as boundary for smart duration", () => {
    const result = planSimple({
      actions: [
        { verb: "title", startMs: 1000, text: "First" },
        { verb: "title", startMs: 5000, text: "Second" },
      ],
    });
    const titleLayer = result.layers.find((l) => l.name.includes("title"));
    // Two title entries
    expect(titleLayer!.entries).toHaveLength(2);
    // First: smart duration = min(5000-1000, 3000) = 3000
    expect(titleLayer!.entries[0].endMs).toBe(4000);
    // Second: no next action → capped at maxMs (3000)
    expect(titleLayer!.entries[1].endMs).toBe(8000);
  });

  it("a card holds its fixed default whatever the next cue does (name-card / lower-third 3 s)", () => {
    const result = planSimple({
      actions: [
        { verb: "name-card", startMs: 1000, name: "Adam", title: "" },
        { verb: "title", startMs: 1700, text: "Next word" },
        { verb: "lower-third", startMs: 10000, text: "github.com/x" },
      ],
    });
    const cards = result.layers
      .flatMap((l) => l.entries)
      .filter((e) => e.component === "name-card" || e.component === "lower-third");
    expect(cards).toHaveLength(2);
    // Not cut short by the title 0.7 s later, not stretched to maxDurationMs (4000)
    expect(cards[0]).toMatchObject({ component: "name-card", startMs: 1000, endMs: 4000 });
    // Nothing after it: still 3 s
    expect(cards[1]).toMatchObject({ component: "lower-third", startMs: 10000, endMs: 13000 });
  });

  it("info-card is planned like the other cards: a fixed 3 s, dur= and pad= honoured, in the img layer", () => {
    const result = planSimple({
      actions: [
        {
          verb: "info-card",
          startMs: 1000,
          icon: "📬",
          title: "Queues redeliver",
          sub: "*↻* no ack? deliver it again",
        },
        { verb: "title", startMs: 1500, text: "Next word" },
        {
          verb: "info-card",
          startMs: 10000,
          dur: 5200,
          padStart: -200,
          photo: "trip/plane.jpg",
          title: "back",
          pos: "left",
        },
      ],
    });
    const layer = result.layers.find((l) => l.name === "img+stack+info-card");
    expect(layer).toBeDefined();
    const cards = layer!.entries.filter((e) => e.component === "info-card");
    expect(cards).toHaveLength(2);
    expect(cards[0]).toMatchObject({ startMs: 1000, endMs: 4000 });
    expect(cards[0].props).toMatchObject({
      icon: "📬",
      title: "Queues redeliver",
      sub: "*↻* no ack? deliver it again",
      durationMs: 3000,
    });
    expect(cards[1]).toMatchObject({ startMs: 9800, endMs: 15000 });
    expect(cards[1].props).toMatchObject({ photo: "trip/plane.jpg", pos: "left", durationMs: 5200 });
  });

  it("an explicit dur= on a card still wins over its default", () => {
    const result = planSimple({
      actions: [{ verb: "name-card", startMs: 1000, dur: 2400, name: "Adam", title: "" }],
    });
    const card = result.layers.flatMap((l) => l.entries).find((e) => e.component === "name-card");
    expect(card).toMatchObject({ startMs: 1000, endMs: 3400 });
  });
});

describe("planComposition — overlay layers", () => {
  it("emits overlay layers from duration actions", () => {
    const result = planSimple({
      actions: [{ verb: "title", startMs: 1000, dur: 3000, text: "Greeting" }],
    });
    const titleLayer = result.layers.find((l) => l.name.includes("title"));
    expect(titleLayer).toBeDefined();
    expect(titleLayer!.entries).toHaveLength(1);
    expect((titleLayer!.entries[0] as any).component).toBe("title");
    expect((titleLayer!.entries[0] as any).props.text).toBe("Greeting");
  });

  it("skips sfx, jump, list, LIST, list-section-intro, definition, gauge in overlay layers", () => {
    const result = planSimple({
      actions: [
        { verb: "sfx", startMs: 0, src: "ding.mp3" },
        { verb: "jump", startMs: 0 },
        { verb: "list", startMs: 0, text: "Item 1" },
        { verb: "LIST", startMs: 0, title: "My List", side: "left" },
        { verb: "list-section-intro", startMs: 0, title: "Intro" },
        { verb: "definition", startMs: 0 },
        { verb: "gauge", startMs: 0 },
      ],
    });
    const overlayLayers = result.layers.filter(
      (l) =>
        ![
          "video",
          "audio",
          "captions",
          "mask",
          "list-panel",
          "list-section-intro",
          "definition-run",
          "gauge-run",
        ].includes(l.name),
    );
    expect(overlayLayers).toHaveLength(0);
  });
});

describe("planComposition — list segments", () => {
  it("groups LIST + list actions into list-panel entries", () => {
    const result = planSimple({
      actions: [
        { verb: "LIST", startMs: 1000, title: "My List", side: "right" },
        { verb: "list", startMs: 1000, text: "Item one" },
        { verb: "list", startMs: 2000, text: "Item two" },
      ],
    });
    const listLayer = result.layers.find((l) => l.name === "list-panel");
    expect(listLayer).toBeDefined();
    expect(listLayer!.entries).toHaveLength(1);
    expect((listLayer!.entries[0] as any).props.title).toBe("My List");
    expect((listLayer!.entries[0] as any).props.items).toHaveLength(2);
    expect((listLayer!.entries[0] as any).props.panelSide).toBe("right");
  });

  it("uses range anchor for panel lifetime", () => {
    const result = planSimple({
      actions: [
        { verb: "LIST", startMs: 1000, endMs: 5000, title: "Ranged", side: "left" },
        { verb: "list", startMs: 2000, text: "Item" },
      ],
    });
    const listLayer = result.layers.find((l) => l.name === "list-panel");
    expect(listLayer!.entries[0].startMs).toBe(1000);
    expect(listLayer!.entries[0].endMs).toBe(5000);
  });

  it("uses lead/trail from item timing when no range anchor", () => {
    const result = planSimple({
      actions: [
        { verb: "LIST", startMs: 1000, title: "Test", side: "left" },
        { verb: "list", startMs: 1500, text: "Item one" },
      ],
    });
    const listLayer = result.layers.find((l) => l.name === "list-panel");
    // panelStartMs = firstItem(1500) - lead(500) = 1000
    expect(listLayer!.entries[0].startMs).toBe(1000);
    // panelEndMs = lastItem(1500) + trail(2000) = 3500
    expect(listLayer!.entries[0].endMs).toBe(3500);
  });

  it("respects style and layout from LIST action", () => {
    const result = planSimple({
      actions: [
        { verb: "LIST", startMs: 1000, title: "Grid List", side: "full", style: "blur", layout: "grid" },
        { verb: "list", startMs: 1000, text: "Item" },
      ],
    });
    const listLayer = result.layers.find((l) => l.name === "list-panel");
    const props = (listLayer!.entries[0] as any).props;
    expect(props.listStyle).toBe("blur");
    expect(props.listLayout).toBe("grid");
  });
});

describe("planComposition — verb runs (definition, gauge)", () => {
  it("groups consecutive definition actions into a definition-run", () => {
    const result = planSimple({
      actions: [
        { verb: "definition", startMs: 1000, heading: "Term" },
        { verb: "definition", startMs: 1500 },
      ],
    });
    const defLayer = result.layers.find((l) => l.name === "definition-run");
    expect(defLayer).toBeDefined();
    expect(defLayer!.entries).toHaveLength(1);
    expect((defLayer!.entries[0] as any).props.heading).toBe("Term");
    expect((defLayer!.entries[0] as any).props.segments).toHaveLength(2);
  });

  it("uses range anchor endMs for definition run timing", () => {
    const result = planSimple({
      actions: [{ verb: "definition", startMs: 1000, endMs: 3500, heading: "CFR" }],
    });
    const defLayer = result.layers.find((l) => l.name === "definition-run");
    expect(defLayer!.entries[0].startMs).toBe(1000);
    expect(defLayer!.entries[0].endMs).toBe(3500);
  });

  it("falls back to default duration for definition without endMs", () => {
    const result = planSimple({
      actions: [{ verb: "definition", startMs: 1000, heading: "Test" }],
    });
    const defLayer = result.layers.find((l) => l.name === "definition-run");
    expect(defLayer!.entries[0].startMs).toBe(1000);
    expect(defLayer!.entries[0].endMs).toBe(1000 + 5000);
  });

  it("creates gauge-run from gauge actions", () => {
    const result = planSimple({
      actions: [{ verb: "gauge", startMs: 1000 }],
    });
    const gaugeLayer = result.layers.find((l) => l.name === "gauge-run");
    expect(gaugeLayer).toBeDefined();
    expect(gaugeLayer!.entries).toHaveLength(1);
  });

  it("uses range anchor for gauge run timing", () => {
    const result = planSimple({
      actions: [{ verb: "gauge", startMs: 2000, endMs: 5000 }],
    });
    const gaugeLayer = result.layers.find((l) => l.name === "gauge-run");
    expect(gaugeLayer!.entries[0].startMs).toBe(2000);
    expect(gaugeLayer!.entries[0].endMs).toBe(5000);
  });

  it("returns no verb run layers when no mode verbs present", () => {
    const result = planSimple({
      actions: [{ verb: "title", startMs: 1000, dur: 3000, text: "Greeting" }],
    });
    expect(result.layers.find((l) => l.name === "definition-run")).toBeUndefined();
    expect(result.layers.find((l) => l.name === "gauge-run")).toBeUndefined();
  });
});

describe("planComposition — sequences", () => {
  it("groups nearby sequence actions into a single entry", () => {
    const result = planSimple({
      actions: [
        { verb: "sequence", startMs: 1000, dur: 3000, text: "Step 1" },
        { verb: "sequence", startMs: 2000, dur: 3000, text: "Step 2" },
      ],
    });
    const seqLayer = result.layers.find((l) => l.name === "sequence");
    expect(seqLayer).toBeDefined();
    // Should be grouped into one entry (within 500ms proximity)
    expect(seqLayer!.entries).toHaveLength(1);
    expect((seqLayer!.entries[0] as any).props.items).toHaveLength(2);
  });
});

describe("planComposition — captions", () => {
  it("produces caption entries from tokens", () => {
    const result = planSimple({
      tokens: [makeToken("Hello", 1000, 1500), makeToken("world", 1500, 2000)],
    });
    const capLayer = result.layers.find((l) => l.name === "captions");
    expect(capLayer).toBeDefined();
    expect(capLayer!.entries).toHaveLength(1);
    expect((capLayer!.entries[0] as any).component).toBe("caption");
    expect((capLayer!.entries[0] as any).props.style).toBe("tiktok");
  });

  it("respects captions-off verb action", () => {
    const result = planSimple({
      tokens: [makeToken("Hello", 1000, 1500), makeToken("world", 1500, 2000), makeToken("Again", 5000, 5500)],
      actions: [
        { verb: "captions", startMs: 0, state: "off" },
        { verb: "captions", startMs: 3000, state: "on" },
      ],
    });
    const capLayer = result.layers.find((l) => l.name === "captions");
    expect(capLayer).toBeDefined();
    // Only "Again" at 5000ms should be captioned (after captions on at 3000)
    const pages = (capLayer!.entries[0] as any).props.pages;
    expect(pages[0].startMs).toBe(5000);
  });

  it("uses clean caption style from verb action", () => {
    const result = planSimple({
      tokens: [makeToken("Hello", 1000, 1500)],
      actions: [{ verb: "captionStyle", startMs: 0, style: "clean" }],
    });
    const capLayer = result.layers.find((l) => l.name === "captions");
    expect((capLayer!.entries[0] as any).props.style).toBe("clean");
  });

  it("omits caption layer when no tokens", () => {
    const result = planSimple({ tokens: [] });
    const capLayer = result.layers.find((l) => l.name === "captions");
    expect(capLayer).toBeUndefined();
  });
});

describe("planComposition — video state track", () => {
  it("video layer has continuous: true", () => {
    const result = planSimple();
    const videoLayer = result.layers.find((l) => l.name === "video");
    expect(videoLayer).toBeDefined();
    expect(videoLayer!.continuous).toBe(true);
  });

  it("emits video entries in full layout by default", () => {
    const result = planSimple({
      tokens: [makeToken("Hello", 0, 1000)],
    });
    const videoLayer = result.layers.find((l) => l.name === "video");
    expect(videoLayer).toBeDefined();
    const entry = videoLayer!.entries[0] as any;
    expect(entry.component).toBe("video");
    expect(entry.props.layout).toBe("full");
    expect(entry.props.src).toBe("host.mp4");
  });

  it("splits video layout for list-panel with panelSide=left", () => {
    const result = planSimple({
      durationMs: 10000,
      actions: [
        { verb: "LIST", startMs: 1000, endMs: 4000, title: "My List", side: "left" },
        { verb: "list", startMs: 1500, text: "Item 1" },
      ],
    });
    const videoLayer = result.layers.find((l) => l.name === "video");
    const entries = videoLayer!.entries as any[];
    const splitEntry = entries.find((e: any) => e.props.layout !== "full" && e.props.layout?.side === "right");
    expect(splitEntry).toBeDefined();
    expect(splitEntry.props.layout.widthFrac).toBe(0.5); // compact panel → 0.5 (full → 0.4)
  });

  it("video plays continuously during full-screen overlays", () => {
    const result = planSimple({
      durationMs: 5000,
      tokens: [makeToken("Hello", 0, 5000)],
      actions: [{ verb: "title-card", startMs: 1000, dur: 3000, text: "Intro" }],
    });
    const videoLayer = result.layers.find((l) => l.name === "video");
    // Video should be continuous — single entry covering full duration
    const entries = videoLayer!.entries as any[];
    expect(entries).toHaveLength(1);
    expect(entries[0].startMs).toBe(0);
    expect(entries[0].endMs).toBe(5000);
    expect(entries[0].props.layout).toBe("full");
  });

  it("splits video for gauge-run", () => {
    const result = planSimple({
      durationMs: 10000,
      actions: [{ verb: "gauge", startMs: 1000, endMs: 4000 }],
    });
    const videoLayer = result.layers.find((l) => l.name === "video");
    const entries = videoLayer!.entries as any[];
    const splitEntry = entries.find((e: any) => e.props.layout !== "full" && e.props.layout?.side === "right");
    expect(splitEntry).toBeDefined();
    expect(splitEntry.props.layout.widthFrac).toBe(0.42);
  });
});

describe("planComposition — zoom", () => {
  it("stamps zoom props on video entries from zoom track", () => {
    const result = planSimple({
      durationMs: 5000,
      actions: [{ verb: "camera", startMs: 0, preset: "slowZoom" }],
    });
    const videoLayer = result.layers.find((l) => l.name === "video");
    const entry = videoLayer!.entries[0] as any;
    expect(entry.props.zoomSegments).toBeDefined();
    expect(entry.props.zoomSegments.length).toBeGreaterThan(0);
    expect(entry.props.zoomSegments[0].type).toBe("breathe");
  });

  it("a static camera gets a still (zero-amount) breathe segment", () => {
    const result = planSimple({
      durationMs: 5000,
      actions: [{ verb: "camera", startMs: 0, preset: "static" }],
    });
    const videoLayer = result.layers.find((l) => l.name === "video");
    const entry = videoLayer!.entries[0] as any;
    expect(entry.props.zoomSegments).toEqual([expect.objectContaining({ type: "breathe", amount: 0 })]);
  });
});

describe("planZoomTrack — breathing extents from verb actions", () => {
  it("single slowZoom action → one breathe segment", () => {
    const actions = [makeAction("camera", 0, { preset: "slowZoom" })];
    const idx = buildDirectiveIndex(actions, 5000);
    const track = planZoomTrack(actions, 5000, idx.windows);
    expect(track).toHaveLength(1);
    expect(track[0].type).toBe("breathe");
    expect(track[0].startMs).toBe(0);
    expect(track[0].endMs).toBe(5000);
    const seg = track[0] as BreatheSegment;
    expect(seg.amount).toBe(CAMERA.breathAmount);
    expect(seg.initialPhase).toBe(0);
  });

  it("slowZoom → static → slowZoom → breathe, still, breathe", () => {
    const actions = [
      makeAction("camera", 0, { preset: "slowZoom" }),
      makeAction("camera", 3000, { preset: "static" }),
      makeAction("camera", 6000, { preset: "slowZoom" }),
    ];
    const idx = buildDirectiveIndex(actions, 9000);
    const track = planZoomTrack(actions, 9000, idx.windows);
    expect(track).toHaveLength(3);
    expect(track[0]).toMatchObject({ type: "breathe", startMs: 0, endMs: 3000, amount: CAMERA.breathAmount });
    expect(track[1]).toMatchObject({ type: "breathe", startMs: 3000, endMs: 6000, amount: 0 });
    expect(track[2]).toMatchObject({ type: "breathe", startMs: 6000, endMs: 9000, amount: CAMERA.breathAmount });
  });

  // Every window gets an extent (zoom.ts), so jump punch-ins land under `camera static` too
  it("no slowZoom actions → one still segment", () => {
    const actions = [makeAction("camera", 0, { preset: "static" })];
    const idx = buildDirectiveIndex(actions, 5000);
    const track = planZoomTrack(actions, 5000, idx.windows);
    expect(track).toEqual([expect.objectContaining({ type: "breathe", startMs: 0, endMs: 5000, amount: 0 })]);
  });

  it("a jump under a static camera still punches in", () => {
    const actions = [makeAction("camera", 0, { preset: "static" })];
    const idx = buildDirectiveIndex(actions, 10000);
    const track = planZoomTrack(
      [...actions, { verb: "jump", startMs: 4000, endMs: 4500, amount: 0.2 } as any],
      10000,
      idx.windows,
    );
    expect(track.map((s) => s.type)).toEqual(["breathe", "jump", "breathe"]);
    expect(track[1]).toMatchObject({ startMs: 4000, endMs: 4500, amount: 0.2 });
  });

  it("breathe=off → one push across the window, exact amount, rising to the end", () => {
    const actions = [
      makeAction("camera", 0, { preset: "slowZoom", amount: 0.15, breathe: false }),
      makeAction("camera", 19360, { preset: "static" }),
    ];
    const idx = buildDirectiveIndex(actions, 33500);
    const track = planZoomTrack(actions, 33500, idx.windows);
    expect(track[0]).toMatchObject({
      type: "breathe",
      startMs: 0,
      endMs: 19360,
      amount: 0.15,
      push: { startMs: 0, endMs: 19360 },
    });
    expect(scaleAt(0, track)).toBeCloseTo(1);
    const samples = [2000, 6000, 10000, 15000, 19000].map((t) => scaleAt(t, track));
    for (let i = 1; i < samples.length; i++) expect(samples[i]).toBeGreaterThan(samples[i - 1]);
    expect(scaleAt(19359, track)).toBeCloseTo(1.15, 3);
    expect(scaleAt(19400, track)).toBe(1); // the static window after it: the pop
  });

  it("breathe=off keeps its place in the push across a jump", () => {
    const actions = [makeAction("camera", 0, { preset: "slowZoom", amount: 0.2, breathe: false })];
    const idx = buildDirectiveIndex(actions, 10000);
    const track = planZoomTrack(
      [...actions, { verb: "jump", startMs: 4000, endMs: 4500, amount: 0.2 } as any],
      10000,
      idx.windows,
    );
    expect(track.map((s) => s.type)).toEqual(["breathe", "jump", "breathe"]);
    expect((track[2] as BreatheSegment).push).toEqual({ startMs: 0, endMs: 10000 });
    expect(scaleAt(5000, track)).toBeGreaterThan(scaleAt(3900, track));
  });

  it("period= fixes the breathing cycle and skips the adaptive amount", () => {
    const actions = [makeAction("camera", 0, { preset: "slowZoom", amount: 0.12, period: 40 })];
    const idx = buildDirectiveIndex(actions, 60000);
    const track = planZoomTrack(actions, 60000, idx.windows);
    expect(track[0]).toMatchObject({ periodMs: 40000, amount: 0.12 });
  });

  it("respects custom amount from action", () => {
    const actions = [makeAction("camera", 0, { preset: "slowZoom", amount: 0.15 })];
    const idx = buildDirectiveIndex(actions, 5000);
    const track = planZoomTrack(actions, 5000, idx.windows);
    expect((track[0] as BreatheSegment).amount).toBe(0.15);
  });
});

describe("planZoomTrack — jump splitting", () => {
  function jumpAction(startMs: number, endMs: number, amount = 0.2): any {
    return { verb: "jump", startMs, endMs, amount };
  }

  it("no jumps → single breathe segment", () => {
    const actions = [makeAction("camera", 0, { preset: "slowZoom" })];
    const idx = buildDirectiveIndex(actions, 10000);
    const track = planZoomTrack(actions, 10000, idx.windows);
    expect(track).toHaveLength(1);
    expect(track[0].type).toBe("breathe");
  });

  it("jump in middle → breathe + jump + breathe", () => {
    const cameraActions = [makeAction("camera", 0, { preset: "slowZoom" })];
    const idx = buildDirectiveIndex(cameraActions, 10000);
    const track = planZoomTrack([...cameraActions, jumpAction(4000, 4500)], 10000, idx.windows);
    expect(track).toHaveLength(3);
    expect(track[0]).toMatchObject({ type: "breathe", startMs: 0, endMs: 4000 });
    expect(track[1]).toMatchObject({ type: "jump", startMs: 4000, endMs: 4500, amount: 0.2 });
    expect(track[2]).toMatchObject({ type: "breathe", startMs: 4500 + CAMERA.jumpCooldownMs, endMs: 10000 });
  });

  it("two jumps → five segments", () => {
    const cameraActions = [makeAction("camera", 0, { preset: "slowZoom" })];
    const idx = buildDirectiveIndex(cameraActions, 20000);
    const track = planZoomTrack(
      [...cameraActions, jumpAction(5000, 5500), jumpAction(12000, 12300)],
      20000,
      idx.windows,
    );
    expect(track).toHaveLength(5);
    expect(track[0]).toMatchObject({ type: "breathe", startMs: 0, endMs: 5000 });
    expect(track[1]).toMatchObject({ type: "jump", startMs: 5000, endMs: 5500 });
    expect(track[2]).toMatchObject({ type: "breathe", startMs: 5500 + CAMERA.jumpCooldownMs, endMs: 12000 });
    expect(track[3]).toMatchObject({ type: "jump", startMs: 12000, endMs: 12300 });
    expect(track[4]).toMatchObject({ type: "breathe", startMs: 12300 + CAMERA.jumpCooldownMs, endMs: 20000 });
  });

  it("phase resets to 0 after a jump", () => {
    const cameraActions = [makeAction("camera", 0, { preset: "slowZoom" })];
    const idx = buildDirectiveIndex(cameraActions, 20000);
    const track = planZoomTrack([...cameraActions, jumpAction(6000, 6500)], 20000, idx.windows);
    const breatheSegs = track.filter((s) => s.type === "breathe");
    expect(breatheSegs).toHaveLength(2);
    expect(breatheSegs[0].initialPhase).toBe(0);
    expect(breatheSegs[1].initialPhase).toBe(0);
  });

  it("phase carries across static gap", () => {
    const actions = [
      makeAction("camera", 0, { preset: "slowZoom" }),
      makeAction("camera", 5000, { preset: "static" }),
      makeAction("camera", 8000, { preset: "slowZoom" }),
    ];
    const idx = buildDirectiveIndex(actions, 15000);
    const track = planZoomTrack(actions, 15000, idx.windows);
    expect(track).toHaveLength(3);
    const [first, still, second] = track as BreatheSegment[];
    expect(first.initialPhase).toBe(0);
    expect(still.amount).toBe(0);
    expect(second.initialPhase).toBeGreaterThan(0);
  });

  it("scaleAt starts at 1.0 after jump cooldown", () => {
    const cameraActions = [makeAction("camera", 0, { preset: "slowZoom" })];
    const idx = buildDirectiveIndex(cameraActions, 20000);
    const track = planZoomTrack([...cameraActions, jumpAction(6000, 6500)], 20000, idx.windows);
    const breatheSegs = track.filter((s) => s.type === "breathe");
    const secondBreath = breatheSegs[1];
    expect(secondBreath.initialPhase).toBe(0);
    expect(scaleAt(secondBreath.startMs, track)).toBe(1);
  });
});

describe("planComposition — jump-hold", () => {
  it("produces JumpSegment with holdEndMs and extended decay", () => {
    const result = planSimple({
      durationMs: 20000,
      actions: [
        { verb: "camera", startMs: 0, preset: "slowZoom" },
        { verb: "jump-hold", startMs: 1000, dur: 2000, amount: 0.25 },
      ],
    });
    const videoLayer = result.layers.find((l) => l.name === "video");
    const entry = videoLayer!.entries[0] as any;
    const jumpSegs = (entry.props.zoomSegments ?? []).filter((s: any) => s.type === "jump") as JumpSegment[];
    expect(jumpSegs).toHaveLength(1);
    expect(jumpSegs[0].holdEndMs).toBeDefined();
    expect(jumpSegs[0].startMs).toBe(1000);
    expect(jumpSegs[0].holdEndMs).toBe(3000);
    expect(jumpSegs[0].endMs).toBe(3000 + CAMERA.jumpHoldDecayMs);
    expect(jumpSegs[0].amount).toBe(0.25);
  });

  it("scaleAt returns flat scale during hold, decaying after", () => {
    const track = [{ type: "jump" as const, startMs: 1000, endMs: 6500, amount: 0.25, holdEndMs: 2500 }];
    expect(scaleAt(1000, track)).toBe(1.25);
    expect(scaleAt(2000, track)).toBe(1.25);
    expect(scaleAt(2500, track)).toBe(1.25);
    expect(scaleAt(4500, track)).toBeCloseTo(1.125, 5);
    expect(scaleAt(6499, track)).toBeCloseTo(1.0, 2);
    expect(scaleAt(7000, track)).toBe(1);
  });
});

describe("planComposition — theme", () => {
  it("resolves default theme when no verb action", () => {
    const result = planSimple();
    expect(result.theme).toBeDefined();
    expect(result.theme.font).toBe("Montserrat");
    expect(result.theme.fg).toBe("#ffffff");
    expect(result.theme.bg).toBe("#3D2B5F");
  });

  it("resolves named theme from verb action", () => {
    const result = planSimple({
      actions: [{ verb: "theme", startMs: 0, name: "tiktok" }],
    });
    expect(result.theme.accent).toBe("#39E508");
  });

  it("multiple theme actions — latest by startMs wins", () => {
    const result = planSimple({
      durationMs: 10000,
      actions: [
        { verb: "theme", startMs: 0, name: "cfr" },
        { verb: "theme", startMs: 5000, name: "tiktok" },
      ],
    });
    // lookupDirective at durationMs should return the theme at 5000 (tiktok)
    expect(result.theme.accent).toBe("#39E508");
  });
});

describe("planComposition — audio layer", () => {
  it("emits main audio track", () => {
    const result = planSimple();
    const audioLayer = result.layers.find((l) => l.name === "audio");
    expect(audioLayer).toBeDefined();
    expect(audioLayer!.entries).toHaveLength(1);
    const entry = audioLayer!.entries[0] as any;
    expect(entry.component).toBe("audio");
    expect(entry.props.src).toBe("host.mp4");
    expect(entry.startMs).toBe(0);
    expect(entry.endMs).toBe(60000);
  });

  it("includes sfx in audio layer", () => {
    const result = planSimple({
      actions: [{ verb: "sfx", startMs: 500, src: "ding.mp3", vol: 0.5 }],
    });
    const audioLayer = result.layers.find((l) => l.name === "audio");
    expect(audioLayer!.entries.length).toBeGreaterThanOrEqual(2);
    const sfxEntry = audioLayer!.entries.find((e: any) => e.props.src === "ding.mp3") as any;
    expect(sfxEntry).toBeDefined();
    expect(sfxEntry.props.volume).toBe(0.5);
  });
});

describe("planComposition — mask layer", () => {
  it("emits mask layer when bg=blur overlay is present", () => {
    const result = planSimple({
      mask: "mask.webm",
      actions: [{ verb: "stack", startMs: 1000, dur: 3000, bg: "blur" }],
    });
    const maskLayer = result.layers.find((l) => l.name === "mask");
    expect(maskLayer).toBeDefined();
    expect(maskLayer!.entries.length).toBeGreaterThanOrEqual(1);
    const entry = maskLayer!.entries[0] as any;
    expect(entry.component).toBe("mask");
    expect(entry.props.src).toBe("mask.webm");
  });

  it("includes logo from verb action on mask", () => {
    const result = planSimple({
      mask: "mask.webm",
      actions: [
        { verb: "logo", startMs: 0, src: "logo.png" },
        { verb: "stack", startMs: 1000, dur: 3000, bg: "blur" },
      ],
    });
    const maskLayer = result.layers.find((l) => l.name === "mask");
    const entry = maskLayer!.entries[0] as any;
    expect(entry.props.logo).toBe("logo.png");
  });

  it("omits mask layer when no mask", () => {
    const result = planSimple();
    const maskLayer = result.layers.find((l) => l.name === "mask");
    expect(maskLayer).toBeUndefined();
  });

  it("omits mask layer when mask present but no bg=blur overlays", () => {
    const result = planSimple({ mask: "mask.webm" });
    const maskLayer = result.layers.find((l) => l.name === "mask");
    expect(maskLayer).toBeUndefined();
  });
});

describe("planComposition — list-section-intro", () => {
  it("groups list-section-intro + list items into overlay entry with correct props", () => {
    const result = planSimple({
      actions: [
        { verb: "list-section-intro", startMs: 1000, title: "Low Change Failure Rate" },
        { verb: "list", startMs: 1000, text: "Static Analysis & Type Safety", reveal: true },
        { verb: "list", startMs: 1000, text: "Automated Quality Gates" },
        { verb: "list", startMs: 1000, text: "Progressive Delivery" },
      ],
    });
    const layer = result.layers.find((l) => l.name === "list-section-intro");
    expect(layer).toBeDefined();
    expect(layer!.zIndex).toBe(8);
    expect(layer!.entries).toHaveLength(1);
    const entry = layer!.entries[0] as any;
    expect(entry.component).toBe("list-section-intro");
    expect(entry.props.title).toBe("Low Change Failure Rate");
    expect(entry.props.items).toHaveLength(3);
    expect(entry.props.items[0].reveal).toBe(true);
    expect(entry.props.items[1].reveal).toBe(false);
    expect(entry.props.variant).toBe(0);
  });

  it("alternates variant across multiple section intros", () => {
    const result = planSimple({
      actions: [
        { verb: "list-section-intro", startMs: 1000, title: "Section A" },
        { verb: "list", startMs: 1000, text: "Item A", reveal: true },
        { verb: "list-section-intro", startMs: 5000, title: "Section B" },
        { verb: "list", startMs: 5000, text: "Item B", reveal: true },
        { verb: "list-section-intro", startMs: 10000, title: "Section C" },
        { verb: "list", startMs: 10000, text: "Item C", reveal: true },
      ],
    });
    const layer = result.layers.find((l) => l.name === "list-section-intro");
    expect(layer!.entries).toHaveLength(3);
    expect((layer!.entries[0] as any).props.variant).toBe(0);
    expect((layer!.entries[1] as any).props.variant).toBe(1);
    expect((layer!.entries[2] as any).props.variant).toBe(0);
  });

  it("uses default 5s duration when no range anchor", () => {
    const result = planSimple({
      actions: [
        { verb: "list-section-intro", startMs: 2000, title: "Test" },
        { verb: "list", startMs: 2000, text: "Item", reveal: true },
      ],
    });
    const layer = result.layers.find((l) => l.name === "list-section-intro");
    const entry = layer!.entries[0] as any;
    expect(entry.startMs).toBe(2000);
    expect(entry.endMs).toBe(7000);
    expect(entry.props.durationMs).toBe(5000);
  });

  it("does not affect video layout (no split)", () => {
    const result = planSimple({
      durationMs: 10000,
      actions: [
        { verb: "list-section-intro", startMs: 1000, title: "Test" },
        { verb: "list", startMs: 1000, text: "Item", reveal: true },
      ],
    });
    const videoLayer = result.layers.find((l) => l.name === "video");
    for (const entry of videoLayer!.entries) {
      expect((entry as any).props.layout).toBe("full");
    }
  });
});

describe("planComposition — structure", () => {
  it("returns basic composition structure", () => {
    const result = planSimple();
    expect(result.durationMs).toBe(60000);
    expect(result.width).toBe(1920);
    expect(result.height).toBe(1080);
    expect(result.theme).toBeDefined();
    expect(Array.isArray(result.layers)).toBe(true);
  });

  it("sorts layers by zIndex", () => {
    const result = planSimple({
      tokens: [makeToken("Hello", 0, 1000)],
      actions: [{ verb: "title", startMs: 0, dur: 1000, text: "Hi" }],
    });
    const zIndices = result.layers.map((l) => l.zIndex);
    for (let i = 1; i < zIndices.length; i++) {
      expect(zIndices[i]).toBeGreaterThanOrEqual(zIndices[i - 1]);
    }
  });
});

describe("planComposition — definition-run does NOT split video", () => {
  it("video stays full layout when definition-run is active", () => {
    const result = planSimple({
      durationMs: 10000,
      actions: [{ verb: "definition", startMs: 2000, endMs: 6000, heading: "CFR" }],
    });
    const defLayer = result.layers.find((l) => l.name === "definition-run");
    expect(defLayer).toBeDefined();
    const videoLayer = result.layers.find((l) => l.name === "video");
    expect(videoLayer).toBeDefined();
    // All video entries should have full layout — definition-run uses z-order, not split
    for (const entry of videoLayer!.entries) {
      expect((entry as any).props.layout).toBe("full");
    }
  });
});

describe("planComposition — caption style changes mid-video", () => {
  it("produces separate caption entries when captionStyle changes", () => {
    const result = planSimple({
      tokens: [
        makeToken("Hello", 1000, 1500),
        makeToken("world", 1500, 2000),
        makeToken("gap", 3500, 3800),
        makeToken("New", 5000, 5500),
        makeToken("style", 5500, 6000),
      ],
      actions: [
        { verb: "captionStyle", startMs: 0, style: "tiktok" },
        { verb: "captions", startMs: 3000, state: "off" },
        { verb: "captions", startMs: 4000, state: "on" },
        { verb: "captionStyle", startMs: 4000, style: "clean" },
      ],
    });
    const capLayer = result.layers.find((l) => l.name === "captions");
    expect(capLayer).toBeDefined();
    // Two segments: tokens before off (tiktok style) and tokens after on (clean style)
    // The "gap" token at 3500ms falls in the off interval [3000,4000), splitting the segments
    expect(capLayer!.entries.length).toBe(2);
    expect((capLayer!.entries[0] as any).props.style).toBe("tiktok");
    expect((capLayer!.entries[1] as any).props.style).toBe("clean");
  });
});

describe("planComposition — captions placed by the script", () => {
  const tokens = [
    makeToken("One", 1000, 1300),
    makeToken("two", 1300, 1600),
    makeToken("Three", 5000, 5300),
    makeToken("four", 5300, 5600),
  ];
  it("carries y, font and width onto the caption entry", () => {
    const result = planSimple({
      tokens,
      actions: [{ verb: "captionStyle", startMs: 0, style: "clean", y: 72, font: 64, width: 70 }],
    });
    const cap = result.layers.find((l) => l.name === "captions")!;
    expect(cap.entries.length).toBe(1);
    expect((cap.entries[0] as any).props).toMatchObject({ style: "clean", y: 72, size: 64, width: 70 });
  });
  it("carries plate= onto the caption entry", () => {
    const result = planSimple({
      tokens,
      actions: [{ verb: "captionStyle", startMs: 0, style: "tiktok", plate: "light" }],
    });
    const cap = result.layers.find((l) => l.name === "captions")!;
    expect((cap.entries[0] as any).props).toMatchObject({ style: "tiktok", plate: "light" });
  });
  it("carries pos=region:<id> onto the caption entry", () => {
    const result = planSimple({
      tokens,
      actions: [{ verb: "captionStyle", startMs: 0, style: "clean", y: 80, pos: "region:captions" }],
    });
    const cap = result.layers.find((l) => l.name === "captions")!;
    expect((cap.entries[0] as any).props).toMatchObject({ y: 80, pos: "region:captions" });
  });
  it("starts a new caption entry where a caption-style moves the captions, with no captions-off gap", () => {
    const result = planSimple({
      tokens,
      phraseBreakMs: [1600],
      actions: [
        { verb: "captionStyle", startMs: 0, style: "clean", y: 72 },
        { verb: "captionStyle", startMs: 4000, style: "clean", y: 20 },
      ],
    });
    const cap = result.layers.find((l) => l.name === "captions")!;
    expect(cap.entries.map((e) => (e as any).props.y)).toEqual([72, 20]);
    expect(cap.entries[1].startMs).toBeGreaterThanOrEqual(4000);
    expect(cap.entries[0].endMs).toBeLessThanOrEqual(cap.entries[1].startMs);
  });
  it("puts fewer words on a page with a smaller combine", () => {
    const close = [
      makeToken("a", 0, 200),
      makeToken("b", 200, 400),
      makeToken("c", 400, 600),
      makeToken("d", 600, 800),
    ];
    const pagesFor = (combine?: number) => {
      const result = planSimple({
        tokens: close,
        actions: [{ verb: "captionStyle", startMs: 0, style: "clean", ...(combine ? { combine } : {}) }],
      });
      return result.layers.find((l) => l.name === "captions")!.entries.flatMap((e) => (e as any).props.pages).length;
    };
    expect(pagesFor(300)).toBeGreaterThan(pagesFor());
  });
});

describe("planComposition — sequence grouping boundary", () => {
  it("separates sequence actions >2s apart into different runs", () => {
    const result = planSimple({
      actions: [
        { verb: "sequence", startMs: 1000, dur: 2000, text: "Step 1" },
        { verb: "sequence", startMs: 6000, dur: 2000, text: "Step 2" },
      ],
    });
    const seqLayer = result.layers.find((l) => l.name === "sequence");
    expect(seqLayer).toBeDefined();
    // 6000 > 3000 + 2000, so they should be in separate runs
    expect(seqLayer!.entries).toHaveLength(2);
    expect((seqLayer!.entries[0] as any).props.items).toHaveLength(1);
    expect((seqLayer!.entries[0] as any).props.items[0].text).toBe("Step 1");
    expect((seqLayer!.entries[1] as any).props.items).toHaveLength(1);
    expect((seqLayer!.entries[1] as any).props.items[0].text).toBe("Step 2");
  });

  it("merges sequence actions within 2s into one run", () => {
    const result = planSimple({
      actions: [
        { verb: "sequence", startMs: 1000, dur: 2000, text: "Step 1" },
        { verb: "sequence", startMs: 4000, dur: 2000, text: "Step 2" },
      ],
    });
    const seqLayer = result.layers.find((l) => l.name === "sequence");
    expect(seqLayer).toBeDefined();
    // 4000 is within 3000 + 2000, so they merge
    expect(seqLayer!.entries).toHaveLength(1);
    expect((seqLayer!.entries[0] as any).props.items).toHaveLength(2);
  });
});

describe("planComposition — logo through pipeline", () => {
  it("mask entry includes logo from verb action", () => {
    const result = planSimple({
      mask: "mask.webm",
      actions: [
        { verb: "logo", startMs: 0, src: "brand-logo.png" },
        { verb: "stack", startMs: 1000, dur: 3000, bg: "blur" },
      ],
    });
    const maskLayer = result.layers.find((l) => l.name === "mask");
    expect(maskLayer).toBeDefined();
    const entry = maskLayer!.entries[0] as any;
    expect(entry.props.logo).toBe("brand-logo.png");
  });
});

describe("planComposition — layout snap", () => {
  it("a camera change does not end an overlay", () => {
    // Title at 1000ms with 3000ms duration; a camera change (a push-in, a breathe) at 3000ms moves
    // the host, not the layout, so the title runs its full length
    const result = planSimple({
      actions: [
        { verb: "title", startMs: 1000, dur: 3000, text: "Hello" },
        { verb: "camera", startMs: 3000, preset: "static" },
      ],
    });
    const titleLayer = result.layers.find((l) => l.name.includes("title"));
    expect(titleLayer).toBeDefined();
    expect(titleLayer!.entries[0].startMs).toBe(1000);
    expect(titleLayer!.entries[0].endMs).toBe(4000);
  });

  it("clamps overlay endMs to active directive boundary", () => {
    const result = planSimple({
      actions: [
        { verb: "img", startMs: 500, dur: 2000, src: "slide.png" },
        { verb: "active", startMs: 2000, name: "screen" },
      ],
    });
    const imgLayer = result.layers.find((l) => l.name.includes("img"));
    expect(imgLayer).toBeDefined();
    expect(imgLayer!.entries[0].endMs).toBe(2000); // clamped from 2500
  });

  it("does not clamp when directive is outside overlay span", () => {
    // Title at 1000-4000, camera action at 5000 — no clamping
    const result = planSimple({
      actions: [
        { verb: "title", startMs: 1000, dur: 3000, text: "Hello" },
        { verb: "camera", startMs: 5000, preset: "static" },
      ],
    });
    const titleLayer = result.layers.find((l) => l.name.includes("title"));
    expect(titleLayer!.entries[0].endMs).toBe(4000); // unchanged
  });

  it("does not clamp when directive is at overlay startMs", () => {
    // Camera action at exactly startMs is not strictly inside (startMs, endMs)
    const result = planSimple({
      actions: [
        { verb: "title", startMs: 1000, dur: 3000, text: "Hello" },
        { verb: "camera", startMs: 1000, preset: "static" },
      ],
    });
    const titleLayer = result.layers.find((l) => l.name.includes("title"));
    expect(titleLayer!.entries[0].endMs).toBe(4000); // unchanged
  });

  it("clamps list panel endMs to directive boundary", () => {
    const result = planSimple({
      tokens: [makeToken("first", 1000, 1200), makeToken("item", 1300, 1500), makeToken("yeah", 5000, 5200)],
      actions: [
        { verb: "LIST", startMs: 800, title: "Features", side: "right" },
        { verb: "list", startMs: 1000, text: "First item" },
        { verb: "active", startMs: 3000, name: "screen" },
      ],
    });
    const listLayer = result.layers.find((l) => l.name === "list-panel");
    expect(listLayer).toBeDefined();
    // List would normally trail past 3000ms, but gets clamped
    expect(listLayer!.entries[0].endMs).toBeLessThanOrEqual(3000);
  });

  it("updates durationMs prop when clamping", () => {
    const result = planSimple({
      actions: [
        { verb: "LIST", startMs: 800, title: "Features", side: "right" },
        { verb: "list", startMs: 1000, text: "First item" },
        { verb: "active", startMs: 2000, name: "screen" },
      ],
    });
    const listLayer = result.layers.find((l) => l.name === "list-panel");
    if (listLayer) {
      const entry = listLayer.entries[0] as any;
      expect(entry.props.durationMs).toBe(entry.endMs - entry.startMs);
    }
  });
});

describe("planComposition — face bounds on video entries", () => {
  it("stamps faceBounds from faceSamplesMap onto video entries", () => {
    const result = planComposition({
      timeline: makeTimeline({ durationMs: 5000 }),
      faceSamplesMap: {
        default: [
          { timeMs: 0, faces: [{ x: 0.3, y: 0.2, width: 0.4, height: 0.5 }] },
          { timeMs: 2500, faces: [{ x: 0.35, y: 0.25, width: 0.38, height: 0.48 }] },
        ],
      },
      width: 1920,
      height: 1080,
    });
    const videoLayer = result.layers.find((l) => l.name === "video");
    expect(videoLayer).toBeDefined();
    const entry = videoLayer!.entries[0] as any;
    expect(entry.props.faceBounds).toBeDefined();
    expect(entry.props.faceBounds.x).toBeCloseTo(0.3, 1);
    expect(entry.props.faceBounds.width).toBeGreaterThan(0);
  });
});

// Helper: make a minimal ResolvedAction
function makeAction(verb: string, startMs: number, extra: Record<string, unknown> = {}): any {
  return { verb, startMs, endMs: startMs, ...extra };
}

describe("buildDirectiveIndex — layout windows", () => {
  it("single camera action at 0 → one window spanning full duration", () => {
    const actions = [makeAction("camera", 0, { preset: "static" })];
    const idx = buildDirectiveIndex(actions, 10000);
    expect(idx.windows).toHaveLength(1);
    expect(idx.windows[0]).toMatchObject({ startMs: 0, endMs: 10000 });
  });

  it("camera changes create multiple windows", () => {
    const actions = [
      makeAction("camera", 0, { preset: "slowZoom" }),
      makeAction("camera", 3000, { preset: "static" }),
      makeAction("camera", 7000, { preset: "slowZoom" }),
    ];
    const idx = buildDirectiveIndex(actions, 10000);
    expect(idx.windows).toHaveLength(3);
    expect(idx.windows[0]).toMatchObject({ startMs: 0, endMs: 3000 });
    expect(idx.windows[1]).toMatchObject({ startMs: 3000, endMs: 7000 });
    expect(idx.windows[2]).toMatchObject({ startMs: 7000, endMs: 10000 });
  });

  it("simultaneous camera + active at same timestamp → one boundary, no zero-length window", () => {
    const actions = [
      makeAction("camera", 0, { preset: "static" }),
      makeAction("camera", 5000, { preset: "slowZoom" }),
      makeAction("active", 5000, { name: "screen" }),
    ];
    const idx = buildDirectiveIndex(actions, 10000);
    expect(idx.windows).toHaveLength(2);
    expect(idx.windows[0]).toMatchObject({ startMs: 0, endMs: 5000 });
    expect(idx.windows[1]).toMatchObject({ startMs: 5000, endMs: 10000 });
    expect(idx.windows[1].activeSource).toBe("screen");
    // No zero-length windows
    for (const w of idx.windows) {
      expect(w.endMs).toBeGreaterThan(w.startMs);
    }
  });

  it("no camera/active actions → one window [0, durationMs]", () => {
    const idx = buildDirectiveIndex([], 5000);
    expect(idx.windows).toHaveLength(1);
    expect(idx.windows[0]).toMatchObject({ startMs: 0, endMs: 5000 });
  });

  it("camera state carries forward into subsequent windows", () => {
    const actions = [
      makeAction("camera", 0, { preset: "slowZoom", zoom: 1.2 }),
      makeAction("active", 3000, { name: "screen" }),
    ];
    const idx = buildDirectiveIndex(actions, 6000);
    expect(idx.windows).toHaveLength(2);
    // Second window should still have the camera from t=0
    expect(idx.windows[1].camera).toBeDefined();
    expect(idx.windows[1].camera!.preset).toBe("slowZoom");
    expect(idx.windows[1].activeSource).toBe("screen");
  });
});

describe("buildDirectiveIndex — byVerb", () => {
  it("indexes directive verbs as sorted arrays", () => {
    const actions = [
      makeAction("camera", 0, { preset: "static" }),
      makeAction("theme", 0, { name: "dark" }),
      makeAction("camera", 5000, { preset: "slowZoom" }),
      makeAction("captions", 3000, { state: "off" }),
    ];
    const idx = buildDirectiveIndex(actions, 10000);
    expect(idx.byVerb.get("camera")).toHaveLength(2);
    expect(idx.byVerb.get("theme")).toHaveLength(1);
    expect(idx.byVerb.get("captions")).toHaveLength(1);
    expect(idx.byVerb.has("logo")).toBe(false);
  });
});

describe("lookupDirective", () => {
  it("returns latest action at or before timeMs", () => {
    const actions = [
      makeAction("camera", 0, { preset: "static" }),
      makeAction("camera", 3000, { preset: "slowZoom" }),
      makeAction("camera", 7000, { preset: "static" }),
    ];
    const idx = buildDirectiveIndex(actions, 10000);
    expect(lookupDirective(idx, "camera", 0)?.preset).toBe("static");
    expect(lookupDirective(idx, "camera", 2999)?.preset).toBe("static");
    expect(lookupDirective(idx, "camera", 3000)?.preset).toBe("slowZoom");
    expect(lookupDirective(idx, "camera", 5000)?.preset).toBe("slowZoom");
    expect(lookupDirective(idx, "camera", 7000)?.preset).toBe("static");
    expect(lookupDirective(idx, "camera", 9999)?.preset).toBe("static");
  });

  it("returns undefined for missing verb", () => {
    const idx = buildDirectiveIndex([], 10000);
    expect(lookupDirective(idx, "camera", 5000)).toBeUndefined();
  });

  it("returns undefined when timeMs is before first entry", () => {
    const actions = [makeAction("camera", 5000, { preset: "static" })];
    const idx = buildDirectiveIndex(actions, 10000);
    expect(lookupDirective(idx, "camera", 4999)).toBeUndefined();
  });
});

describe("windowEndAt", () => {
  it("returns endMs of window containing startMs", () => {
    const actions = [
      makeAction("camera", 0, { preset: "static" }),
      makeAction("camera", 3000, { preset: "slowZoom" }),
      makeAction("camera", 7000, { preset: "static" }),
    ];
    const idx = buildDirectiveIndex(actions, 10000);
    expect(windowEndAt(idx.windows, 0)).toBe(3000);
    expect(windowEndAt(idx.windows, 1500)).toBe(3000);
    expect(windowEndAt(idx.windows, 3000)).toBe(7000);
    expect(windowEndAt(idx.windows, 7000)).toBe(10000);
    expect(windowEndAt(idx.windows, 9000)).toBe(10000);
  });

  it("returns last window endMs for startMs at or past last window", () => {
    const actions = [makeAction("camera", 0, { preset: "static" })];
    const idx = buildDirectiveIndex(actions, 5000);
    expect(windowEndAt(idx.windows, 5000)).toBe(5000);
  });

  it("returns Infinity for empty windows", () => {
    expect(windowEndAt([], 1000)).toBe(Infinity);
  });
});

describe("layout handoff", () => {
  it("closes gap between two list panels within margin", () => {
    // Two LIST panels with a gap smaller than marginMs
    const result = planSimple({
      durationMs: 30000,
      actions: [
        { verb: "LIST", startMs: 2000, endMs: 6000, title: "First", side: "left" },
        { verb: "list", startMs: 2500, text: "Item A" },
        { verb: "LIST", startMs: 8000, endMs: 12000, title: "Second", side: "left" },
        { verb: "list", startMs: 8500, text: "Item B" },
      ],
    });
    const listLayer = result.layers.find((l) => l.name === "list-panel");
    expect(listLayer).toBeDefined();
    expect(listLayer!.entries).toHaveLength(2);
    // Gap was 8000 - 6000 = 2000ms, within margin → first panel extended
    expect(listLayer!.entries[0].endMs).toBe(listLayer!.entries[1].startMs);
  });

  it("closes gap between list panel and gauge within margin", () => {
    const result = planSimple({
      durationMs: 30000,
      actions: [
        { verb: "LIST", startMs: 1000, endMs: 5000, title: "List", side: "left" },
        { verb: "list", startMs: 1500, text: "Item" },
        { verb: "gauge", startMs: 7000, endMs: 11000 },
      ],
    });
    const listLayer = result.layers.find((l) => l.name === "list-panel");
    const gaugeLayer = result.layers.find((l) => l.name === "gauge-run");
    expect(listLayer).toBeDefined();
    expect(gaugeLayer).toBeDefined();
    // Gap was 7000 - 5000 = 2000ms, within margin → list extended to gauge start
    expect(listLayer!.entries[0].endMs).toBe(gaugeLayer!.entries[0].startMs);
  });

  it("does not close gap larger than margin", () => {
    const result = planSimple({
      durationMs: 30000,
      actions: [
        { verb: "LIST", startMs: 1000, endMs: 4000, title: "First", side: "left" },
        { verb: "list", startMs: 1500, text: "Item A" },
        { verb: "LIST", startMs: 15000, endMs: 19000, title: "Second", side: "left" },
        { verb: "list", startMs: 15500, text: "Item B" },
      ],
    });
    const listLayer = result.layers.find((l) => l.name === "list-panel");
    expect(listLayer!.entries).toHaveLength(2);
    // Gap = 15000 - 4000 = 11000ms, exceeds margin → no handoff
    expect(listLayer!.entries[0].endMs).toBe(4000);
  });

  it("chains three consecutive overlays", () => {
    const result = planSimple({
      durationMs: 40000,
      actions: [
        { verb: "LIST", startMs: 1000, endMs: 5000, title: "A", side: "left" },
        { verb: "list", startMs: 1500, text: "Item A" },
        { verb: "LIST", startMs: 7000, endMs: 11000, title: "B", side: "left" },
        { verb: "list", startMs: 7500, text: "Item B" },
        { verb: "LIST", startMs: 13000, endMs: 17000, title: "C", side: "left" },
        { verb: "list", startMs: 13500, text: "Item C" },
      ],
    });
    const listLayer = result.layers.find((l) => l.name === "list-panel");
    expect(listLayer!.entries).toHaveLength(3);
    // A→B gap = 2000ms, B→C gap = 2000ms — both within margin
    expect(listLayer!.entries[0].endMs).toBe(listLayer!.entries[1].startMs);
    expect(listLayer!.entries[1].endMs).toBe(listLayer!.entries[2].startMs);
  });

  it("no-op when already abutting", () => {
    const result = planSimple({
      durationMs: 30000,
      actions: [
        { verb: "LIST", startMs: 1000, endMs: 5000, title: "A", side: "left" },
        { verb: "list", startMs: 1500, text: "Item A" },
        { verb: "LIST", startMs: 5000, endMs: 9000, title: "B", side: "left" },
        { verb: "list", startMs: 5500, text: "Item B" },
      ],
    });
    const listLayer = result.layers.find((l) => l.name === "list-panel");
    expect(listLayer!.entries).toHaveLength(2);
    // Already abutting — gap = 0, no change
    expect(listLayer!.entries[0].endMs).toBe(5000);
    expect(listLayer!.entries[1].startMs).toBe(5000);
  });

  it("updates durationMs prop when extending list panel", () => {
    const result = planSimple({
      durationMs: 30000,
      actions: [
        { verb: "LIST", startMs: 2000, endMs: 6000, title: "First", side: "left" },
        { verb: "list", startMs: 2500, text: "Item A" },
        { verb: "LIST", startMs: 8000, endMs: 12000, title: "Second", side: "left" },
        { verb: "list", startMs: 8500, text: "Item B" },
      ],
    });
    const listLayer = result.layers.find((l) => l.name === "list-panel");
    const first = listLayer!.entries[0] as any;
    // durationMs should reflect the extended endMs
    expect(first.props.durationMs).toBe(first.endMs - first.startMs);
  });

  it("video track sees continuous split after handoff", () => {
    const result = planSimple({
      durationMs: 30000,
      actions: [
        { verb: "LIST", startMs: 2000, endMs: 6000, title: "First", side: "left" },
        { verb: "list", startMs: 2500, text: "Item A" },
        { verb: "LIST", startMs: 8000, endMs: 12000, title: "Second", side: "left" },
        { verb: "list", startMs: 8500, text: "Item B" },
      ],
    });
    const videoLayer = result.layers.find((l) => l.name === "video");
    const entries = videoLayer!.entries as any[];
    // Handoff extends first LIST to meet second (endMs → 8000).
    // Layout claims release 500ms early for smooth transition animation,
    // so the zone 6000-7500 should be split, and 7500-8000 may be "full".
    const splitEntries = entries.filter((e: any) => e.startMs < 7500 && e.endMs > 6000);
    for (const e of splitEntries) {
      expect(e.props.layout).not.toBe("full");
    }
  });
});

describe("applyLayoutHandoff — unit", () => {
  const defaultWindows = [{ startMs: 0, endMs: 60000 }];

  it("extends first entry to meet second", () => {
    const a = { startMs: 0, endMs: 5000, component: "list-panel", props: { durationMs: 5000 } };
    const b = { startMs: 7000, endMs: 12000, component: "gauge-run", props: {} };
    const result = applyLayoutHandoff([a], [b], defaultWindows);
    expect(result.listEntries[0].endMs).toBe(7000);
    expect(result.listEntries[0].props.durationMs).toBe(7000);
  });

  it("skips when gap exceeds margin", () => {
    const a = { startMs: 0, endMs: 5000, component: "list-panel", props: { durationMs: 5000 } };
    const b = { startMs: 10000, endMs: 15000, component: "gauge-run", props: {} };
    applyLayoutHandoff([a], [b], defaultWindows);
    expect(a.endMs).toBe(5000); // unchanged
  });

  it("does not add durationMs to entries that lack it", () => {
    const a = { startMs: 0, endMs: 5000, component: "gauge-run", props: {} };
    const b = { startMs: 7000, endMs: 12000, component: "gauge-run", props: {} };
    const result = applyLayoutHandoff([], [a, b], defaultWindows);
    expect(result.gaugeEntries[0].endMs).toBe(7000);
    expect(result.gaugeEntries[0].props).not.toHaveProperty("durationMs");
  });

  it("does not extend past layout window boundary", () => {
    const windows = [
      { startMs: 0, endMs: 6000 },
      { startMs: 6000, endMs: 15000 },
    ];
    const a = { startMs: 2000, endMs: 5000, component: "list-panel", props: { durationMs: 3000 } };
    const b = { startMs: 7000, endMs: 12000, component: "list-panel", props: { durationMs: 5000 } };
    const result = applyLayoutHandoff([a, b], [], windows);
    // Gap is 2000ms (within margin) but window boundary at 6000 caps extension
    expect(result.listEntries[0].endMs).toBe(6000);
    expect(result.listEntries[0].props.durationMs).toBe(4000);
  });

  it("skips extension entirely when already at window boundary", () => {
    const windows = [
      { startMs: 0, endMs: 5000 },
      { startMs: 5000, endMs: 15000 },
    ];
    const a = { startMs: 2000, endMs: 5000, component: "list-panel", props: { durationMs: 3000 } };
    const b = { startMs: 7000, endMs: 12000, component: "list-panel", props: { durationMs: 5000 } };
    applyLayoutHandoff([a, b], [], windows);
    // A already ends at window boundary — no extension possible
    expect(a.endMs).toBe(5000);
    expect(a.props.durationMs).toBe(3000);
  });
});

describe("layout windows — edge cases", () => {
  it("simultaneous camera + active does not produce zero-duration overlay", () => {
    // Overlay spanning the boundary should be clamped, not collapsed to zero
    const result = planSimple({
      durationMs: 10000,
      actions: [
        { verb: "title", startMs: 3000, dur: 5000, text: "Hello" },
        { verb: "camera", startMs: 5000, preset: "slowZoom" },
        { verb: "active", startMs: 5000, name: "screen" },
      ],
    });
    const titleLayer = result.layers.find((l) => l.name.includes("title"));
    expect(titleLayer).toBeDefined();
    const entry = titleLayer!.entries[0];
    // Should be clamped to 5000 (the shared boundary), not zero-length
    expect(entry.startMs).toBe(3000);
    expect(entry.endMs).toBe(5000);
    expect(entry.endMs).toBeGreaterThan(entry.startMs);
  });
});
