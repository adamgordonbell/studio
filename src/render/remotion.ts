// The one way a composition is rendered to video: `remotion render` on src/renderer/index.ts,
// with the composition as props and the example dir as the public dir. Used by the full render, the
// re-render's pieces and `motion clip`.
//
// Sharding (STUDIO_RENDER_SHARDS=N): one Remotion process caps out far below a big machine's cores —
// on a 96-core box at 4K, one encoder thread (and, before 4.0.534, Chrome's IO thread) sat at 100%
// while the box was ~85% idle. N processes each render a frame range, muted, with their own Chrome
// and encoder; one more renders the audio; the pieces are stream-copied together and the audio is
// encoded once. Off by default: a laptop has no spare cores to give it (docs/render-performance.md).

import { execFileSync, execSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { totalmem } from "node:os";
import path from "node:path";
import { compositionFrames } from "../compositor/frames";
import { span } from "../lib/trace";
import { rendererBundle } from "./bundle";

export interface RemotionRenderOptions {
  /** where the video is written (a partial path: the caller moves it into place) */
  output: string;
  /** the composition.json to render */
  propsPath: string;
  /** the example dir Remotion serves files from */
  publicDir: string;
  /** an inclusive frame range, as Remotion's --frames takes it (e.g. "30-59") */
  frames?: string;
  /** half-res */
  fast?: boolean;
  /** the repo root, where src/renderer/index.ts is */
  cwd: string;
  /** a built bundle serving publicDir to render from (src/render/bundle.ts), in place of the source */
  bundle?: string;
}

/** Below this many frames per shard, process start-up (bundle, browser, tabs) outweighs the split. */
export const MIN_SHARD_FRAMES = 300;

/**
 * The final encode's x264 quality. Remotion's default is 18, which kept 87% of the fine detail it was given on a
 * talking head; 14 keeps 94% for about twice the file (the retired scripts/quality-bench.py). A --fast render keeps the default.
 */
const FINAL_CRF = 14;

export function remotionRenderCommand(o: Omit<RemotionRenderOptions, "cwd">, renderScale = 1): string {
  const scale = renderScale * (o.fast ? 0.5 : 1);
  return (
    `node_modules/.bin/remotion render ${o.bundle ? `"${o.bundle}"` : "src/renderer/index.ts"} Timeline "${o.output}" --props="${o.propsPath}"` +
    (o.bundle ? "" : ` --public-dir="${o.publicDir}"`) +
    (o.frames ? ` --frames=${o.frames}` : "") +
    (scale !== 1 ? ` --scale=${scale}` : "") +
    (o.fast ? "" : ` --crf=${FINAL_CRF}`)
  );
}

/** The props file's `renderScale` (`OUTPUT 4k` → 2): read here so full renders, range splices and
 *  clips all come out the same size. */
export function propsRenderScale(propsPath: string): number {
  try {
    const { renderScale } = JSON.parse(readFileSync(propsPath, "utf-8")) as { renderScale?: number };
    return renderScale ?? 1;
  } catch {
    return 1;
  }
}

/** How many frames the props file's composition runs (Root.tsx's calculateMetadata). */
export function propsFrameCount(propsPath: string): number {
  const { durationMs } = JSON.parse(readFileSync(propsPath, "utf-8")) as { durationMs: number };
  return compositionFrames(durationMs);
}

/** STUDIO_RENDER_SHARDS (processes, default 1) and STUDIO_RENDER_CONCURRENCY (tabs per process,
 *  default Remotion's own). */
export function renderSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): {
  shards: number;
  concurrency?: number;
} {
  const int = (v: string | undefined) => (v && /^\d+$/.test(v) && Number(v) > 0 ? Number(v) : undefined);
  return { shards: int(env.STUDIO_RENDER_SHARDS) ?? 1, concurrency: int(env.STUDIO_RENDER_CONCURRENCY) };
}

/** Share of the machine's RAM a sharded render's frame caches may use between them. Remotion's
 *  OffthreadVideo cache defaults to half the RAM *per process* and fills on long renders: a 39-minute
 *  render with 8 processes at 16 GB each reached 150 of 185 GB (docs/render-performance.md). */
export const SHARD_CACHE_SHARE = 0.4;

/** Each sharded process's OffthreadVideo cache, in bytes: SHARD_CACHE_SHARE of `ram`, split. */
export function shardCacheBytes(processes: number, ram = totalmem()): number {
  return Math.floor((ram * SHARD_CACHE_SHARE) / processes);
}

/** A retried piece's port sits this far above its first one; a render has at most this many pieces. */
export const SHARD_PORT_RETRY = 24;

/**
 * The first server port of a sharded render: its pieces take the 2 × SHARD_PORT_RETRY ports from here.
 * Offset by the pid so two sharded renders on one box don't collide, and kept under 32000: Linux hands
 * 32768–60999 to outgoing connections (the tabs' own, to these servers), so a port up there can be
 * taken by the time a piece asks for it ("You specified port 37680 … but it is not available").
 */
export function shardPort0(pid: number): number {
  return 20000 + (pid % 250) * 2 * SHARD_PORT_RETRY;
}

/** Split the inclusive range first..last into at most `shards` contiguous inclusive ranges of at
 *  least `minFrames` each (a short range stays whole). */
export function shardRanges(
  first: number,
  last: number,
  shards: number,
  minFrames = MIN_SHARD_FRAMES,
): [number, number][] {
  const n = last - first + 1;
  const k = Math.max(1, Math.min(shards, Math.floor(n / minFrames)));
  const per = Math.ceil(n / k);
  const ranges: [number, number][] = [];
  for (let a = first; a <= last; a += per) ranges.push([a, Math.min(a + per - 1, last)]);
  return ranges;
}

/** Render the composition to o.output. Remotion (since 4.0.545) marks its AAC priming to be skipped itself. */
export function remotionRender(o: RemotionRenderOptions): void {
  const propsPath = path.resolve(o.cwd, o.propsPath);
  const { shards, concurrency } = renderSettingsFromEnv();
  // built once and reused, by every process of a sharded render too
  const bundle = o.bundle ?? rendererBundle(o.publicDir, o.cwd) ?? undefined;
  // patches/@remotion+renderer: a recording the page asks for from the public folder is read where it is, not
  // downloaded into every process's temp folder first (a copy per process stalls a sharded render)
  const env = { ...process.env, STUDIO_PUBLIC_DIR: path.resolve(o.cwd, o.publicDir) };
  const base =
    remotionRenderCommand({ ...o, bundle }, propsRenderScale(propsPath)) +
    (concurrency ? ` --concurrency=${concurrency}` : "");

  const [first, last] = o.frames ? o.frames.split("-").map(Number) : [0, propsFrameCount(propsPath) - 1];
  const ranges = shards > 1 ? shardRanges(first, last, shards) : [];
  if (ranges.length <= 1) {
    execSync(base, { stdio: "inherit", cwd: o.cwd, env });
    return;
  }

  const output = path.resolve(o.cwd, o.output);
  const dir = `${output}.shards`;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  // Each process gets its own server port: launched together they otherwise race for the same free
  // one, and the loser's browser gets no page ("Visited … but got no response").
  const port0 = shardPort0(process.pid);
  const cache = ` --offthreadvideo-cache-size-in-bytes=${shardCacheBytes(ranges.length + 1)}`;
  const piece = (out: string, extra: string) =>
    base.replace(`"${o.output}"`, `"${out}"`).replace(/ --frames=\S+/, "") + extra;
  // the audio pass is a WAV, which Remotion refuses a --crf for
  const audioPiece = (out: string, extra: string) => piece(out, extra).replace(/ --crf=\S+/, "");
  // A piece that fails runs once more, on a second port: a taken port, a crashed browser and a tab that
  // closed under a render are all one-offs, and one lost piece otherwise costs the whole render.
  const twice = (cmd: (port: number) => string, i: number) =>
    `${cmd(port0 + i)} || { echo "piece ${i} failed; once more" >&2; ${cmd(port0 + SHARD_PORT_RETRY + i)}; }`;
  const jobs = [
    ...ranges.map(([a, b], i) => ({
      log: `v${i}.log`,
      cmd: twice((port) => piece(path.join(dir, `v${i}.mp4`), ` --frames=${a}-${b} --muted --port=${port}${cache}`), i),
    })),
    {
      log: "audio.log",
      cmd: twice(
        (port) =>
          audioPiece(path.join(dir, "audio.wav"), ` --frames=${first}-${last} --codec=wav --port=${port}${cache}`),
        ranges.length,
      ),
    },
  ];
  console.log(
    `rendering ${last - first + 1} frames as ${ranges.length} processes (+ audio); progress is the first one's`,
  );
  const script = [
    // The first piece's progress goes to the terminal; the rest to logs beside the pieces.
    ...jobs.map(
      (j, i) =>
        `( ${j.cmd} ) ${i === 0 ? `2>&1 | tee "${dir}/${j.log}"` : `> "${dir}/${j.log}" 2>&1`} & pids="$pids $!"`,
    ),
    `fail=0; for p in $pids; do wait $p || fail=1; done; exit $fail`,
  ].join("\n");
  const r = span(`remotion render × ${ranges.length} shards + audio`, () =>
    spawnSync("bash", ["-o", "pipefail", "-c", `pids=""\n${script}`], { stdio: "inherit", cwd: o.cwd, env }),
  );
  if (r.status !== 0) {
    for (const j of jobs) {
      const tail = spawnSync("tail", ["-5", path.join(dir, j.log)], { encoding: "utf-8" }).stdout;
      console.error(`--- ${j.log}\n${tail}`);
    }
    throw new Error(`sharded render failed (logs in ${dir})`);
  }

  writeFileSync(path.join(dir, "list.txt"), ranges.map((_, i) => `file 'v${i}.mp4'`).join("\n") + "\n");
  // ffmpeg's AAC encoder marks its priming to be skipped, as Remotion's mux does.
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-v",
      "error",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      path.join(dir, "list.txt"),
      "-i",
      path.join(dir, "audio.wav"),
      "-map",
      "0:v",
      "-map",
      "1:a",
      "-c:v",
      "copy",
      "-c:a",
      "aac",
      "-b:a",
      "320k",
      "-movflags",
      "+faststart",
      output,
    ],
    { stdio: "inherit" },
  );
  rmSync(dir, { recursive: true, force: true });
}
