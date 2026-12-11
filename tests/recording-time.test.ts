/**
 * A cut recording is played from the whole recording: every video, PiP and mask entry says where it starts in it
 * (split at the cut's keeps), the renderer starts each piece there to the part of a frame, a lip-sync shift moves
 * the picture's start and never the sound's, and the sound is one pre-cut file played from its start.
 */
import { describe, it, expect } from "vitest";
import { applyPictureShifts, cutAudioEntries, pipUnderDeck, postProcessEdits } from "../src/pipeline";
import { EditMap } from "../src/compiler/edit-map";
import { planSwitches } from "../src/renderer/switch-runs";
import { exactSrcFrame, leadIn, msToFrame } from "../src/renderer/utils";
import type { Composition } from "../src/types/composition";

// keeps at 10–14 s, 30–33 s and 50–60 s of the recording: the cut's 0–4 s, 4–7 s and 7–17 s
const cut = new EditMap([
  { sourceStartMs: 10_000, sourceEndMs: 14_000 },
  { sourceStartMs: 30_000, sourceEndMs: 33_000 },
  { sourceStartMs: 50_000, sourceEndMs: 60_000 },
]);
const videos = { host: "host.mp4" };

function comp(): Composition {
  return {
    durationMs: 17_000,
    layers: [
      {
        name: "audio",
        zIndex: -1,
        entries: [{ startMs: 0, endMs: 17_000, component: "audio", props: { src: "host.mp4" } }],
      },
      {
        name: "video",
        zIndex: 0,
        continuous: true,
        entries: [
          { startMs: 0, endMs: 5_000, component: "video", props: { src: "host.mp4", layout: "full" } },
          { startMs: 5_000, endMs: 17_000, component: "video", props: { src: "deck.mp4", layout: "full" } },
        ],
      },
      {
        name: "pip",
        zIndex: 9,
        entries: [
          {
            startMs: 5_000,
            endMs: 17_000,
            component: "pip",
            props: {
              src: "host.mp4",
              startMs: 5_000,
              enter: { type: "scale", durationMs: 300 },
              exit: { type: "scale", durationMs: 250 },
              moveFrom: "tl",
            },
          },
        ],
      },
      {
        name: "mask",
        zIndex: 10,
        entries: [
          { startMs: 2_000, endMs: 6_000, component: "mask", props: { src: "out/foreground.webm", startMs: 2_000 } },
        ],
      },
    ],
  } as unknown as Composition;
}

const entries = (c: Composition, layer: string) =>
  c.layers
    .find((l) => l.name === layer)!
    .entries.map((e) => ({ startMs: e.startMs, endMs: e.endMs, ...(e.props as Record<string, unknown>) }));

describe("recording time: entries", () => {
  const out = postProcessEdits(comp(), { host: cut }, videos, { maskSrcs: { host: "out/foreground.webm" } });

  it("splits a video entry at the keeps and stamps where each piece starts in the recording", () => {
    const v = entries(out, "video");
    expect(v.map((e) => [e.startMs, e.endMs, e.src, e.sourceStartMs])).toEqual([
      [0, 4_000, "host.mp4", 10_000],
      [4_000, 5_000, "host.mp4", 30_000],
      [5_000, 17_000, "deck.mp4", undefined], // not cut: on the composition's clock
    ]);
  });

  it("a PiP's pieces: recording time in startMs, composition time in atMs; entrance first, exit last", () => {
    const p = out.layers.find((l) => l.name === "pip")!.entries;
    expect(p.map((e) => [e.startMs, e.endMs])).toEqual([
      [5_000, 7_000],
      [7_000, 17_000],
    ]);
    const pieces = out.layers.find((l) => l.name === "pip")!.entries.map((e) => e.props as Record<string, unknown>);
    expect(pieces.map((x) => [x.startMs, x.atMs])).toEqual([
      [31_000, 5_000],
      [50_000, 7_000],
    ]);
    expect(pieces.map((x) => [!!x.enter, !!x.moveFrom, !!x.exit])).toEqual([
      [true, true, false],
      [false, false, true],
    ]);
  });

  it("a generated mask is cut with its recording", () => {
    const m = out.layers.find((l) => l.name === "mask")!.entries;
    expect(m.map((e) => [e.startMs, e.endMs, (e.props as { startMs: number }).startMs])).toEqual([
      [2_000, 4_000, 12_000],
      [4_000, 6_000, 30_000],
    ]);
  });

  it("leaves the sound whole: it plays the pre-cut file", () => {
    expect(entries(out, "audio")).toHaveLength(1);
  });

  it("pipUnderDeck keeps recording time: a part after a deck shot starts that much later in the recording", () => {
    const c = postProcessEdits(comp(), { host: cut }, videos);
    pipUnderDeck(c, [{ startMs: 9_000, endMs: 11_000 }]);
    const pieces = c.layers.find((l) => l.name === "pip")!.entries;
    expect(pieces.map((e) => [e.startMs, e.endMs, (e.props as { startMs: number }).startMs, e.props.atMs])).toEqual([
      [5_000, 7_000, 31_000, 5_000],
      [7_000, 9_000, 50_000, 7_000],
      [11_000, 17_000, 54_000, 11_000], // 4 s past its keep's start, not the composition's 11 s
    ]);
  });

  it("pipUnderDeck on an uncut PiP is as it was: startMs on the composition's clock, no atMs", () => {
    const c = comp();
    pipUnderDeck(c, [{ startMs: 9_000, endMs: 11_000 }]);
    const pieces = c.layers.find((l) => l.name === "pip")!.entries;
    expect(pieces.map((e) => [e.startMs, (e.props as { startMs: number }).startMs, e.props.atMs])).toEqual([
      [5_000, 5_000, undefined],
      [11_000, 11_000, undefined],
    ]);
  });
});

describe("recording time: the sound", () => {
  it("one entry plays the cut's file from its start; channels and volume stay", () => {
    const c = comp();
    (c.layers[0].entries[0].props as Record<string, unknown>).volume = 0.8;
    const built: [string, number][] = [];
    const out = cutAudioEntries(c, { host: cut }, videos, (src, m) => {
      built.push([src, m.keeps.length]);
      return "out/audio/cut-x.wav";
    });
    expect(built).toEqual([["host.mp4", 3]]);
    expect(out.layers[0].entries).toEqual([
      { startMs: 0, endMs: 17_000, component: "audio", props: { src: "out/audio/cut-x.wav", volume: 0.8 } },
    ]);
  });

  it("a sound effect and music beside a cut recording are left alone; the recording's own sound is replaced", () => {
    const c = comp();
    const sfx = { startMs: 4_000, endMs: 5_000, component: "audio", props: { src: "sfx/whoosh.mp3", volume: 0.5 } };
    const music = { startMs: 0, endMs: 17_000, component: "audio", props: { src: "music/bed.mp3" } };
    c.layers[0].entries.push(sfx as never, music as never);
    const built: string[] = [];
    const out = cutAudioEntries(c, { host: cut }, videos, (src) => {
      built.push(src);
      return "out/audio/cut-x.wav";
    });
    expect(built).toEqual(["host.mp4"]);
    expect(out.layers[0].entries.map((e) => (e.props as { src: string }).src)).toEqual([
      "out/audio/cut-x.wav",
      "sfx/whoosh.mp3",
      "music/bed.mp3",
    ]);
    expect(out.layers[0].entries[1]).toEqual(sfx);
    expect(out.layers[0].entries[2]).toEqual(music);
  });

  it("an uncut sound is left alone", () => {
    const out = cutAudioEntries(comp(), {}, videos, () => {
      throw new Error("built");
    });
    expect(out.layers[0].entries[0].props).toEqual({ src: "host.mp4" });
  });
});

describe("recording time: lip sync moves the picture, never the sound", () => {
  const cutOut = () => postProcessEdits(comp(), { host: cut }, videos, { maskSrcs: { host: "out/foreground.webm" } });

  it("every picture piece starts the shift later in its recording; the audio entry is untouched", () => {
    const shifted = applyPictureShifts(cutOut(), { "host.mp4": 100, "out/foreground.webm": 100 });
    expect(entries(shifted, "video").map((e) => e.sourceStartMs)).toEqual([10_100, 30_100, undefined]);
    const pip = shifted.layers.find((l) => l.name === "pip")!.entries.map((e) => e.props as Record<string, number>);
    expect(pip.map((x) => [x.startMs, x.atMs])).toEqual([
      [31_100, 5_000],
      [50_100, 7_000],
    ]);
    const mask = shifted.layers.find((l) => l.name === "mask")!.entries.map((e) => e.props as Record<string, number>);
    expect(mask.map((x) => x.startMs)).toEqual([12_100, 30_100]);
    expect(shifted.layers[0].entries[0].props).toEqual({ src: "host.mp4" });
  });

  it("an uncut recording gets a start where it had none; a negative shift stops at the first frame", () => {
    const shifted = applyPictureShifts(comp(), { "host.mp4": -109 });
    expect(entries(shifted, "video")[0].sourceStartMs).toBe(0); // 0 − 109, held at the first frame
    const pip = shifted.layers.find((l) => l.name === "pip")!.entries[0].props as Record<string, number>;
    expect([pip.startMs, pip.atMs]).toEqual([4_891, 5_000]);
  });

  it("a live shot of a shifted recording: its sync point moves, and it says by how much", () => {
    const c = {
      durationMs: 10_000,
      layers: [
        {
          name: "shot",
          zIndex: 5,
          entries: [
            { startMs: 0, endMs: 50, component: "shot", props: { src: "wide.mp4", sync: [{ atMs: 0, srcMs: 30 }] } },
            {
              startMs: 2_000,
              endMs: 4_000,
              component: "shot",
              props: { src: "wide.mp4", sync: [{ atMs: 0, srcMs: 2_000 }] },
            },
          ],
        },
      ],
    } as unknown as Composition;
    const shots = applyPictureShifts(c, { "wide.mp4": -50 }).layers[0].entries.map((e) => e.props);
    expect(shots).toEqual([
      { src: "wide.mp4", sync: [{ atMs: 0, srcMs: 0 }], pictureShiftMs: -30 },
      { src: "wide.mp4", sync: [{ atMs: 0, srcMs: 1_950 }], pictureShiftMs: -50 },
    ]);
  });
});

describe("recording time: exact starts in the renderer", () => {
  it("the source start moves by the part of a frame Remotion rounds the piece's position by", () => {
    // a piece at 1234 ms sits on frame 37 (37.02 exact): 0.02 frame early, so its source starts 0.02 frame early too
    expect(exactSrcFrame(10_000, 1_234, 30)).toBeCloseTo(300 + (37 - 37.02), 9);
    // the plan's formula, sourceStartMs/1000*fps + (round(startMs/1000*fps) − startMs/1000*fps)
    for (const [src, at] of [
      [247_334, 0],
      [256_039, 5_043],
      [10_100, 4_000],
      [31_000, 5_016.7],
    ])
      expect(exactSrcFrame(src, at, 30)).toBeCloseTo((src / 1000) * 30 + (msToFrame(at, 30) - (at / 1000) * 30), 9);
  });

  it("on the composition's clock it is the whole frame it always was", () => {
    for (const ms of [0, 285, 5_043, 121_987]) expect(exactSrcFrame(ms, ms, 30)).toBe(msToFrame(ms, 30));
  });

  it("a cut's runs start on fractional source frames, and a switch's handle stays whole", () => {
    const segs = [
      { src: "host.mp4", layout: "full", sourceStartMs: 10_000 },
      { src: "host.mp4", layout: "full", sourceStartMs: 30_017, enter: { type: "fade", durationMs: 600, handleMs: 0 } },
    ];
    const { frames, phases } = planSwitches(
      segs,
      [
        { startMs: 0, endMs: 4_017 },
        { startMs: 4_017, endMs: 7_000 },
      ],
      30,
    );
    expect(frames[1].startFrame).toBe(121); // 120.51 rounds up
    expect(frames[1].srcFrame).toBeCloseTo(900.51 + (121 - 120.51), 9);
    expect(phases[1]).toBeUndefined(); // no handle before a keep's first frame: a plain cut
  });

  it("a start before the file's own becomes a later start on a frame the file has", () => {
    // a recording with no cut, first shot planned 110 ms before 0: source frame -3
    const src = exactSrcFrame(-110, -110, 30);
    expect(src).toBe(-3);
    expect(leadIn(src)).toEqual({ from: 3, trimBefore: 0 });
    // a part frame keeps its part: 3 frames later on source frame 0.5 is still source frame f - 2.5 on frame f
    expect(leadIn(-2.5)).toEqual({ from: 3, trimBefore: 0.5 });
    // a start the file has is left alone
    expect(leadIn(12.4)).toEqual({ from: 0, trimBefore: 12.4 });
    expect(leadIn(0)).toEqual({ from: 0, trimBefore: 0 });
    expect(leadIn(undefined)).toEqual({ from: 0, trimBefore: undefined });
  });
});
