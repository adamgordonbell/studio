// Check the draw list against Remotion on frames of real compositions, variant by variant.
//
//   ~/sandbox/studio-next/heavy.sh node_modules/.bin/tsx renderer/tools/compositor-eval.ts renderer/tools/compositor-eval-plan.json
//        [--out ~/sandbox/studio-next/eval] [--projects ~/para/projects] [--only <text in comp or variant>]
//        [--no-stills] [--no-validate] [--rebundle] [--redo]
//
// The plan names frames of lock compositions (<project>/<script>) and what each one shows. For every composition
// in it this:
//   1. makes a public dir of symlinks to the project's folders under <out>/public/<project> (nothing is ever
//      written into the project: Remotion only reads through the links);
//   2. writes the composition as props, without its caption layers (the crude compositor cannot draw text, so the
//      Remotion frame it is compared with has none either); a frame marked "captions": true is also rendered with
//      them, into <out>/ref-captions/, for whoever draws captions to compare against;
//   3. renders the frames with Remotion's renderStill from a bundle of this worktree's renderer (Studio's still
//      path, src/remotion-server.ts), as <out>/ref/<project>-<script>/element-<frame>.png;
//   4. dumps those frames' draw lists (captions included) to <out>/validate-drawlists/<project>-<script>.jsonl;
//   5. composites them with renderer/tools/compositor-validate.py and collects SSIM/PSNR into <out>/results.json and
//      <out>/results.md.
// Stills that exist are kept (--redo renders them again); the bundle is rebuilt only with --rebundle.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { renderStill, selectComposition } from "@remotion/renderer";
import type { Composition } from "../../src/types/composition";
import { drawListHeader, evaluateFrame, FPS, sourcesIn } from "../../src/compositor/evaluate";
import { probeSources } from "../../src/compositor/probe";
import type { Sources } from "../../src/compositor/types";

interface PlanFrame {
  comp: string;
  frame: number;
  variant: string;
  /** something on screen is moving (motion blur, a fade in progress): the 0.98 bar is for the others */
  moving?: boolean;
  /** also render the frame with its captions */
  captions?: boolean;
  /**
   * "parity": compare with the harness's reference of the frame (renderer/tools/native-parity.ts refs, under
   * <parity>/<project>/<script>/ref) instead of rendering a still. Those have their captions in, so a frame
   * with a caption on it scores lower than the picture deserves.
   */
  ref?: "parity";
  note?: string;
}

const flag = (name: string): boolean => process.argv.includes(`--${name}`);
function arg(name: string, dflt: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : dflt;
}

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const out = path.resolve(arg("out", path.join(os.homedir(), "sandbox/studio-next/eval")));
const projects = path.resolve(arg("projects", path.join(os.homedir(), "para/projects")));
const parity = path.resolve(arg("parity", path.join(os.homedir(), "sandbox/studio-next/parity")));
const only = arg("only", "");
const plan = (JSON.parse(readFileSync(process.argv[2], "utf-8")) as { frames: PlanFrame[] }).frames.filter(
  (f) => !only || f.comp.includes(only) || f.variant.includes(only),
);

function ensureBundle(): string {
  const dir = path.join(out, "bundle");
  if (flag("rebundle")) rmSync(dir, { recursive: true, force: true });
  if (!existsSync(path.join(dir, "index.html"))) {
    const empty = path.join(out, "bundle-empty-public");
    mkdirSync(empty, { recursive: true });
    console.error("bundling the renderer…");
    execFileSync(
      "node_modules/.bin/remotion",
      ["bundle", "src/renderer/index.ts", `--out-dir=${dir}`, `--public-dir=${empty}`],
      { cwd: root, stdio: ["ignore", "ignore", "inherit"] },
    );
    rmSync(path.join(dir, "public"), { recursive: true, force: true });
    rmSync(path.join(out, "serve"), { recursive: true, force: true });
  }
  return dir;
}

/** <out>/public/<project>: a link for each top-level folder the composition's files are in. */
function publicDir(project: string, srcs: string[]): string {
  const dir = path.join(out, "public", project);
  mkdirSync(dir, { recursive: true });
  for (const top of new Set(srcs.map((s) => s.split("/")[0]))) {
    const link = path.join(dir, top);
    if (!existsSync(link)) symlinkSync(path.join(projects, project, top), link);
  }
  return dir;
}

/** The bundle with `public` linked to this project's files (an APFS clone: no bytes copied). */
function serveDir(bundle: string, project: string, pub: string): string {
  const dir = path.join(out, "serve", project);
  if (!existsSync(path.join(dir, "index.html"))) {
    mkdirSync(path.dirname(dir), { recursive: true });
    rmSync(dir, { recursive: true, force: true });
    execFileSync("cp", ["-Rc", bundle, dir]);
    symlinkSync(pub, path.join(dir, "public"));
  }
  return dir;
}

interface Result extends PlanFrame {
  ops?: string;
  ssim?: number | null;
  psnr?: number | null;
  meanAbsDiff?: number;
}

async function main(): Promise<void> {
  mkdirSync(out, { recursive: true });
  const byComp = new Map<string, PlanFrame[]>();
  for (const f of plan) {
    const key = f.ref ? `${f.comp}@${f.ref}` : f.comp;
    byComp.set(key, [...(byComp.get(key) ?? []), f]);
  }
  const bundle = flag("no-stills") ? "" : ensureBundle();
  const resultsFile = path.join(out, "results.json");
  const results: Record<string, Result> = existsSync(resultsFile)
    ? (JSON.parse(readFileSync(resultsFile, "utf-8")) as Record<string, Result>)
    : {};

  for (const [key, frames] of byComp) {
    const comp = frames[0].comp;
    try {
      await one(comp, frames, key.endsWith("@parity"));
    } catch (e) {
      console.error(`${comp} failed: ${(e as Error).stack ?? String(e)}`);
    }
  }

  async function one(comp: string, frames: PlanFrame[], fromParity: boolean): Promise<void> {
    const [project, script] = comp.split("/");
    const base = `${project}-${script}`;
    const name = `${base}${fromParity ? "-parity" : ""}`;
    const refName = (n: number): string => (fromParity ? `f${String(n).padStart(5, "0")}.png` : `element-${n}.png`);
    const composition = JSON.parse(
      readFileSync(path.join(projects, project, "lock", `${script}.composition.json`), "utf-8"),
    ) as Composition;
    const srcs = sourcesIn(composition);
    const pub = publicDir(project, [...srcs.video, ...srcs.audio]);
    mkdirSync(path.join(out, "props"), { recursive: true });
    mkdirSync(path.join(out, "sources"), { recursive: true });
    const stripped: Composition = {
      ...composition,
      layers: composition.layers.filter((l) => !l.entries.some((e) => e.component === "caption")),
    };
    const propsFile = path.join(out, "props", `${name}.json`);
    writeFileSync(propsFile, JSON.stringify(stripped));
    const wanted = [...new Set(frames.map((f) => f.frame))].sort((a, b) => a - b);

    // Remotion stills
    const refDir = fromParity ? path.join(parity, project, script, "ref") : path.join(out, "ref", name);
    const capDir = path.join(out, "ref-captions", name);
    if (!flag("no-stills") && !fromParity) {
      const jobs: { frame: number; output: string; props: Composition }[] = [];
      for (const n of wanted) {
        const output = path.join(refDir, `element-${n}.png`);
        if (flag("redo") || !existsSync(output)) jobs.push({ frame: n, output, props: stripped });
      }
      for (const f of frames.filter((x) => x.captions)) {
        const output = path.join(capDir, `element-${f.frame}.png`);
        if ((flag("redo") || !existsSync(output)) && !jobs.some((j) => j.output === output))
          jobs.push({ frame: f.frame, output, props: composition });
      }
      if (jobs.length) {
        const serveUrl = serveDir(bundle, project, pub);
        process.env.STUDIO_PUBLIC_DIR = pub; // the worktree's patch reads sources in place (src/render/remotion.ts)
        const selected = new Map<Composition, Awaited<ReturnType<typeof selectComposition>>>();
        for (const job of jobs) {
          const inputProps = job.props as unknown as Record<string, unknown>;
          let config = selected.get(job.props);
          if (!config)
            selected.set(job.props, (config = await selectComposition({ serveUrl, id: "Timeline", inputProps })));
          const t0 = Date.now();
          mkdirSync(path.dirname(job.output), { recursive: true });
          // layout size (scale 1) whatever the composition's renderScale: the draw list is in layout px
          try {
            await renderStill({
              serveUrl,
              composition: config,
              output: job.output,
              frame: job.frame,
              inputProps,
              timeoutInMilliseconds: 180_000, // a seek deep into a long 4K recording, on a busy machine
            });
          } catch (e) {
            console.error(`still ${name} ${job.frame} failed: ${(e as Error).message.split("\n")[0]}`);
            continue;
          }
          console.error(
            `still ${name} ${job.frame} → ${path.relative(out, job.output)} (${((Date.now() - t0) / 1000).toFixed(1)} s)`,
          );
        }
      }
    }

    // draw lists for the same frames
    const sourcesFile = path.join(out, "sources", `${base}.json`);
    let sources: Sources;
    if (existsSync(sourcesFile)) sources = JSON.parse(readFileSync(sourcesFile, "utf-8")) as Sources;
    else {
      sources = probeSources(srcs.video, pub);
      writeFileSync(sourcesFile, JSON.stringify(sources, null, 2) + "\n");
    }
    const dlFile = path.join(out, "validate-drawlists", `${name}.jsonl`);
    mkdirSync(path.dirname(dlFile), { recursive: true });
    const header = {
      ...drawListHeader(composition, sources, FPS),
      fromFrame: wanted[0],
      toFrame: wanted[wanted.length - 1] + 1,
    };
    writeFileSync(
      dlFile,
      [header, ...wanted.map((n) => evaluateFrame(composition, n, { sources }))]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n",
    );

    const scored = wanted.filter((n) => existsSync(path.join(refDir, refName(n))));
    if (flag("no-validate") || !scored.length) return;
    const valDir = path.join(out, "validate", name);
    try {
      execFileSync(
        path.join(root, "renderer/tools/compositor-validate.py"),
        ["--drawlist", dlFile, "--public-dir", pub, "--ref", refDir, "--frames", scored.join(","), "--out", valDir],
        { stdio: ["ignore", "inherit", "inherit"] },
      );
    } catch (e) {
      console.error(`validate ${name} failed: ${(e as Error).message.split("\n")[0]}`);
      return;
    }
    const v = JSON.parse(readFileSync(path.join(valDir, "validate.json"), "utf-8")) as {
      frames: { frame: number; ssim: number | null; psnr: number | null; ops: string; meanAbsDiff: number }[];
    };
    for (const f of frames) {
      const m = v.frames.find((x) => x.frame === f.frame);
      if (!m) continue; // no reference for the frame
      results[`${f.comp}@${f.frame}@${f.variant}${fromParity ? "@parity" : ""}`] = {
        ...f,
        ops: m?.ops,
        ssim: m?.ssim,
        psnr: m?.psnr,
        meanAbsDiff: m?.meanAbsDiff,
      };
    }
    writeFileSync(resultsFile, JSON.stringify(results, null, 2) + "\n");
  }

  // the table, by variant
  const rows = Object.values(results).sort(
    (a, b) => a.variant.localeCompare(b.variant) || a.comp.localeCompare(b.comp) || a.frame - b.frame,
  );
  const md = [
    "| Variant | Composition | Frame | On screen (`~` = motion-blurred) | SSIM | PSNR dB | |",
    "|---|---|---|---|---|---|---|",
    ...rows.map(
      (r) =>
        `| ${r.variant} | ${r.comp} | ${r.frame} | ${r.ops ?? ""} | ${r.ssim?.toFixed(4) ?? "n/a"} | ${r.psnr?.toFixed(1) ?? "n/a"} | ${[r.moving ? "moving" : "", r.ref === "parity" ? "harness reference" : "", r.note ?? ""].filter(Boolean).join("; ")} |`,
    ),
  ].join("\n");
  writeFileSync(path.join(out, "results.md"), md + "\n");
  const still = rows.filter((r) => !r.moving && r.ssim != null);
  const below = still.filter((r) => (r.ssim ?? 0) < 0.98);
  console.error(
    `${rows.length} frames; ${still.length} non-moving, min SSIM ${Math.min(...still.map((r) => r.ssim ?? 1)).toFixed(4)}, ${below.length} under 0.98 → ${path.join(out, "results.md")}`,
  );
}

void main().then(() => process.exit(0));
