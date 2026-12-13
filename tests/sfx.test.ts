// Sound effects cued by graphics (src/sfx/, docs/sfx.md): the library, the cues a composition makes, their spacing
// and variation, the mix's levels, and the step compile runs.
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "../src/compiler/parse";
import { resolve } from "../src/compiler/resolve";
import { flatten } from "../src/compiler/flatten";
import { applySfx, parseSfxConfig } from "../src/sfx";
import { cardSound, graphicCues, MIN_GAP_MS, placeCues, type Cue } from "../src/sfx/cues";
import { integratedLufs, library, loudnessSeries, readWav, SR, shortTermLufs } from "../src/sfx/library";
import { clearSpeech, cueGainDb, DEFAULT_LEVEL_DB, mixBus, SPEECH_CLEARANCE_DB } from "../src/sfx/mix";
import type { Composition, LayerEntry } from "../src/types/composition";
import type { TranscriptCaption } from "../src/types/timeline";

const comp = (layers: { name: string; entries: LayerEntry[] }[]): Composition =>
  ({
    durationMs: 20000,
    width: 1920,
    height: 1080,
    theme: {},
    layers: layers.map((l, i) => ({ ...l, zIndex: i })),
  }) as unknown as Composition;

const typeEntry = (props: Record<string, unknown> = {}): LayerEntry => ({
  startMs: 900,
  endMs: 4000,
  component: "type",
  props: {
    style: "front",
    hero: [1],
    lines: [
      { text: "EVERY SEPTEMBER", startMs: 1000, words: [{ startMs: 1000 }, { startMs: 1400 }] },
      { text: "I RACE", startMs: 2000, words: [{ startMs: 2000 }, { startMs: 2400 }] },
      { text: "MY FRIEND", startMs: 3000, words: [{ startMs: 3000 }, { startMs: 3300 }] },
    ],
    ...props,
  },
});

const video = (startMs: number, endMs: number, camera: Record<string, unknown>): LayerEntry => ({
  startMs,
  endMs,
  component: "video",
  props: { src: "media/host.mp4", layout: "full", camera },
});

describe("the library", () => {
  const lib = library();
  it("has the sounds the cues name, 48 kHz mono, short, under -1 dBFS", () => {
    for (const name of ["whoosh-short", "whoosh", "whoosh-long", "swipe", "pop", "pop-low", "click", "riser", "hit"])
      expect(lib.has(name), name).toBe(true);
    expect(lib.size).toBeGreaterThanOrEqual(10);
    expect(lib.size).toBeLessThanOrEqual(15);
    for (const s of lib.values()) {
      expect(s.samples.length / SR).toBeLessThan(1.5);
      const peak = s.samples.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
      expect(20 * Math.log10(peak), s.name).toBeLessThanOrEqual(-0.99);
      expect(s.peakMs).toBeLessThanOrEqual((s.samples.length / SR) * 1000);
    }
  });
});

describe("loudness (BS.1770)", () => {
  it("reads a full-scale 997 Hz sine, mono, as -3.01 LUFS", () => {
    const x = new Float32Array(SR * 4).map((_, i) => Math.sin((2 * Math.PI * 997 * i) / SR));
    expect(integratedLufs(x)!).toBeCloseTo(-3.01, 1);
    expect(shortTermLufs(x.subarray(0, 3 * SR))).toBeCloseTo(-3.01, 1);
  });
  it("gates silence out of the integrated loudness", () => {
    const x = new Float32Array(SR * 8);
    for (let i = 0; i < SR * 2; i++) x[i] = 0.5 * Math.sin((2 * Math.PI * 997 * i) / SR);
    // the blocks straddling the tone's end pass the gate too, so a little under the tone's own -9.03
    expect(integratedLufs(x)!).toBeCloseTo(-3.01 - 6.02, 0);
    expect(integratedLufs(new Float32Array(SR * 2))).toBeNull();
  });
});

describe("cues from graphic events", () => {
  it("are off unless the project or the block turns them on", () => {
    expect(graphicCues(comp([{ name: "type", entries: [typeEntry()] }]), { defaultOn: false })).toEqual([]);
    const on = graphicCues(comp([{ name: "type", entries: [typeEntry({ sfx: "auto" })] }]), { defaultOn: false });
    expect(on.length).toBeGreaterThan(0);
  });

  it("leave text coming in silent: a type block sounds only when its own sfx= asks, the project's sfx: auto or not", () => {
    expect(graphicCues(comp([{ name: "type", entries: [typeEntry()] }]), { defaultOn: true })).toEqual([]);
    const card = { startMs: 500, endMs: 3000, component: "shot", props: {} };
    const cues = graphicCues(comp([{ name: "x", entries: [typeEntry(), card] }]), { defaultOn: true });
    expect(cues.map((c) => c.kind)).toEqual(["shot"]);
  });

  it("give a type block with sfx=auto a whoosh into its first word, a pop on the big line, a tick on each later line", () => {
    const cues = graphicCues(comp([{ name: "type", entries: [typeEntry({ sfx: "auto" })] }]), { defaultOn: true });
    expect(cues.map((c) => [c.sound.replace(/-\d$/, ""), c.kind])).toEqual([
      ["whoosh-short", "type"],
      ["pop", "type-hero"],
      ["tick", "type-line"],
    ]);
    // the pop is on the word's entrance, a frame before it is spoken
    expect(cues[1].atMs).toBeCloseTo(2000 - 1000 / 30, 3);
    expect(cues[1].align).toBe("onset");
    expect(cues[0].align).toBe("peak");
  });

  it("follow a block's sfx=: off silences it, a name replaces its sounds", () => {
    expect(graphicCues(comp([{ name: "type", entries: [typeEntry({ sfx: "off" })] }]), { defaultOn: true })).toEqual(
      [],
    );
    const named = graphicCues(comp([{ name: "type", entries: [typeEntry({ sfx: "ding" })] }]), { defaultOn: true });
    expect(named.map((c) => c.sound)).toEqual(["ding"]);
  });

  it("hit on a punch-in, not on a cut back out", () => {
    const layers = [
      {
        name: "video",
        entries: [
          video(0, 5000, { preset: "slowZoom", amount: 0.15 }),
          video(5000, 9000, { preset: "static" }),
          video(9000, 12000, { preset: "static", zoom: 1.2 }),
          video(12000, 15000, { preset: "static", zoom: 1.2, sfx: "off" }),
          video(15000, 18000, { preset: "static", zoom: 1.5, sfx: "swipe" }),
        ],
      },
    ];
    const cues = graphicCues(comp(layers), { defaultOn: true });
    expect(cues.map((c) => [c.atMs, c.sound, c.kind])).toEqual([
      [9000, "hit", "punch-in"],
      [15000, "swipe", "punch-in"],
    ]);
  });

  it("whoosh under cards and cutaways, peaking into their entrance; deck slides whoosh, clicks only when asked", () => {
    const layers = [
      {
        name: "overlay",
        entries: [
          { startMs: 1000, endMs: 4000, component: "lower-third", props: {} },
          { startMs: 2000, endMs: 4000, component: "chart", props: {} },
          { startMs: 6000, endMs: 8000, component: "shot", props: { sfx: "off" } },
          { startMs: 9000, endMs: 9500, component: "caption", props: {} },
        ] as LayerEntry[],
      },
    ];
    const cues = graphicCues(comp(layers), {
      defaultOn: true,
      deck: [
        { verb: "slide", startMs: 10000 },
        { verb: "click", startMs: 11000 },
        { verb: "step", startMs: 11500 },
        { verb: "click", startMs: 12000, sfx: "auto" },
        { verb: "click", startMs: 13000, sfx: "off" },
      ],
    });
    expect(cues.map((c) => [c.sound, c.kind, c.atMs])).toEqual([
      ["whoosh-short", "chart", 2120],
      ["whoosh", "slide", 10120],
      ["click", "click", 12000],
    ]);
  });
});

describe("cues for graphics by kind", () => {
  const card = (component: string, props: Record<string, unknown> = {}): LayerEntry => ({
    startMs: 1000,
    endMs: 3000,
    component,
    props,
  });
  const sounds = (component: string, props: Record<string, unknown> = {}, defaultOn = true) =>
    graphicCues(comp([{ name: "x", entries: [card(component, props)] }]), { defaultOn }).map((c) => c.sound);

  it("give the other branches' graphics a default by kind: cutaways whoosh, cards whoosh short, pops pop, marks click", () => {
    expect(cardSound("photo-card")).toBe("whoosh");
    expect(cardSound("screenshot")).toBe("whoosh");
    expect(cardSound("chart")).toBe("whoosh-short");
    expect(cardSound("collage")).toBe("pop");
    expect(cardSound("mark")).toBe("click");
    for (const n of ["photo-card", "collage", "screenshot", "mark", "chart", "badge", "logo", "confetti", "pip"]) {
      expect(sounds(n), n).toHaveLength(1);
    }
  });

  it("leave on-screen words silent, as subtitles are, unless the block asks", () => {
    const words = [
      "title",
      "title-card",
      "title-style",
      "name-card",
      "lower-third",
      "info-card",
      "list-panel",
      "list-section-intro",
      "definition-run",
      "stat",
      "tag",
    ];
    for (const n of words) {
      expect(cardSound(n), n).toBeUndefined();
      expect(sounds(n), n).toEqual([]);
    }
    // sfx=auto gives them their kind's sound, the project's defaults on or off
    expect(sounds("stat", { sfx: "auto" }, false)).toEqual(["whoosh-short"]);
    expect(sounds("tag", { sfx: "auto" })).toEqual(["pop"]);
    expect(sounds("list-section-intro", { sfx: "auto" })).toEqual(["whoosh"]);
    expect(sounds("lower-third", { sfx: "pop" })).toEqual(["pop"]);
  });

  it("give a graphic it has never heard of a short whoosh, and the recording, captions and mattes none", () => {
    expect(sounds("some-future-graphic")).toEqual(["whoosh-short"]);
    for (const n of ["video", "audio", "caption", "mask", "deck-over"]) expect(cardSound(n), n).toBeUndefined();
  });

  it("never drop a block's own sfx=<name>, whatever the component, defaults on or off", () => {
    for (const n of ["photo-card", "chart", "title", "caption", "mask", "no-such-graphic"]) {
      expect(sounds(n, { sfx: "ding" }, false), n).toEqual(["ding"]);
      expect(sounds(n, { sfx: "ding" }, true), n).toEqual(["ding"]);
    }
    expect(sounds("photo-card", { sfx: "off" })).toEqual([]);
  });
});

describe("placing cues", () => {
  const lib = library();
  const cue = (atMs: number, sound: string, source: Cue["source"] = "auto"): Cue => ({
    atMs,
    sound,
    kind: "test",
    source,
    align: "onset",
    trimDb: 0,
  });

  it("keep no two hits closer than 150 ms, the more prominent winning; an explicit cue always stays", () => {
    const { placed, dropped } = placeCues(
      [cue(1000, "tick-1"), cue(1080, "pop"), cue(1300, "click"), cue(1350, "tick-2", "explicit"), cue(1400, "hit")],
      lib,
      { durationMs: 5000 },
    );
    expect(placed.map((c) => c.sound)).toEqual(["pop", "tick-2"]);
    expect(dropped.map((c) => c.sound).sort()).toEqual(["click", "hit", "tick-1"]);
    for (let i = 1; i < placed.length; i++)
      if (placed[i].source !== "explicit")
        expect(placed[i].hitMs - placed[i - 1].hitMs).toBeGreaterThanOrEqual(MIN_GAP_MS);
  });

  it("keep a whoosh 250 ms clear of another hit, so the hit does not land in its noise", () => {
    const w = (atMs: number): Cue => ({ ...cue(atMs, "whoosh-short"), align: "peak" });
    const near = placeCues([w(1000), cue(1230, "pop")], lib, { durationMs: 5000 });
    expect(near.placed.map((c) => c.sound)).toEqual(["pop"]);
    const far = placeCues([w(1000), cue(1320, "pop")], lib, { durationMs: 5000 });
    expect(far.placed.map((c) => c.sound)).toEqual(["whoosh-short", "pop"]);
  });

  it("put no more than four defaults in any 5 s, the least prominent going first", () => {
    const sounds = ["pop", "tick-1", "hit", "tick-2", "click", "pop", "tick-3"];
    const { placed, dropped } = placeCues(
      sounds.map((s, i) => cue(1000 + i * 400, s)),
      lib,
      { durationMs: 20000 },
    );
    expect(placed).toHaveLength(4);
    expect(dropped.every((c) => c.sound.startsWith("tick"))).toBe(true);
    // an explicit cue counts, and is never the one left out
    const ex = placeCues(
      [...["pop", "hit", "pop", "click"].map((s, i) => cue(1000 + i * 400, s)), cue(3000, "ding", "explicit")],
      lib,
      { durationMs: 20000 },
    );
    expect(ex.placed.map((c) => c.sound)).toContain("ding");
    expect(ex.placed).toHaveLength(4);
  });

  it("keep clear of the sounds played outside the bus", () => {
    const { placed } = placeCues([cue(1000, "pop"), cue(3000, "pop")], lib, { durationMs: 5000, reservedMs: [2950] });
    expect(placed.map((c) => c.atMs)).toEqual([1000]);
  });

  it("land a transient a frame ahead of the picture and a whoosh's peak on it", () => {
    const pop = placeCues([cue(2000, "pop")], lib, { durationMs: 5000 }).placed[0];
    expect(pop.hitMs).toBeCloseTo(2000 - 1000 / 30, 3);
    const w = placeCues([{ ...cue(2000, "whoosh"), align: "peak" }], lib, { durationMs: 5000 }).placed[0];
    expect(w.hitMs).toBeCloseTo(2000, 3);
    expect(w.startMs).toBeLessThan(2000 - 200);
  });

  it("vary each hit a little in pitch and level, the same way every time", () => {
    const many = Array.from({ length: 40 }, (_, i) => cue(i * 1300, "pop"));
    const a = placeCues(many, lib, { durationMs: 60000 }).placed;
    const b = placeCues(many, lib, { durationMs: 60000 }).placed;
    expect(a).toEqual(b);
    const semis = a.map((c) => 12 * Math.log2(c.rate));
    expect(Math.max(...semis.map(Math.abs))).toBeLessThanOrEqual(1);
    expect(new Set(semis.map((s) => s.toFixed(3))).size).toBeGreaterThan(30);
    expect(Math.max(...a.map((c) => Math.abs(c.jitterDb)))).toBeLessThanOrEqual(1.5);
  });
});

describe("the mix", () => {
  it("puts a sound's short-term loudness at the level under the voice", () => {
    const lib = library();
    const { placed } = placeCues(
      [{ atMs: 2000, sound: "pop", kind: "t", source: "auto", align: "onset", trimDb: 0 }],
      lib,
      { durationMs: 5000 },
    );
    const voice = -16;
    const { samples } = mixBus(placed, lib, { durationMs: 5000, voiceLufs: voice, levelDb: DEFAULT_LEVEL_DB });
    // the 3 s window centred on the hit
    const at = Math.round((placed[0].hitMs / 1000) * SR);
    const st = shortTermLufs(samples.subarray(at - 1.5 * SR, at + 1.5 * SR));
    expect(st).toBeCloseTo(voice + DEFAULT_LEVEL_DB + placed[0].jitterDb, 0);
    expect(Math.max(...loudnessSeries(samples, 3000, 100))).toBeLessThan(voice + DEFAULT_LEVEL_DB + 3);
  });

  it("levels every library sound to the same short-term loudness, whatever its own level", () => {
    const lib = library();
    const voice = -30; // quiet enough that no sound reaches the bus's ceiling
    const names = [...lib.keys()];
    const cues = names.map((sound, i) => ({
      atMs: 2000 + i * 4000,
      sound,
      kind: "t",
      source: "auto" as const,
      align: "onset" as const,
      trimDb: 0,
    }));
    // at their own pitch and level: the variation moves a sound's loudness a little on purpose
    const placed = placeCues(cues, lib, { durationMs: 2000 + names.length * 4000 }).placed.map((c) => ({
      ...c,
      rate: 1,
      jitterDb: 0,
    }));
    expect(placed).toHaveLength(names.length);
    const { samples } = mixBus(placed, lib, { durationMs: 2000 + names.length * 4000, voiceLufs: voice, levelDb: -12 });
    for (const c of placed) {
      const at = Math.round((c.hitMs / 1000) * SR);
      const st = shortTermLufs(samples.subarray(at - 1.5 * SR, at + 1.5 * SR));
      expect(st, c.sound).toBeCloseTo(voice - 12, 1);
    }
  });
});

describe("clearing the speech", () => {
  it("turns a sound down, never up, to sit 9 dB under the loudest speech round it", () => {
    const lib = library();
    const { placed } = placeCues(
      [1000, 3000].map((atMs) => ({
        atMs,
        sound: "pop",
        kind: "t",
        source: "auto" as const,
        align: "onset" as const,
        trimDb: 0,
      })),
      lib,
      { durationMs: 5000 },
    );
    const pop = lib.get("pop")!;
    const hitAt = (c: (typeof placed)[0]) => pop.hitLufs + cueGainDb(c, pop, -16, -20);
    // loud speech by the first, quiet by the second
    const out = clearSpeech(placed, lib, {
      voiceLufs: -16,
      levelDb: -20,
      voicePeak: (t) => (t < 2000 ? hitAt(placed[0]) + 3 : hitAt(placed[1]) + 20),
    });
    expect(out[0].clearDb).toBeCloseTo(-(SPEECH_CLEARANCE_DB - 3), 6);
    expect(hitAt(out[0])).toBeCloseTo(hitAt(placed[0]) + 3 - SPEECH_CLEARANCE_DB, 6);
    expect(out[1].clearDb).toBeUndefined();
    expect(clearSpeech(placed, lib, { voiceLufs: -16, levelDb: -20, voicePeak: () => null })).toEqual(placed);
  });
});

describe("studio.yaml", () => {
  it("reads sfx: and sfx-level:, off by default", () => {
    expect(parseSfxConfig("name: x\n")).toEqual({ auto: false, levelDb: DEFAULT_LEVEL_DB });
    expect(parseSfxConfig("sfx: auto\nsfx-level: -22\n")).toEqual({ auto: true, levelDb: -22 });
    expect(parseSfxConfig("sfx: off\n").auto).toBe(false);
    expect(() => parseSfxConfig("sfx: loud\n")).toThrow(/auto or off/);
    expect(() => parseSfxConfig("sfx-level: quiet\n")).toThrow(/number/);
  });
});

describe("compile's sfx step", () => {
  const out = () => mkdtempSync(path.join(os.tmpdir(), "sfx-test-"));
  const base = (layers: { name: string; entries: LayerEntry[] }[]) => comp([{ name: "audio", entries: [] }, ...layers]);

  it("leaves a composition with no sounds asked for as it was", () => {
    const c = base([{ name: "type", entries: [typeEntry()] }]);
    const r = applySfx(c, {
      projectDir: out(),
      outDir: out(),
      config: { auto: false, levelDb: -20 },
      explicit: [],
      deck: [],
      toPublicPath: (p) => p,
    });
    expect(r.composition).toBe(c);
  });

  it("adds one mono audio entry on an sfx layer, and writes the bus and the cue table", () => {
    const dir = out();
    const r = applySfx(base([{ name: "type", entries: [typeEntry({ sfx: "auto" })] }]), {
      projectDir: dir,
      outDir: dir,
      config: { auto: true, levelDb: DEFAULT_LEVEL_DB },
      explicit: [{ startMs: 8000, sound: "riser" }],
      deck: [],
      toPublicPath: (p) => p,
    });
    const layer = r.composition.layers.at(-1)!;
    expect(layer.name).toBe("sfx");
    expect(layer.entries).toHaveLength(1);
    const p = layer.entries[0].props as { src: string; channels: number };
    expect(p.channels).toBe(1);
    expect(existsSync(p.src)).toBe(true);
    expect(readWav(p.src).samples.length).toBe(20 * SR);
    const table = JSON.parse(readFileSync(path.join(dir, "sfx", "cues.json"), "utf-8"));
    expect(table.cues.map((c: { sound: string }) => c.sound)).toContain("riser");
    // the riser ends on its word: its hit is the cue's time, a frame early
    const riser = table.cues.find((c: { sound: string }) => c.sound === "riser");
    expect(Math.abs(riser.hitMs - (8000 - 33))).toBeLessThanOrEqual(1);
  });

  it("names the library's sounds when a cue names one it lacks", () => {
    const dir = out();
    expect(() =>
      applySfx(base([]), {
        projectDir: dir,
        outDir: dir,
        config: { auto: false, levelDb: -20 },
        explicit: [{ startMs: 1000, sound: "kazoo" }],
        deck: [],
        toPublicPath: (p) => p,
      }),
    ).toThrow(/no sound named kazoo.*whoosh/);
  });
});

describe("sfx= on a cue, compiled", () => {
  const words = ["one", "two", "three"];
  const transcript: TranscriptCaption[] = words.map((text, i) => ({
    text,
    startMs: i * 1000,
    endMs: i * 1000 + 900,
    timestampMs: i * 1000,
    confidence: 0.99,
  }));
  const compile = (src: string) => {
    const t = resolve(parse(src), transcript);
    return flatten(t.phrases, t.videos, t.durationMs).actions;
  };

  it("rides on any verb without its parser seeing it", () => {
    const a = compile('VIDEO host.mp4\n\n**one** two three\n> [1]: type "ONE / TWO" style=front sfx=off\n');
    expect(a.find((x) => x.verb === "type")!.sfx).toBe("off");
    const b = compile('VIDEO host.mp4\n\n**one** two three\n> [1]: type "ONE / TWO" style=front sfx=whoosh\n');
    expect(b.find((x) => x.verb === "type")!.sfx).toBe("whoosh");
  });

  it("is an error for a sound the library lacks", () => {
    expect(() => compile('VIDEO host.mp4\n\n**one** two three\n> [1]: type "ONE" style=front sfx=kazoo\n')).toThrow(
      /sfx=kazoo: auto, off, or a library sound/,
    );
  });
});
