import { describe, it, expect } from "vitest";
import { concatList, planSegments, segmentKey, segmentKeyBase, type Seg } from "../src/deck/render";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deckHashes, deckRenderState, sameDeckRender, type DeckHashes } from "../src/deck/hash";

const click = (atMs: number, slide: number, click = 0) => ({ atMs, slide, click });

describe("deck render: segments", () => {
  it("one segment per click, from its frame to the next click's (or the end)", () => {
    const { segs, warnings } = planSegments([click(0, 1), click(1000, 2), click(2500, 2, 1)], 30, 120);
    expect(segs.map((s) => [s.click.slide, s.click.click, s.cap])).toEqual([
      [1, 0, 30],
      [2, 0, 45],
      [2, 1, 45],
    ]);
    expect(warnings).toEqual([]);
  });

  it("two clicks in one frame: the first shrinks to nothing, the rest keep their place", () => {
    const { segs } = planSegments([click(0, 1), click(1000, 2), click(1010, 3), click(2000, 4)], 30, 90);
    expect(segs.map((s) => [s.click.slide, s.cap])).toEqual([
      [1, 30],
      [3, 30],
      [4, 30],
    ]);
  });

  it("a click earlier than the one before it is tiled from the cursor and warned about", () => {
    // click 2 at 2 s is followed by click 3 at 1 s: click 2's segment ends where click 3 "starts"
    // (clamped to the cursor, 60), so it gets no frames, and click 3 fills 60–90 in its place
    const { segs, warnings } = planSegments([click(0, 1), click(2000, 2), click(1000, 3)], 30, 90);
    expect(segs.map((s) => [s.click.slide, s.cap])).toEqual([
      [1, 60],
      [3, 30],
    ]);
    expect(warnings).toEqual(["click 3:0 at 1000 ms is earlier than the click before it"]);
  });

  it("rounds click times to frames", () => {
    const { segs } = planSegments([click(0, 1), click(1016, 2)], 30, 60); // 30.48 → 30
    expect(segs[0].cap).toBe(30);
    const { segs: s2 } = planSegments([click(0, 1), click(1017, 2)], 30, 60); // 30.51 → 31
    expect(s2[0].cap).toBe(31);
  });
});

describe("deck render: segment cache keys", () => {
  const hashes: DeckHashes = { global: "G", slides: ["s1", "s2", "s3"] };
  const base = segmentKeyBase(hashes, 1920, 1080, "", 30);
  const settled = (segs: Seg[]) => segs.map((s) => ({ ...s, settled: true, frames: ["f"] }));

  it("depends on the render settings", () => {
    expect(segmentKeyBase(hashes, 1920, 1080, "", 30)).toBe(base);
    expect(segmentKeyBase(hashes, 1280, 720, "", 30)).not.toBe(base);
    expect(segmentKeyBase(hashes, 1920, 1080, "nocap", 30)).not.toBe(base);
    expect(segmentKeyBase({ ...hashes, global: "H" }, 1920, 1080, "", 30)).not.toBe(base);
  });

  it("the first segment's key starts from 'start'; later ones from the previous state", () => {
    const segs = settled(planSegments([click(0, 1), click(1000, 2)], 30, 60).segs);
    const k0 = segmentKey(base, segs, 0, hashes);
    const k1 = segmentKey(base, segs, 1, hashes);
    expect(k0).toMatch(/^[0-9a-f]{20}$/);
    expect(k0).not.toBe(k1);
    // the same transition in another deck run keys the same
    const again = settled(planSegments([click(0, 1), click(1000, 2)], 30, 60).segs);
    expect(segmentKey(base, again, 1, hashes)).toBe(k1);
  });

  it("editing a slide changes only the keys of segments that show it or leave it", () => {
    const segs = settled(planSegments([click(0, 1), click(1000, 2), click(2000, 3)], 30, 90).segs);
    const keys = segs.map((_, i) => segmentKey(base, segs, i, hashes));
    const edited: DeckHashes = { global: "G", slides: ["s1", "s2x", "s3"] };
    const keys2 = segs.map((_, i) => segmentKey(base, segs, i, edited));
    expect(keys2[0]).toBe(keys[0]); // slide 1 → untouched
    expect(keys2[1]).not.toBe(keys[1]); // enters slide 2
    expect(keys2[2]).not.toBe(keys[2]); // leaves slide 2
  });

  it("a segment cut short mid-motion chains the next key through its own key and length", () => {
    const { segs } = planSegments([click(0, 1), click(1000, 2), click(2000, 3)], 30, 90);
    segs[0].key = "k0";
    segs[0].frames = ["a", "b", "c"];
    segs[0].settled = true;
    segs[1].key = "k1";
    segs[1].frames = Array.from({ length: 30 }, (_, i) => `f${i}`);
    segs[1].settled = false; // ran to the next click
    const k2 = segmentKey(base, segs, 2, hashes);
    segs[1].frames = segs[1].frames.slice(0, 20); // the same segment, cut shorter
    expect(segmentKey(base, segs, 2, hashes)).not.toBe(k2);
    segs[1].frames = Array.from({ length: 30 }, (_, i) => `f${i}`);
    segs[1].settled = true; // went idle: the next segment starts settled, whatever came before
    const kSettled = segmentKey(base, segs, 2, hashes);
    expect(kSettled).not.toBe(k2);
    segs[1].key = "other";
    expect(segmentKey(base, segs, 2, hashes)).toBe(kSettled);
  });

  it("without deck hashes (a served --url deck) keys still form", () => {
    const segs = settled(planSegments([click(0, 1), click(1000, 2)], 30, 60).segs);
    expect(segmentKey(segmentKeyBase(undefined, 1920, 1080, "", 30), segs, 1)).toMatch(/^[0-9a-f]{20}$/);
  });
});

describe("deck render: concat list", () => {
  it("holds a segment's last frame to the end of its gap and repeats the final frame", () => {
    const segs: Seg[] = [
      { click: click(0, 1), cap: 30, frames: ["/f/0.jpg", "/f/1.jpg"] }, // went idle after 2 frames
      { click: click(1000, 2), cap: 30, frames: ["/g/0.jpg"] },
    ];
    expect(concatList(segs, 30)).toBe(
      [
        "ffconcat version 1.0",
        "file '/f/0.jpg'",
        "duration 0.033333",
        "file '/f/1.jpg'",
        `duration ${(29 / 30).toFixed(6)}`,
        "file '/g/0.jpg'",
        "duration 1.000000",
        "file '/g/0.jpg'",
        "",
      ].join("\n"),
    );
  });
});

describe("deck hashes", () => {
  const deck = (files: Record<string, string>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deck-hash-"));
    for (const [f, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      fs.writeFileSync(path.join(dir, f), body);
    }
    return deckHashes(path.join(dir, "slides.md"));
  };
  const files = {
    "slides.md": "# One\n\n<Card />\n\n---\n\n# Two\n\n<plain />\n\n---\n\n# Three\n\n<b>no component</b>\n",
    "components/Card.vue": "<template><Inner /></template>",
    "components/Inner.vue": "<template><b>in</b></template>",
    "components/Plain.vue": "<template><i>plain</i></template>",
  };

  it("a component edit changes only the slides that use it, through the components between", () => {
    const a = deck(files);
    const b = deck({ ...files, "components/Inner.vue": "<template><b>changed</b></template>" });
    expect(b.global).toBe(a.global);
    expect(b.slides[0]).not.toBe(a.slides[0]);
    expect(b.slides[1]).toBe(a.slides[1]);
    // a kebab-case tag names its component too
    const c = deck({ ...files, "components/Plain.vue": "<template><i>changed</i></template>" });
    expect(c.slides.map((h, i) => h === a.slides[i])).toEqual([true, false, true]);
  });

  it("another deck's markdown in the folder changes nothing; a stylesheet changes everything", () => {
    const a = deck(files);
    expect(deck({ ...files, "other.md": "# Another deck" })).toEqual(a);
    expect(deck({ ...files, "style.css": "b { color: red; }" }).global).not.toBe(a.global);
  });

  it("a slide that picks its component at run time depends on every component", () => {
    const dyn = { ...files, "slides.md": files["slides.md"] + '\n---\n\n# Four\n\n<component :is="which" />\n' };
    const a = deck(dyn);
    const b = deck({ ...dyn, "components/Plain.vue": "<template><i>changed</i></template>" });
    expect(b.slides.map((h, i) => h === a.slides[i])).toEqual([true, false, true, false]);
  });

  it("the whole-video state changes with the clicks and with any slide", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deck-state-"));
    const entry = path.join(dir, "slides.md");
    fs.writeFileSync(entry, "# One\n\n---\n\n# Two\n");
    const o = { clicks: [{ atMs: 0, slide: 1, click: 0 }], durationMs: 1000, width: 1920, height: 1080 };
    const a = deckRenderState(entry, o);
    expect(sameDeckRender(deckRenderState(entry, o), a)).toBe(true);
    expect(sameDeckRender(deckRenderState(entry, { ...o, durationMs: 2000 }), a)).toBe(false);
    fs.writeFileSync(entry, "# One\n\n---\n\n# Two, edited\n");
    const b = deckRenderState(entry, o);
    expect(sameDeckRender(b, a)).toBe(false);
    expect(b.clicks).toBe(a.clicks);
  });
});
