import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

// src/tools/helpers/deck-layout.py on a made-up compile: a 4 s deck track with one box in the caption lane and one inside
// the head's hole, drawn with ffmpeg so the test needs no deck capture.
const ROOT = path.resolve(__dirname, "..");
const PY = path.join(ROOT, ".venv/bin/python");

function fakeCompile(
  captionsOn: boolean,
  capRegion?: { x: number; y: number; w: number; h: number },
  hostRadius: string | number = 0,
): string {
  const out = mkdtempSync(path.join(tmpdir(), "deck-layout-"));
  const deck = path.join(out, "deck-deck");
  mkdirSync(deck);
  execFileSync("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i", "color=c=0x1e1b2e:s=1080x1920:d=4:r=30"],
    ...["-vf", "drawbox=x=200:y=1500:w=400:h=60:color=white:t=fill,drawbox=x=720:y=300:w=160:h=100:color=white:t=fill"],
    ...["-pix_fmt", "yuv420p", path.join(deck, "deck.mp4")],
  ]);
  writeFileSync(path.join(deck, "clicks.json"), JSON.stringify([{ atMs: 0, slide: 1, click: 0 }]));
  writeFileSync(
    path.join(deck, "deck.regions.json"),
    JSON.stringify({
      fps: 30,
      keys: [
        {
          f: 0,
          regions: {
            host: { x: 0.6, y: 0.1, w: 0.3, h: 0.2, r: hostRadius, o: 1 },
            ...(capRegion ? { captions: { ...capRegion, r: 0, o: 1 } } : {}),
          },
        },
      ],
    }),
  );
  const layers = [
    { name: "video", entries: [{ startMs: 0, endMs: 4000, props: { src: path.join(deck, "deck.mp4") } }] },
    {
      name: "captions",
      entries: captionsOn
        ? [{ startMs: 0, endMs: 4000, props: { y: 83, ...(capRegion ? { pos: "region:captions" } : {}) } }]
        : [],
    },
  ];
  writeFileSync(
    path.join(out, "composition.json"),
    JSON.stringify({ width: 1080, height: 1920, durationMs: 4000, layers }),
  );
  return out;
}

const run = (out: string) =>
  (
    JSON.parse(
      execFileSync(PY, [path.join(ROOT, "src/tools/helpers/deck-layout.py"), out, "--json"], { encoding: "utf-8" }),
    ) as {
      findings: { kind: string; hole?: string; box: number[] }[];
    }
  ).findings;

describe.skipIf(!existsSync(PY))("deck-layout", () => {
  it("finds a box in the caption lane and a box under the head's hole", () => {
    const found = run(fakeCompile(true));
    expect(found.map((f) => f.kind).sort()).toEqual(["hole", "lane"]);
    const lane = found.find((f) => f.kind === "lane")!;
    expect(lane.box[1]).toBeGreaterThan(0.75); // the box's top, 1500/1920 = 78%
    expect(found.find((f) => f.kind === "hole")!.hole).toBe("host");
  });

  it("leaves the lane alone while captions are off", () => {
    expect(run(fakeCompile(false)).map((f) => f.kind)).toEqual(["hole"]);
  });

  it("checks the captions' region when a slide places them, not y=", () => {
    // over the box at 1500 px: found; at the top of the frame, clear of the box: not, and not called a hole either
    expect(
      run(fakeCompile(true, { x: 0.1, y: 0.75, w: 0.5, h: 0.1 }))
        .map((f) => f.kind)
        .sort(),
    ).toEqual(["hole", "lane"]);
    expect(run(fakeCompile(true, { x: 0.05, y: 0.02, w: 0.5, h: 0.06 })).map((f) => f.kind)).toEqual(["hole"]);
  });

  it("still finds content in the middle of a round hole", () => {
    expect(run(fakeCompile(false, undefined, "50%")).map((f) => f.kind)).toEqual(["hole"]);
  });

  it("names type under 1.5% of the frame's height, once per slide, and none inside a hole", () => {
    const out = fakeCompile(false);
    const run_ = (px: number, x: number, y: number) => ({ text: `t${px}`, px, x, y, w: 0.1, h: 0.02 });
    writeFileSync(
      path.join(out, "deck-deck", "deck.text.json"),
      JSON.stringify({
        width: 1080,
        height: 1920,
        // 26 px in the open, 20 px inside the host hole (x 0.6-0.9, y 0.1-0.3), 40 px fine
        states: [{ slide: 1, click: 0, runs: [run_(26, 0.1, 0.5), run_(20, 0.7, 0.15), run_(40, 0.1, 0.6)] }],
      }),
    );
    const type = run(out).filter((f) => f.kind === "type") as unknown as { px: number; runs: number }[];
    expect(type).toEqual([expect.objectContaining({ px: 26, runs: 1 })]);
  });
});
