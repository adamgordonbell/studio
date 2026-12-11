import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "../src/compiler/parse";
import { resolve, type TranscriptCaption } from "../src/compiler/resolve";
import { materializeGraphics, planGraphic, type KitGraphic } from "../src/graphic/materialize";
import type { Action } from "../src/types/timeline";

const STAGES: KitGraphic = {
  id: "panel-stages",
  seconds: 12,
  beats: { source: 0.8, smoke: 4.6, gate: 8.2 },
  alpha: true,
};

describe("planGraphic", () => {
  it("measures each beat from the graphic's start, and takes its length from beat end", () => {
    const plan = planGraphic(
      {
        id: "panel-stages",
        startMs: 10_000,
        beats: [
          { name: "smoke", atMs: 13_250 },
          { name: "gate", atMs: 16_000 },
          { name: "end", atMs: 19_500 },
        ],
      },
      STAGES,
    );
    expect(plan).toEqual({ id: "panel-stages", seconds: 9.5, beats: { smoke: 3.25, gate: 6 } });
  });

  it("uses dur= when there's no beat end, else the kit's length", () => {
    expect(planGraphic({ id: "panel-stages", startMs: 0, durMs: 10_000, beats: [] }, STAGES).seconds).toBe(10);
    expect(planGraphic({ id: "panel-stages", startMs: 0, beats: [] }, STAGES).seconds).toBe(12);
  });

  it("clamps a beat fired just before the graphic (same word, early pad) to 0", () => {
    const plan = planGraphic({ id: "panel-stages", startMs: 1000, beats: [{ name: "source", atMs: 850 }] }, STAGES);
    expect(plan.beats.source).toBe(0);
  });

  it("refuses an unknown beat, a beat well before the graphic, a repeat, and dur= with beat end", () => {
    const g = (beats: { name: string; atMs: number }[], durMs?: number) => () =>
      planGraphic({ id: "panel-stages", startMs: 1000, durMs, beats }, STAGES);
    expect(g([{ name: "smok", atMs: 2000 }])).toThrow(/no beat "smok" \(has: source, smoke, gate, end\)/);
    expect(g([{ name: "smoke", atMs: 0 }])).toThrow(/before the graphic starts/);
    expect(
      g([
        { name: "smoke", atMs: 2000 },
        { name: "smoke", atMs: 3000 },
      ]),
    ).toThrow(/cued twice/);
    expect(g([{ name: "end", atMs: 9000 }], 5000)).toThrow(/not both/);
  });

  it("refuses a length that cuts off a beat, cued or the kit's default", () => {
    expect(() => planGraphic({ id: "panel-stages", startMs: 0, beats: [{ name: "end", atMs: 6000 }] }, STAGES)).toThrow(
      /beat gate at 8.20s is past its end \(6.00s\) \(kit default; cue it\)/,
    );
  });
});

// A fake kit: --list prints the graphics; a jobs file writes each output and logs the job.
function fakeKit(dir: string): string {
  const kit = path.join(dir, "kit");
  mkdirSync(path.join(kit, "scripts"), { recursive: true });
  mkdirSync(path.join(kit, "src"), { recursive: true });
  writeFileSync(path.join(kit, "src", "x.ts"), "// v1\n");
  const script = `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
const arg = process.argv[2]
if (arg === "--list") {
  console.log(JSON.stringify(${JSON.stringify([STAGES, { id: "end-card", seconds: 5, beats: {}, alpha: true }, { id: "code", seconds: 8, beats: { a: 1 }, alpha: false }])}))
} else {
  for (const j of JSON.parse(readFileSync(arg, "utf-8"))) {
    writeFileSync(j.out + (j.alpha ? ".webm" : ".mp4"), "")
    appendFileSync(new URL("../jobs.log", import.meta.url), JSON.stringify(j) + "\\n")
  }
}
`;
  writeFileSync(path.join(kit, "scripts", "render-graphic.mjs"), script);
  chmodSync(path.join(kit, "scripts", "render-graphic.mjs"), 0o755);
  return kit;
}

const WORDS = "Deploy to dev and run a smoke test then an approval and it works".split(" ");
const transcript: TranscriptCaption[] = WORDS.map((w, i) => ({
  text: ` ${w}`,
  startMs: 1000 + i * 500,
  endMs: 1000 + i * 500 + 400,
  timestampMs: 1000 + i * 500,
  confidence: 1,
}));

function compileScript(script: string, dir: string) {
  const ast = parse(script);
  const tl = resolve(ast, transcript);
  materializeGraphics({ phrases: tl.phrases, kit: ast.kit, projectDir: dir, outDir: path.join(dir, "out") });
  return tl.phrases.flatMap((p) => p.actions);
}

describe("materializeGraphics", () => {
  let dir: string;
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("renders a graphic with its word-timed beats and turns it into an overlay; drops the beats", () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "graphic-"));
    const kit = fakeKit(dir);
    const script = `VIDEO main main.mp4
KIT ${kit}

**Deploy** to dev and run a **smoke** test then an **approval** and **it** works
> [1]: graphic panel-stages pos=full
> [2]: beat smoke
> [3]: beat gate pad=0
> [4]: beat end pad=0
`;
    const actions = compileScript(script, dir);
    expect(actions.map((a) => a.verb)).toEqual(["overlay"]);
    const overlay = actions[0] as Extract<Action, { verb: "overlay" }>;
    expect(overlay.src).toMatch(/^out\/graphics\/panel-stages-[0-9a-f]{12}\.webm$/);
    // Words are 500ms apart from 1000ms. The graphic starts on "Deploy" (1000); smoke (4000) fires
    // 150ms early by default → 2.85s; gate on "approval" (6000, pad=0) → 5s; end on "it" (7000) → 6s.
    const job = JSON.parse(readFileSync(path.join(kit, "jobs.log"), "utf-8").trim()) as {
      props: { seconds: number; beats: Record<string, number> };
    };
    expect(job.props).toEqual({ seconds: 6, beats: { smoke: 2.85, gate: 5 } });
    expect(overlay.dur).toBe(6000);
    expect(existsSync(path.join(dir, overlay.src))).toBe(true);

    // Same script again: cached, no second render
    compileScript(script, dir);
    expect(readFileSync(path.join(kit, "jobs.log"), "utf-8").trim().split("\n")).toHaveLength(1);

    // A kit change re-renders
    writeFileSync(path.join(kit, "src", "x.ts"), "// v2\n");
    compileScript(script, dir);
    expect(readFileSync(path.join(kit, "jobs.log"), "utf-8").trim().split("\n")).toHaveLength(2);
  });

  it("keys a component's graphics by the kit's contents, not where the kit is: a moved kit renders nothing again", () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "graphic-"));
    const kit = fakeKit(dir);
    // a kit that names each graphic's component: the key is its import closure, not the whole kit
    writeFileSync(
      path.join(kit, "src", "components.ts"),
      'import { Panel } from "./panel";\nexport const components = { panel: { component: Panel } };\n',
    );
    writeFileSync(path.join(kit, "src", "panel.ts"), 'import "./x";\nexport const Panel = 1;\n');
    const listed = { ...STAGES, component: "panel", props: { title: "stages" } };
    const runner = path.join(kit, "scripts", "render-graphic.mjs");
    writeFileSync(
      runner,
      readFileSync(runner, "utf-8").replace(
        /console\.log\(JSON\.stringify\(\[.*\]\)\)/,
        `console.log(${JSON.stringify(JSON.stringify([listed]))})`,
      ),
    );
    const script = (k: string) => `VIDEO main main.mp4
KIT ${k}

**Deploy** to dev and run a **smoke** test then an **approval** and **it** works
> [1]: graphic panel-stages pos=full
> [2]: beat smoke
> [3]: beat gate pad=0
> [4]: beat end pad=0
`;
    const src = (a: Action[]) => (a[0] as Extract<Action, { verb: "overlay" }>).src;
    const before = src(compileScript(script(kit), dir));

    const moved = path.join(dir, "elsewhere", "kit");
    mkdirSync(path.dirname(moved), { recursive: true });
    renameSync(kit, moved);
    expect(src(compileScript(script(moved), dir))).toBe(before);
    expect(readFileSync(path.join(moved, "jobs.log"), "utf-8").trim().split("\n")).toHaveLength(1);

    // the component's own source still counts
    writeFileSync(path.join(moved, "src", "panel.ts"), 'import "./x";\nexport const Panel = 2;\n');
    expect(src(compileScript(script(moved), dir))).not.toBe(before);
  });

  it("as=shot renders an opaque mp4 shot", () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "graphic-"));
    const kit = fakeKit(dir);
    const actions = compileScript(
      `VIDEO main main.mp4
KIT ${kit}

**Deploy** to dev and run a **smoke** test then an approval and it works
> [1]: graphic code as=shot dur=3
> [2]: beat a
`,
      dir,
    );
    const shot = actions[0] as Extract<Action, { verb: "shot" }>;
    expect(shot.verb).toBe("shot");
    expect(shot.src).toMatch(/^out\/graphics\/code-[0-9a-f]{12}\.mp4$/);
    expect(shot.dur).toBe(3000);
  });

  it("needs a KIT header, and a graphic above every beat", () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "graphic-"));
    expect(() =>
      compileScript(
        `VIDEO main main.mp4

**Deploy** to dev and run a smoke test then an approval and it works
> [1]: graphic panel-stages
`,
        dir,
      ),
    ).toThrow(/need a kit/);
    expect(() =>
      compileScript(
        `VIDEO main main.mp4

**Deploy** to dev and run a smoke test then an approval and it works
> [1]: beat smoke
`,
        dir,
      ),
    ).toThrow(/no graphic above it/);
  });

  it("names the kit's graphics when the id is wrong", () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "graphic-"));
    const kit = fakeKit(dir);
    expect(() =>
      compileScript(
        `VIDEO main main.mp4
KIT ${kit}

**Deploy** to dev and run a smoke test then an approval and it works
> [1]: graphic panel-stage
`,
        dir,
      ),
    ).toThrow(/not in the kit \(panel-stages, end-card, code\)/);
  });
});
