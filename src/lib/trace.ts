// Where a command's wall-clock time goes: STUDIO_TRACE=1 (or a file path) times every stage and every
// subprocess of one `motion` command and writes them as Chrome trace events, which https://ui.perfetto.dev
// and https://speedscope.app draw as a flame chart. A tree of the slow spans is printed at exit too.
//
// Stages are marked by hand with span(). Subprocesses (ffmpeg, python, npx remotion…) need no marking:
// startTrace() wraps node:child_process itself, so a new execSync anywhere shows up on its own. With
// STUDIO_TRACE unset startTrace() does nothing and span() only calls its function.

import childProcess from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";

interface Event {
  name: string;
  cat: "stage" | "process";
  ph: "X";
  /** start and length, in microseconds since the command began */
  ts: number;
  dur: number;
  pid: number;
  /** 0 for everything this process waited on in turn; a track of its own for each background subprocess */
  tid: number;
  args?: Record<string, unknown>;
}

let outPath: string | null = null;
const events: Event[] = [];
/** the spans now open on the main track, outermost first: closed as failed if the process exits inside them */
const open: { name: string; cat: Event["cat"]; startUs: number; args?: Record<string, unknown> }[] = [];
let nextTrack = 1;

const nowUs = () => Math.round(performance.now() * 1000);

export const tracing = () => outPath !== null;

/** Time `fn` as a stage named `name`; spans nest by being called inside each other. */
export function span<T>(name: string, fn: () => T, args?: Record<string, unknown>): T {
  return timed(name, "stage", fn, args);
}

function timed<T>(name: string, cat: Event["cat"], fn: () => T, args?: Record<string, unknown>): T {
  if (!outPath) return fn();
  const entry = { name, cat, startUs: nowUs(), args };
  open.push(entry);
  let failed = false;
  try {
    return fn();
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    open.splice(open.lastIndexOf(entry), 1);
    record(entry, 0, failed ? { ...args, failed: true } : args);
  }
}

function record(
  s: { name: string; cat: Event["cat"]; startUs: number },
  tid: number,
  args?: Record<string, unknown>,
): void {
  events.push({
    name: s.name,
    cat: s.cat,
    ph: "X",
    ts: s.startUs,
    dur: nowUs() - s.startUs,
    pid: process.pid,
    tid,
    ...(args && Object.keys(args).length ? { args } : {}),
  });
}

/**
 * A subprocess's span name: the program, and for a runner (npx, node, python, bash, env) the thing it runs,
 * so `npx remotion render …` reads "remotion render" and `.venv/bin/python3 scripts/grade-whiten.py` reads
 * "grade-whiten.py".
 */
export function processName(file: string, argv: readonly string[] = []): string {
  const words = argv.length ? [file, ...argv] : file.trim().split(/\s+/);
  const base = (w: string) => path.basename(w.replace(/^["']|["']$/g, ""));
  // a shell script given inline has no one program to name
  if (/^(bash|sh|zsh)$/.test(base(words[0])) && words.includes("-c")) return `${base(words[0])} -c`;
  const runners = /^(npx|node|tsx|python[\d.]*|bash|sh|env|nice|set)$/;
  let i = 0;
  while (
    i < words.length - 1 &&
    (runners.test(base(words[i])) || words[i].startsWith("-") || /^\w+=/.test(words[i]) || words[i].endsWith(";"))
  )
    i++;
  const name = base(words[i]);
  // the subcommand, where one program does several jobs
  const sub = words[i + 1];
  return /^(remotion|slidev|git|dvc)$/.test(name) && sub && !sub.startsWith("-") ? `${name} ${sub}` : name;
}

const commandLine = (file: string, argv: readonly string[] = []) => {
  const line = [file, ...argv].join(" ");
  return line.length > 600 ? `${line.slice(0, 600)}…` : line;
};

/** Start tracing if STUDIO_TRACE asks for it. `label` (the command and its arguments) names the trace. */
export function startTrace(label: string, env: NodeJS.ProcessEnv = process.env): void {
  const want = env.STUDIO_TRACE;
  if (!want || want === "0" || outPath) return;
  if (want === "1") {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
    const slug = label.replace(/[^\w.-]+/g, "_").slice(0, 60);
    outPath = path.join(
      env.STUDIO_CACHE ?? path.join(os.homedir(), ".studio-cache"),
      "traces",
      `${stamp}-${slug}.json`,
    );
  } else {
    outPath = path.resolve(want);
  }
  // a Studio command this one runs (descript sync-edits, a nested motion) would write over the same file
  delete env.STUDIO_TRACE;

  const cp = childProcess;
  const argvOf = (a: unknown[]) => (Array.isArray(a[0]) ? (a[0] as string[]) : []);

  for (const fn of ["execSync", "execFileSync", "spawnSync"] as const) {
    const real = cp[fn] as (...a: unknown[]) => unknown;
    (cp as unknown as Record<string, unknown>)[fn] = (file: string, ...rest: unknown[]) =>
      timed(processName(file, argvOf(rest)), "process", () => real(file, ...rest), {
        cmd: commandLine(file, argvOf(rest)),
      });
  }
  // background subprocesses overlap each other and the main track, so each gets a track of its own
  for (const fn of ["spawn", "execFile", "exec"] as const) {
    const real = cp[fn] as (...a: unknown[]) => childProcess.ChildProcess;
    (cp as unknown as Record<string, unknown>)[fn] = (file: string, ...rest: unknown[]) => {
      const s = { name: processName(file, argvOf(rest)), cat: "process" as const, startUs: nowUs() };
      const tid = nextTrack++;
      const child = real(file, ...rest);
      child.once("exit", (code) => {
        record(s, tid, { cmd: commandLine(file, argvOf(rest)), code });
      });
      return child;
    };
  }
  syncBuiltinESMExports(); // `import { execSync } from "node:child_process"` elsewhere now gets the wrapped one

  const root = { name: label, cat: "stage" as const, startUs: 0 };
  process.once("exit", () => {
    // process.exit() inside a span skips its `finally`
    for (const s of open.splice(0).reverse()) record(s, 0, { ...s.args, unfinished: true });
    record(root, 0);
    const file = outPath!;
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ traceEvents: events, displayTimeUnit: "ms" }));
    process.stderr.write(`\n${summary(events)}\nTrace: ${file}  (open in https://ui.perfetto.dev or speedscope.app)\n`);
  });
}

/**
 * The main track as an indented tree, slowest first at each level: every span of at least `minShare` of the
 * whole command, with its own time (what none of its children account for) when it has children.
 */
export function summary(all: readonly Event[], minShare = 0.01): string {
  const main = all.filter((e) => e.tid === 0).sort((a, b) => a.ts - b.ts || b.dur - a.dur);
  const total = Math.max(...main.map((e) => e.dur), 1);
  interface Node {
    e: Event;
    kids: Node[];
  }
  const roots: Node[] = [];
  const stack: Node[] = [];
  for (const e of main) {
    while (stack.length && e.ts >= stack[stack.length - 1].e.ts + stack[stack.length - 1].e.dur) stack.pop();
    const node = { e, kids: [] };
    (stack.length ? stack[stack.length - 1].kids : roots).push(node);
    stack.push(node);
  }
  const sec = (us: number) => `${(us / 1e6).toFixed(us < 1e7 ? 2 : 1)}s`.padStart(8);
  const lines: string[] = [];
  const walk = (n: Node, depth: number) => {
    if (n.e.dur < total * minShare) return;
    const own = n.e.dur - n.kids.reduce((s, k) => s + k.e.dur, 0);
    const pct = `${Math.round((n.e.dur / total) * 100)}%`.padStart(4);
    const self = n.kids.length && own >= total * minShare ? `  (own ${sec(own).trim()})` : "";
    lines.push(`${sec(n.e.dur)} ${pct}  ${"  ".repeat(depth)}${n.e.cat === "process" ? "$ " : ""}${n.e.name}${self}`);
    // the same step repeated (a probe per file) reads as one line
    const groups = new Map<string, Node[]>();
    for (const k of n.kids) groups.set(k.e.name, [...(groups.get(k.e.name) ?? []), k]);
    const merged = [...groups.values()].map((g) =>
      g.length > 3 && g.every((k) => !k.kids.length)
        ? { e: { ...g[0].e, name: `${g[0].e.name} ×${g.length}`, dur: g.reduce((s, k) => s + k.e.dur, 0) }, kids: [] }
        : g,
    );
    for (const k of merged.flat().sort((a, b) => b.e.dur - a.e.dur)) walk(k, depth + 1);
  };
  for (const r of roots.sort((a, b) => b.e.dur - a.e.dur)) walk(r, 0);
  const background = all.filter((e) => e.tid !== 0);
  if (background.length) {
    const sum = background.reduce((s, e) => s + e.dur, 0);
    lines.push(`${sec(sum)}       ${background.length} background subprocess(es), overlapping the above`);
  }
  return lines.join("\n");
}
