import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { classifySnaps, faceMotionMedian, lintComposition } from "../src/planner/lint";
import type { Composition, Layer, OverlayEntry } from "../src/types/composition";
import type { FaceBoundsSample, FlatAction } from "../src/types/timeline";

function makeOverlayEntry(startMs: number, endMs: number): OverlayEntry {
  return { component: "test-panel", startMs, endMs, props: {} };
}

function makeLayer(name: string, entries: OverlayEntry[], zIndex = 10): Layer {
  return { name, zIndex, entries };
}

function makeComposition(layers: Layer[]): Composition {
  return {
    durationMs: 60000,
    width: 1920,
    height: 1080,
    theme: {
      fg: "#fff",
      bg: "#000",
      accent: "#f00",
      secondary: "#0f0",
      primary: "#00f",
      panelBg: "#111",
      titleBg: "#222",
      titleText: "#fff",
      font: "Inter",
    },
    layers,
  };
}

function makeAction(verb: string, startMs: number, extra: Partial<FlatAction> = {}): FlatAction {
  return { verb, startMs, ...extra };
}

describe("lintComposition", () => {
  describe("next-runs-to-end", () => {
    const comp = makeComposition([]);
    const shot = (ms: number) => makeAction("shot", ms, { untilNext: true, src: "clips/a.mp4" } as Partial<FlatAction>);
    const rule = (actions: FlatAction[]) => lintComposition(comp, actions).filter((w) => w.rule === "next-runs-to-end");
    it("warns on a dur=next shot with nothing after it", () => {
      const w = rule([shot(1000), shot(5000)]);
      expect(w.map((x) => x.startMs)).toEqual([5000]);
      expect(w[0].message).toMatch(/clips\/a.mp4 dur=next at 5.0s.*end of the video/);
    });
    it("is quiet when a camera switch ends it, but not a corner move", () => {
      const head = { name: "main", pip: "head" } as Partial<FlatAction>;
      expect(
        rule([
          makeAction("active", 0, head),
          shot(1000),
          makeAction("active", 3000, { name: "main" } as Partial<FlatAction>),
        ]),
      ).toEqual([]);
      expect(rule([makeAction("active", 0, head), shot(1000), makeAction("active", 3000, head)])).toHaveLength(1);
    });
  });

  describe("transition-sync-early", () => {
    it("warns when an overlay entry spans a camera change", () => {
      const comp = makeComposition([makeLayer("panel", [makeOverlayEntry(5000, 15000)])]);
      const actions: FlatAction[] = [makeAction("camera", 10000)];

      const warnings = lintComposition(comp, actions);

      expect(warnings).toHaveLength(1);
      expect(warnings[0].rule).toBe("transition-sync-early");
      expect(warnings[0].startMs).toBe(5000);
      expect(warnings[0].endMs).toBe(15000);
      expect(warnings[0].message).toContain("camera");
    });

    it("warns when an overlay entry spans an active change", () => {
      const comp = makeComposition([makeLayer("panel", [makeOverlayEntry(2000, 8000)])]);
      const actions: FlatAction[] = [makeAction("active", 5000)];

      const warnings = lintComposition(comp, actions);

      expect(warnings).toHaveLength(1);
      expect(warnings[0].rule).toBe("transition-sync-early");
      expect(warnings[0].message).toContain("active");
    });

    it("leaves the camera's own PiP alone: a camera or active change inside it is the PiP doing its job", () => {
      const comp = makeComposition([
        makeLayer("pip-region", [makeOverlayEntry(100, 7800)]),
        makeLayer("pip", [makeOverlayEntry(100, 7800)]),
      ]);
      const actions: FlatAction[] = [makeAction("camera", 300), makeAction("active", 300)];
      expect(lintComposition(comp, actions)).toHaveLength(0);
    });

    it("lets a shot in a slide's hole run under a camera preset change, but not under an active change", () => {
      const shot = { ...makeOverlayEntry(5000, 15000), props: { pos: "region:screen" } };
      const comp = makeComposition([makeLayer("shot", [shot])]);
      expect(lintComposition(comp, [makeAction("camera", 10000)])).toHaveLength(0);
      expect(lintComposition(comp, [makeAction("active", 10000)])).toHaveLength(1);
    });

    it("accounts for padStart when checking directive timing", () => {
      // Overlay: 5000–15000. Action startMs=9000 with padStart=2000 → effective 11000.
      // 11000 is inside [5000,15000) → should warn.
      const comp = makeComposition([makeLayer("panel", [makeOverlayEntry(5000, 15000)])]);
      const actions: FlatAction[] = [makeAction("camera", 9000, { padStart: 2000 })];

      const warnings = lintComposition(comp, actions);

      expect(warnings).toHaveLength(1);
      expect(warnings[0].rule).toBe("transition-sync-early");
    });

    it("does not warn when directive is outside overlay time range", () => {
      const comp = makeComposition([makeLayer("panel", [makeOverlayEntry(5000, 10000)])]);
      // Camera change before the overlay starts
      const actions: FlatAction[] = [makeAction("camera", 3000)];

      const warnings = lintComposition(comp, actions);

      expect(warnings).toHaveLength(0);
    });

    it("does not warn when directive is exactly at overlay boundary", () => {
      const comp = makeComposition([makeLayer("panel", [makeOverlayEntry(5000, 10000)])]);
      // Exactly at startMs — not strictly inside
      const atStart: FlatAction[] = [makeAction("camera", 5000)];
      expect(lintComposition(comp, atStart)).toHaveLength(0);

      // Exactly at endMs — not strictly inside
      const atEnd: FlatAction[] = [makeAction("camera", 10000)];
      expect(lintComposition(comp, atEnd)).toHaveLength(0);
    });

    it("ignores structural layers (video, audio, captions, mask)", () => {
      const comp = makeComposition([
        makeLayer("video", [makeOverlayEntry(0, 60000)]),
        makeLayer("audio", [makeOverlayEntry(0, 60000)]),
        makeLayer("captions", [makeOverlayEntry(0, 60000)]),
        makeLayer("mask", [makeOverlayEntry(0, 60000)]),
      ]);
      const actions: FlatAction[] = [makeAction("camera", 30000)];

      const warnings = lintComposition(comp, actions);

      expect(warnings).toHaveLength(0);
    });

    it("ignores non-layout verbs (e.g. title, broll)", () => {
      const comp = makeComposition([makeLayer("panel", [makeOverlayEntry(5000, 15000)])]);
      const actions: FlatAction[] = [makeAction("title", 10000), makeAction("broll", 10000)];

      const warnings = lintComposition(comp, actions);

      expect(warnings).toHaveLength(0);
    });

    it("reports multiple warnings for multiple spanning directives", () => {
      const comp = makeComposition([makeLayer("panel", [makeOverlayEntry(0, 20000)])]);
      const actions: FlatAction[] = [makeAction("camera", 5000), makeAction("active", 10000)];

      const warnings = lintComposition(comp, actions);

      expect(warnings).toHaveLength(2);
      expect(warnings.map((w) => w.message)).toEqual(
        expect.arrayContaining([expect.stringContaining("camera"), expect.stringContaining("active")]),
      );
    });
  });

  describe("same-layer-overlap", () => {
    it("warns when two entries on the same layer overlap", () => {
      const comp = makeComposition([makeLayer("panel", [makeOverlayEntry(0, 10000), makeOverlayEntry(8000, 15000)])]);

      const warnings = lintComposition(comp, []);

      expect(warnings).toHaveLength(1);
      expect(warnings[0].rule).toBe("same-layer-overlap");
      expect(warnings[0].startMs).toBe(8000);
      expect(warnings[0].endMs).toBe(10000);
      expect(warnings[0].message).toContain("panel");
    });

    it("does not warn for non-overlapping entries", () => {
      const comp = makeComposition([makeLayer("panel", [makeOverlayEntry(0, 5000), makeOverlayEntry(5000, 10000)])]);

      const warnings = lintComposition(comp, []);

      expect(warnings).toHaveLength(0);
    });

    it("detects overlap even when entries are out of order", () => {
      const comp = makeComposition([makeLayer("panel", [makeOverlayEntry(8000, 15000), makeOverlayEntry(0, 10000)])]);

      const warnings = lintComposition(comp, []);

      expect(warnings).toHaveLength(1);
      expect(warnings[0].rule).toBe("same-layer-overlap");
    });

    it("detects multiple overlaps in a chain", () => {
      const comp = makeComposition([
        makeLayer("panel", [makeOverlayEntry(0, 6000), makeOverlayEntry(5000, 11000), makeOverlayEntry(10000, 16000)]),
      ]);

      const warnings = lintComposition(comp, []);

      expect(warnings).toHaveLength(2);
      expect(warnings.every((w) => w.rule === "same-layer-overlap")).toBe(true);
    });

    it("checks each overlay layer independently", () => {
      // Overlap on layer-a, no overlap on layer-b
      const comp = makeComposition([
        makeLayer("layer-a", [makeOverlayEntry(0, 10000), makeOverlayEntry(5000, 15000)]),
        makeLayer("layer-b", [makeOverlayEntry(0, 5000), makeOverlayEntry(5000, 10000)]),
      ]);

      const warnings = lintComposition(comp, []);

      expect(warnings).toHaveLength(1);
      expect(warnings[0].message).toContain("layer-a");
    });

    it("ignores structural layers", () => {
      const comp = makeComposition([makeLayer("video", [makeOverlayEntry(0, 60000), makeOverlayEntry(0, 60000)])]);

      const warnings = lintComposition(comp, []);

      expect(warnings).toHaveLength(0);
    });
  });

  describe("face-jump", () => {
    // Real DJI Pocket walk-and-talk: a head recording, 34–58 s of out/face-bounds-head.json.
    // Its six real Descript cuts (cutsMs) move the face no further than an ordinary stride does.
    const fixture = JSON.parse(
      readFileSync(path.join(process.cwd(), "tests/fixtures/face-bounds-handheld.json"), "utf-8"),
    ) as {
      sampleIntervalMs: number;
      cutsMs: number[];
      samples: FaceBoundsSample[];
    };

    /** One fullscreen talking-head video entry spanning the composition. */
    function talkingHead(): Composition {
      const entry: OverlayEntry = {
        component: "video",
        startMs: 0,
        endMs: 60000,
        props: { src: "head.mp4", faceBounds: {} },
      };
      return makeComposition([makeLayer("video", [entry], 0)]);
    }

    /** Tripod footage: the face sits still (±0.4 % jitter) and jumps once by `jump` at `jumpMs`. */
    function tripod(jumpMs: number, jump: number): FaceBoundsSample[] {
      const samples: FaceBoundsSample[] = [];
      for (let t = 0; t < 40000; t += 200) {
        const jitter = (((t / 200) % 3) - 1) * 0.004;
        const x = 0.4 + jitter + (t >= jumpMs ? jump : 0);
        samples.push({ timeMs: t, faces: [{ x, y: 0.3 + jitter, width: 0.2, height: 0.35 }] });
      }
      return samples;
    }

    it("flags a real jump on tripod footage", () => {
      const warnings = lintComposition(talkingHead(), [], { host: tripod(20000, 0.15) });
      expect(warnings.map((w) => w.rule)).toEqual(["face-jump"]);
      expect(warnings[0].startMs).toBe(20000);
      expect(warnings[0].message).toMatch(/^host: face jumped 1[45]% at/);
    });

    it("the handheld fixture's stride alone trips the jump threshold every few samples", () => {
      const s = fixture.samples;
      let over = 0;
      for (let i = 1; i < s.length; i++) {
        const p = s[i - 1].faces[0];
        const c = s[i].faces[0];
        if (!p || !c) continue;
        const dx = Math.abs(c.x + c.width / 2 - (p.x + p.width / 2));
        const dy = Math.abs(c.y + c.height / 2 - (p.y + p.height / 2));
        if (Math.max(dx, dy) >= 0.08) over++;
      }
      expect(over).toBeGreaterThan(10);
      expect(faceMotionMedian(s)).toBeGreaterThan(0.04);
      expect(faceMotionMedian(tripod(20000, 0.15))).toBeLessThan(0.01);
    });

    it("skips handheld footage with one note instead of a warning per stride", () => {
      const warnings = lintComposition(talkingHead(), [], { head: fixture.samples });
      expect(warnings.filter((w) => w.rule === "face-jump")).toHaveLength(0);
      expect(warnings.filter((w) => w.rule === "face-jump-skipped").map((w) => w.message)).toEqual([
        expect.stringMatching(/^head: handheld footage \(face moves \d+\.\d% per sample\)/),
      ]);
    });

    it("judges each video on its own motion", () => {
      const warnings = lintComposition(talkingHead(), [], { head: fixture.samples, host: tripod(20000, 0.15) });
      expect(warnings.map((w) => w.rule).sort()).toEqual(["face-jump", "face-jump-skipped"]);
    });

    it("says nothing about videos without a talking head", () => {
      const noFace: FaceBoundsSample[] = Array.from({ length: 50 }, (_, i) => ({ timeMs: i * 200, faces: [] }));
      expect(lintComposition(talkingHead(), [], { main: noFace })).toHaveLength(0);
    });
  });

  describe("clean composition", () => {
    it("returns no warnings for a well-formed composition", () => {
      const comp = makeComposition([
        makeLayer("video", [makeOverlayEntry(0, 60000)]),
        makeLayer("captions", [makeOverlayEntry(0, 60000)]),
        makeLayer("panel", [makeOverlayEntry(5000, 10000), makeOverlayEntry(15000, 20000)]),
      ]);
      const actions: FlatAction[] = [
        makeAction("camera", 12000), // between overlay entries — no spanning
      ];

      const warnings = lintComposition(comp, actions);

      expect(warnings).toHaveLength(0);
    });
  });
});

describe("classifySnaps", () => {
  const fps = 30000 / 1001;
  // the KubeCon promo's Descript cut: frame 904 (30.163 s), in the pause before "Come"
  const snap = { frame: 904, timeMs: 30163, ratio: 6.1 };
  const head = (startMs: number, endMs: number): OverlayEntry => ({
    component: "video",
    startMs,
    endMs,
    props: { faceBounds: {} },
  });
  const video = (...entries: OverlayEntry[]) => makeComposition([makeLayer("video", entries, 0)]);

  it("is hidden when a camera change lands on the cut frame", () => {
    const [s] = classifySnaps([snap], video(head(0, 30160), head(30160, 33533)), fps);
    expect(s.cover).toEqual({ kind: "on-cut", changeMs: 30160 });
  });

  it("shows, with the offset, when the change is a few frames off", () => {
    const [s] = classifySnaps([snap], video(head(0, 30300), head(30300, 33533)), fps);
    expect(s.cover).toMatchObject({ kind: "near", offsetFrames: 4 });
  });

  it("shows when nothing changes near it", () => {
    const [s] = classifySnaps([snap], video(head(0, 33533)), fps);
    expect(s.cover.kind).toBe("none");
  });

  it("is hidden under a masking overlay", () => {
    const comp = video(head(0, 33533));
    comp.layers.push(makeLayer("panel", [{ component: "title-card", startMs: 29000, endMs: 32000, props: {} }]));
    const [s] = classifySnaps([snap], comp, fps);
    expect(s.cover.kind).toBe("masked");
  });
});
