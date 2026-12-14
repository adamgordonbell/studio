// A real deck, built and captured: the one test that runs Slidev and a browser. It is what an upgrade of Slidev,
// Vue or Playwright is checked against: the build's dependency manifest, the capture's frame counts, the region
// record, the over layer, and two reference frames.
//
//   just test-deck          (not part of `just test`: it takes ~30 s and needs the browser)
//   just test-deck --update  rewrite the reference frames after a change you meant
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { clipsIn } from "../src/deck/clip";
import { buildDirFor, deckHashes, readDeckDeps } from "../src/deck/hash";
import { overFileFor, usesOver, usesRegions } from "../src/deck/over";
import { renderDeck, type DeckClick } from "../src/deck/render";
import type { RegionsFile } from "../src/regions/regions";

const FIXTURE = path.resolve(__dirname, "../fixtures/deck-capture");
const run = process.env.DECK_CAPTURE ? describe : describe.skip;
const rel = (f: string) => path.relative(path.resolve(__dirname, ".."), f);

/** Copy the fixture, so a test can edit it. */
function copyDeck(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deck-capture-"));
  fs.cpSync(FIXTURE, dir, { recursive: true, filter: (f) => path.basename(f) !== "node_modules" });
  return dir;
}

const frame = (video: string, n: number, out: string, alpha = false) => {
  execFileSync(
    "ffmpeg",
    ["-y", "-v", "error", ...(alpha ? ["-c:v", "libvpx-vp9"] : []), "-i", video].concat([
      "-vf",
      `select=eq(n\\,${n}),scale=480:-1`,
      "-frames:v",
      "1",
      out,
    ]),
  );
  return out;
};
/** How alike two pictures are, in dB over every channel (alpha included); Infinity when identical. */
const psnr = (a: string, b: string): number => {
  const r = spawnSync(
    "ffmpeg",
    ["-v", "info", "-i", a, "-i", b, "-lavfi", "[0:v]format=rgba[x];[1:v]format=rgba[y];[x][y]psnr", "-f", "null", "-"],
    {
      encoding: "utf-8",
    },
  );
  const m = /average:(inf|[\d.]+)/.exec(r.stderr);
  if (!m) throw new Error(`could not compare ${a} with ${b}:\n${r.stderr}`);
  return m[1] === "inf" ? Infinity : Number(m[1]);
};

run("deck capture (fixture)", () => {
  const clicks = JSON.parse(fs.readFileSync(path.join(FIXTURE, "clicks.json"), "utf-8")) as DeckClick[];
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "deck-out-"));
  const cacheDir = path.join(work, "cache");
  const entry = path.join(FIXTURE, "slides.md");
  const video = path.join(work, "deck.mp4");
  const lines: string[] = [];

  beforeAll(async () => {
    const log = console.log;
    console.log = (...a: unknown[]) => lines.push(a.join(" "));
    try {
      await renderDeck({ entry, clicks, out: video, cacheDir, durationMs: 6000 });
    } finally {
      console.log = log;
    }
  }, 180_000);

  it("the build says what each slide imports, and which add-on components are in it", () => {
    const build = buildDirFor(cacheDir, entry);
    const deps = readDeckDeps(build)!;
    expect(Object.fromEntries(Object.entries(deps.slides).map(([n, fs_]) => [n, fs_.map(rel)]))).toEqual({
      "1": ["deck/addon/components/Clip.vue"],
      "2": ["fixtures/deck-capture/components/Badge.vue", "fixtures/deck-capture/components/Inner.vue"],
      "3": ["deck/addon/components/Over.vue", "deck/addon/components/Region.vue"],
      "4": [],
    });
    expect(usesOver(entry, build)).toBe(true);
    expect(usesRegions(entry, build)).toBe(true);
    expect(deckHashes(entry, build).deps).toBe("build");
  });

  it("captures each click until the page settles, and holds", () => {
    const segs = lines.filter((l) => /^\d+\.\d\ds \d+:\d+ /.test(l)).map((l) => l.replace(/\s+/g, " "));
    // a state that changes nothing settles in two frames; a fade or a move runs its length; all settle inside 1 s
    expect(segs).toHaveLength(6);
    for (const s of segs) expect(s).not.toContain("to next click");
    const frames = segs.map((s) => Number(/ (\d+) frames of/.exec(s)![1]));
    expect(frames[0]).toBe(2); // slide 1, nothing moving
    expect(frames[4]).toBeGreaterThanOrEqual(9); // the region slides for .3 s
    expect(frames[4]).toBeLessThanOrEqual(12);
    const probe = (f: string) =>
      execFileSync(
        "ffprobe",
        ["-v", "error", "-count_packets", "-select_streams", "v"].concat([
          "-show_entries",
          "stream=nb_read_packets",
          "-of",
          "csv=p=0",
          f,
        ]),
        { encoding: "utf-8" },
      )
        .trim()
        .replace(/,$/, "");
    expect(probe(video)).toBe("180");
    expect(probe(overFileFor(video))).toBe("180");
  });

  it("records the region where the slide puts it, moving on the click", () => {
    const regions = JSON.parse(fs.readFileSync(video.replace(/\.mp4$/, ".regions.json"), "utf-8")) as RegionsFile;
    const at = (f: number) => [...regions.keys].reverse().find((k) => k.f <= f)!.regions;
    expect(at(89)).toEqual({}); // slide 2 has none, once slide 1 has faded out
    // slide 1's clip says which file it wants, though its src is bound, not written out
    expect(at(10)["clip-loop"]).toMatchObject({ src: "media/loop.mp4", loop: true });
    expect(clipsIn(regions)).toEqual([{ id: "clip-loop", src: "media/loop.mp4", loop: true }]);
    const before = at(119).host;
    const after = at(149).host;
    expect(before.x).toBeCloseTo(0.05, 2);
    expect(after.x).toBeCloseTo(0.5, 2);
    expect(before.w).toBeCloseTo(0.4, 2);
    expect(before.h).toBeCloseTo(0.6, 2);
  });

  it("a video that opens on a later slide arrives from the deck's first, not from the last slide its clicks reach", async () => {
    // the capture visits every slide to check the clicks fit; left on the last one (slide 3, the host's), the
    // video's first frames showed that slide leaving
    const late = path.join(work, "late.mp4");
    const log = console.log;
    console.log = () => undefined;
    try {
      await renderDeck({
        entry,
        clicks: [
          { atMs: 0, slide: 2, click: 0 },
          { atMs: 1000, slide: 3, click: 0 },
        ],
        out: late,
        cacheDir,
        cache: false,
        durationMs: 2000,
      });
    } finally {
      console.log = log;
    }
    const regions = JSON.parse(fs.readFileSync(late.replace(/\.mp4$/, ".regions.json"), "utf-8")) as RegionsFile;
    const before = regions.keys.filter((k) => k.f < 30).flatMap((k) => Object.keys(k.regions));
    expect(before).not.toContain("host");
    expect(regions.keys.some((k) => k.f >= 30 && "host" in k.regions)).toBe(true);
  }, 120_000);

  it("matches the reference frames", () => {
    const refs = path.join(FIXTURE, "reference");
    fs.mkdirSync(refs, { recursive: true });
    const shots: [string, string][] = [
      ["slide-2.png", frame(video, 80, path.join(work, "slide-2.png"))],
      ["slide-3-over.png", frame(overFileFor(video), 140, path.join(work, "slide-3-over.png"), true)],
    ];
    for (const [name, got] of shots) {
      const ref = path.join(refs, name);
      if (process.env.DECK_CAPTURE === "update" || !fs.existsSync(ref)) {
        fs.copyFileSync(got, ref);
        continue;
      }
      // the same picture, give or take the encoder: a moved element or a missing layer is far below this
      expect(psnr(got, ref), `${name} differs from fixtures/deck-capture/reference/${name}`).toBeGreaterThan(30);
    }
  });

  it("an edit to a component re-captures only the slides that import it", async () => {
    const dir = copyDeck();
    const copy = path.join(dir, "slides.md");
    const cache = path.join(work, "cache-edit");
    const out = path.join(work, "edit.mp4");
    const render = async () => {
      const got: string[] = [];
      const log = console.log;
      console.log = (...a: unknown[]) => got.push(a.join(" "));
      try {
        await renderDeck({ entry: copy, clicks, out, cacheDir: cache, durationMs: 6000 });
      } finally {
        console.log = log;
      }
      return /(\d+) cached, (\d+) rendered/.exec(got.join("\n"))!.slice(1, 3).map(Number);
    };
    expect(await render()).toEqual([0, 6]);
    expect(await render()).toEqual([6, 0]);
    // Inner is used by Badge, which slide 2 shows: the segments that show slide 2 or leave it
    fs.appendFileSync(path.join(dir, "components/Inner.vue"), "\n<!-- edited -->\n");
    expect(await render()).toEqual([4, 2]);
  }, 240_000);
});

// The clock alone on a bare page: two slide pages as Slidev lays them out, no build.
run("the virtual clock at a slide change", () => {
  it("stops the leaving slide's animations where they are; the slide transition and the new slide's run on", async () => {
    const { chromium } = await import("playwright");
    const { CLOCK } = await import("../src/deck/clock");
    const browser = await chromium.launch({ args: ["--disable-threaded-animation"] });
    try {
      const page = await browser.newPage();
      await page.setContent(`
        <style>
          @keyframes push { from { transform: scale(1) } to { transform: scale(1.5) } }
          @keyframes fade { from { opacity: 1 } to { opacity: 0 } }
          @keyframes pop { from { opacity: 0 } to { opacity: 1 } }
        </style>
        <div class="slidev-page" data-slidev-no="1" id="p1"><div id="push" style="animation: push 7s linear forwards">x</div></div>
        <div class="slidev-page" data-slidev-no="2" id="p2" style="display: none"><div id="pop">y</div></div>`);
      // the clock after the content, rather than as an init script, which setContent does not run
      await page.evaluate(CLOCK);
      interface Vt {
        advance(ms: number): Promise<void>;
        seek(): void;
        go(nav: unknown, s: number, c: number): Promise<void>;
      }
      const state = () =>
        page.evaluate(() => {
          const w = window as unknown as { __vt: { busy(): { anims: number } } };
          const t = (id: string) => Number(document.getElementById(id)?.getAnimations()[0]?.currentTime ?? -1);
          return { anims: w.__vt.busy().anims, push: t("push"), fade: t("p1"), pop: t("pop") };
        });
      await page.evaluate(async () => {
        const vt = (window as unknown as { __vt: Vt }).__vt;
        const nav = { go: () => undefined };
        await vt.go(nav, 1, 0);
        vt.seek();
        for (let i = 0; i < 30; i++) await vt.advance(1000 / 30);
        // the change to slide 2: slide 1 fades out over 0.5 s, slide 2's content pops in
        await vt.go(nav, 2, 0);
        document.getElementById("p1")!.style.animation = "fade .5s linear forwards";
        document.getElementById("p2")!.style.display = "block";
        document.getElementById("pop")!.style.animation = "pop .3s linear forwards";
        vt.seek();
      });
      const at = await state();
      expect(at.push).toBeCloseTo(1000, -1);
      await page.evaluate(async () => {
        const vt = (window as unknown as { __vt: Vt }).__vt;
        for (let i = 0; i < 16; i++) await vt.advance(1000 / 30);
      });
      const mid = await state();
      // the push stopped at the change; the fade and the pop ran on
      expect(mid.push).toBe(at.push);
      expect(mid.fade).toBeCloseTo(533, -1);
      expect(mid.pop).toBeCloseTo(533, -1);
      // and with them finished, the page is idle: the stopped push doesn't keep it busy
      expect(mid.anims).toBe(0);
    } finally {
      await browser.close();
    }
  });
});
