/**
 * The native preview's draw list across recompiles (src/render/preview-list.ts): after any sequence of edits, the
 * list kept up to date by evaluating only the changed frames is the list a full evaluation gives, frame for frame.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Built } from "../src/changed";
import { sourcesIn } from "../src/compositor/evaluate";
import type { Sources } from "../src/compositor/types";
import { changedFrames, PreviewList } from "../src/render/preview-list";
import type { Composition } from "../src/types/composition";

const dir = mkdtempSync(path.join(os.tmpdir(), "preview-list-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

type Entry = Composition["layers"][number]["entries"][number];

/** The morph example's swap (a deck, deck clips, shots, a PiP in a region), with its video split into segments
 *  and captions added, so edits can reach every kind of layer. */
function base(): Composition {
  const c = JSON.parse(
    readFileSync(path.join(__dirname, "..", "examples", "morph", "lock", "swap.composition.json"), "utf-8"),
  ) as Composition;
  const video = c.layers.find((l) => l.name === "video")!;
  const deck = video.entries[1];
  const seg = (startMs: number, endMs: number, props: Record<string, unknown> = {}): Entry => ({
    ...deck,
    startMs,
    endMs,
    props: { ...deck.props, sourceStartMs: startMs, ...props },
  });
  video.entries = [
    video.entries[0],
    seg(0, 9000),
    seg(9000, 15000, { camera: { preset: "slowZoom", amount: 0.06 } }),
    seg(15000, 24000),
    seg(24000, 33066),
  ];
  const words = "the deck is the frame and the camera lives in the script so a cue moves one thing".split(" ");
  const pages = [];
  for (let i = 0; i < words.length; i += 3) {
    const tokens = words.slice(i, i + 3).map((text, j) => {
      const startMs = 500 + (i + j) * 1800;
      return { text, startMs, endMs: startMs + 1500 };
    });
    pages.push({
      tokens,
      text: tokens.map((t) => t.text).join(" "),
      startMs: tokens[0].startMs,
      endMs: tokens.at(-1)!.endMs,
      longestWordText: tokens.map((t) => t.text).sort((a, b) => b.length - a.length)[0],
    });
  }
  c.layers.push({
    name: "captions",
    zIndex: 10,
    entries: [{ startMs: 500, endMs: 32000, component: "caption", props: { style: "tiktok", pages } }],
  });
  return c;
}

/** Every source the composition names, 1080p at 30 fps (evaluate needs only sizes and rates). */
function sourcesFor(...cs: Composition[]): Sources {
  const out: Sources = {};
  for (const c of cs)
    for (const s of sourcesIn(c).video) out[s] = { width: 1920, height: 1080, fps: 30, frames: 30000 };
  out["shot.png"] = { width: 1600, height: 900, fps: 0, still: true };
  return out;
}

const built = (composition: Composition): Built => ({ composition: structuredClone(composition), decks: {} });
const layer = (c: Composition, name: string) => c.layers.find((l) => l.name === name)!;

/** Edits a compile could make, each on the composition before it. */
const edits: [string, (c: Composition) => void][] = [
  ["a shot's zoom", (c) => Object.assign(layer(c, "shot").entries[0].props, { zoom: 1.3 })],
  [
    "a camera move on one video segment",
    (c) => Object.assign(layer(c, "video").entries[3].props, { camera: { preset: "slowZoom", amount: 0.1 } }),
  ],
  [
    "a cut between two video segments moved",
    (c) => {
      const v = layer(c, "video").entries;
      v[2].endMs = 16000;
      v[3].startMs = 16000;
      v[3].props = { ...v[3].props, sourceStartMs: 16000 };
    },
  ],
  [
    "a fade switch into a segment (a new run)",
    (c) => Object.assign(layer(c, "video").entries[4].props, { enter: { type: "fade", durationMs: 400 } }),
  ],
  [
    "a split layout on a segment",
    (c) => Object.assign(layer(c, "video").entries[2].props, { layout: { side: "left", widthFrac: 0.5 } }),
  ],
  [
    "a shot inserted before the others (every later index moves)",
    (c) => {
      const s = layer(c, "shot").entries;
      s.unshift({ ...structuredClone(s[0]), startMs: 12000, endMs: 15500 });
    },
  ],
  ["a deck clip removed", (c) => layer(c, "deck-clip").entries.splice(1, 1)],
  [
    "one caption word changed",
    (c) => {
      const page = (layer(c, "captions").entries[0].props as { pages: { tokens: { text: string }[] }[] }).pages[2];
      page.tokens[1].text = "slides";
    },
  ],
  [
    "a caption page split in two (later pages move up an index)",
    (c) => {
      const pages = (layer(c, "captions").entries[0].props as { pages: Record<string, unknown>[] }).pages;
      const p = pages[1] as { tokens: { startMs: number }[]; startMs: number };
      const second = { ...structuredClone(p), tokens: p.tokens.slice(2), startMs: p.tokens[2].startMs };
      pages.splice(1, 1, { ...structuredClone(p), tokens: p.tokens.slice(0, 2) }, second);
    },
  ],
  [
    "a word retimed at the start of a page (the page before ends with it)",
    (c) => {
      const pages = (
        layer(c, "captions").entries[0].props as { pages: { tokens: { startMs: number }[]; startMs: number }[] }
      ).pages;
      pages[5].startMs += 200;
      pages[5].tokens[0].startMs += 200;
    },
  ],
  ["the PiP's second piece starts later", (c) => (layer(c, "pip-region").entries[1].startMs = 30400)],
  [
    "a push switch",
    (c) => Object.assign(layer(c, "video").entries[3].props, { enter: { type: "push", durationMs: 600, dir: "left" } }),
  ],
  [
    "a screenshot card and a mark drawn on it",
    (c) =>
      c.layers.push({
        name: "screenshot",
        zIndex: 6.4,
        entries: [
          {
            startMs: 10000,
            endMs: 18000,
            component: "screenshot",
            props: { src: "shot.png", id: "s", tilt: -2, dim: 0.3 },
          },
          {
            startMs: 12000,
            endMs: 18000,
            component: "mark",
            props: {
              kind: "circle",
              on: "s",
              target: [0.2, 0.3, 0.3, 0.1],
              card: { startMs: 10000, endMs: 18000, props: { src: "shot.png", id: "s", tilt: -2, dim: 0.3 } },
            },
          },
        ],
      }),
  ],
  [
    "the card turned the other way",
    (c) => {
      const [card, mark] = layer(c, "screenshot").entries;
      Object.assign(card.props, { tilt: 3 });
      Object.assign((mark.props as { card: { props: object } }).card.props, { tilt: 3 });
    },
  ],
  [
    "the mark moved to another word",
    (c) => Object.assign(layer(c, "screenshot").entries[1].props, { target: [0.5, 0.6, 0.2, 0.08] }),
  ],
  ["nothing", () => undefined],
  ["the theme", (c) => (c.theme = { ...c.theme, bg: "#202020" })],
  [
    "a caption word after a full rebuild",
    (c) => {
      const page = (layer(c, "captions").entries[0].props as { pages: { tokens: { text: string }[] }[] }).pages[4];
      page.tokens[0].text = "cue";
    },
  ],
];

describe("the preview's draw list, rebuilt incrementally", () => {
  it("equals a full evaluation after each of a sequence of edits", () => {
    let c = base();
    const sources = sourcesFor(c);
    const incremental = new PreviewList(path.join(dir, "inc.drawlist.jsonl"), dir, sources);
    incremental.update(built(c));
    const kinds: string[] = [];
    for (const [what, edit] of edits) {
      c = structuredClone(c);
      edit(c);
      const u = incremental.update(built(c));
      kinds.push(`${what}: ${u.kind}`);
      if (process.env.PREVIEW_LIST_VERBOSE) console.log(what, u.kind, u.evaluated, u.changed);
      const full = new PreviewList(path.join(dir, "full.drawlist.jsonl"), dir, sources);
      full.update(built(c));
      const a = incremental.frames();
      const b = full.frames();
      expect(a.length, what).toBe(b.length);
      const wrong = a.flatMap((line, f) => (line === b[f] ? [] : [f]));
      expect(wrong, `${what}: frames that differ from a full evaluation`).toEqual([]);
      if (u.kind === "patch") expect(u.evaluated, `${what}: evaluated only part`).toBeLessThan(b.length);
      // the file on disk is the whole list too
      const onDisk = readFileSync(incremental.file, "utf-8").trimEnd().split("\n").slice(1);
      expect(onDisk.join("\n") === b.join("\n"), `${what}: the list on disk`).toBe(true);
    }
    expect(kinds).toContain("nothing: same");
    expect(kinds).toContain("the theme: full");
    expect(kinds.filter((k) => k.endsWith(": patch")).length).toBeGreaterThanOrEqual(9);
  }, 60_000);

  it("writes a patch of only the changed frames, against the gen the window shows", () => {
    const c = base();
    const sources = sourcesFor(c);
    const list = new PreviewList(path.join(dir, "p.drawlist.jsonl"), dir, sources);
    list.update(built(c));
    const d = structuredClone(c);
    Object.assign(layer(d, "shot").entries[1].props, { zoom: 1.5 });
    const u = list.update(built(d));
    expect(u.kind).toBe("patch");
    const lines = readFileSync(list.patchFile, "utf-8").trimEnd().split("\n");
    const { base: from, gen } = (JSON.parse(lines[0]) as { patch: { base: number; gen: number } }).patch;
    expect(gen).toBe(from + 1);
    expect(lines.length - 1).toBe(u.changed);
    const frames = lines.slice(1).map((l) => (JSON.parse(l) as { frame: number }).frame);
    // the shot runs 21.92–27.92 s
    expect(Math.min(...frames)).toBeGreaterThanOrEqual(Math.floor(21.92 * 30));
    expect(Math.max(...frames)).toBeLessThanOrEqual(Math.ceil(27.92 * 30));
    expect((JSON.parse(readFileSync(list.file, "utf-8").split("\n")[0]) as { gen: number }).gen).toBe(gen);
  });

  it("evaluates everything when the settings outside the layers change", () => {
    const c = base();
    const d = structuredClone(c);
    d.width = 1280;
    expect(changedFrames(built(c), built(d)).full).toBeDefined();
    const e = structuredClone(c);
    e.layers.reverse();
    expect(changedFrames(built(c), built(e)).full).toBeDefined();
  });
});
