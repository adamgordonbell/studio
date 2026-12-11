import { describe, it, expect } from "vitest";
import { planComposition } from "../src/planner/plan-composition";
import type { Timeline } from "../src/types/timeline";

function makeTimeline(overrides: Partial<Timeline> = {}): Timeline {
  return {
    videos: { default: "host.mp4" },
    durationMs: 60000,
    tokens: [],
    actions: [],
    directives: [],
    ...overrides,
  };
}

function planSimple(overrides: Partial<Timeline> = {}) {
  return planComposition({
    timeline: makeTimeline(overrides),
    width: 1920,
    height: 1080,
  });
}

describe("planComposition — list segments", () => {
  it("attaches list-panel layer with correct props", () => {
    const result = planSimple({
      actions: [
        { verb: "LIST", startMs: 1000, title: "My List", side: "right" },
        { verb: "list", startMs: 1000, text: "Item one" },
      ],
    });
    const listLayer = result.layers.find((l) => l.name === "list-panel");
    expect(listLayer).toBeDefined();
    const entry = listLayer!.entries[0] as any;
    expect(entry.props.title).toBe("My List");
    expect(entry.props.items).toHaveLength(1);
    expect(entry.props.items[0].text).toBe("Item one");
    expect(entry.props.items[0].revealMs).toBe(1000);
    expect(entry.props.listStyle).toBe("bullet");
    expect(entry.props.listLayout).toBe("vertical");
    expect(entry.props.panelSide).toBe("right");
  });

  it("collects multiple items", () => {
    const result = planSimple({
      actions: [
        { verb: "LIST", startMs: 1000, title: "My List", side: "right" },
        { verb: "list", startMs: 1000, text: "Item one" },
        { verb: "list", startMs: 2000, text: "Item two" },
      ],
    });
    const listLayer = result.layers.find((l) => l.name === "list-panel");
    const items = (listLayer!.entries[0] as any).props.items;
    expect(items).toHaveLength(2);
    expect(items[0].text).toBe("Item one");
    expect(items[1].text).toBe("Item two");
  });

  it("does not create list layer when no LIST action", () => {
    const result = planSimple({
      actions: [],
    });
    const listLayer = result.layers.find((l) => l.name === "list-panel");
    expect(listLayer).toBeUndefined();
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

  it("works for all side variants", () => {
    for (const side of ["left", "right", "center"] as const) {
      const result = planSimple({
        actions: [
          { verb: "LIST", startMs: 1000, title: "Test", side },
          { verb: "list", startMs: 1000, text: "Item" },
        ],
      });
      const listLayer = result.layers.find((l) => l.name === "list-panel");
      expect(listLayer, `side=${side} should have list-panel layer`).toBeDefined();
      expect((listLayer!.entries[0] as any).props.panelSide).toBe(side);
    }
  });

  it("computes panel timing with lead/trail from item reveals", () => {
    const result = planSimple({
      actions: [
        { verb: "LIST", startMs: 1000, title: "Test", side: "left" },
        { verb: "list", startMs: 1500, text: "Item one" },
      ],
    });
    const listLayer = result.layers.find((l) => l.name === "list-panel");
    const entry = listLayer!.entries[0];
    // panelStartMs = firstItem(1500) - lead(500) = 1000
    expect(entry.startMs).toBe(1000);
    // panelEndMs = lastItem(1500) + trail(2000) = 3500
    expect(entry.endMs).toBe(3500);
  });

  it("uses range anchor for panel lifetime", () => {
    const result = planSimple({
      actions: [
        { verb: "LIST", startMs: 1000, endMs: 5000, title: "Ranged", side: "left" },
        { verb: "list", startMs: 2000, text: "Item" },
      ],
    });
    const listLayer = result.layers.find((l) => l.name === "list-panel");
    const entry = listLayer!.entries[0];
    expect(entry.startMs).toBe(1000);
    expect(entry.endMs).toBe(5000);
  });

  it("creates list with center side for z-order occlusion", () => {
    const result = planSimple({
      actions: [
        { verb: "LIST", startMs: 1000, title: "Test", side: "center" },
        { verb: "list", startMs: 1000, text: "Item" },
      ],
    });
    const listLayer = result.layers.find((l) => l.name === "list-panel");
    expect((listLayer!.entries[0] as any).props.panelSide).toBe("center");
  });

  it("splits video layout for list-panel (compose integration)", () => {
    const result = planSimple({
      durationMs: 10000,
      actions: [
        { verb: "LIST", startMs: 1000, endMs: 4000, title: "Test", side: "right" },
        { verb: "list", startMs: 1000, text: "Item" },
      ],
    });
    const videoLayer = result.layers.find((l) => l.name === "video");
    const entries = videoLayer!.entries as any[];
    const splitEntry = entries.find((e: any) => e.props.layout !== "full" && e.props.layout?.side === "left");
    expect(splitEntry).toBeDefined();
    expect(splitEntry.props.layout.widthFrac).toBe(0.5);
  });
});
