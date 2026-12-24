/**
 * live-walk.ts — one episode taken through every step of its making against REAL Descript, on a
 * sandbox project this makes itself and deletes at the end. The live twin of test/episode-walk.test.ts.
 *
 * Usage:
 *   descript live-walk --source <project id> --draft <draft.md>
 *       [--recordings a.wav,b.wav] [--speakers Adam,Gwyn] [--narration n.wav] [--narrator "Adam narration"]
 *       [--fix "heard=said,…"] [--until <stage>] [--keep] [--log <dir>]
 *   descript live-walk … --fuzz <seed> [--steps 10]    # after the build, edits drawn at random
 *   descript live-walk … --from-stage <stage> --project <id> --dir <episode folder>    # go on with a kept one
 *
 * The recordings are copied out of the source project by Descript, by name; that project is only
 * read. Everything else is written to the project the walk makes, and to an episode folder it makes
 * in the temp folder. The stages and what each asserts: lib/episode/live-walk.ts; what each does:
 * live-walk-stages.ts, which test/live-walk-offline.test.ts runs with no Descript.
 *
 * --recordings, --speakers   the interview's recordings, and who speaks on each, in the same order
 * --narration, --narrator    the narration's recording, and the name its voice gets
 * --fix          words the transcription of the narration got wrong; one that is not there is left out
 * --fuzz         in place of the stages after in-step, edits of the draft and of the composition drawn at random
 *                from this seed, each followed by the command check names (live-walk-fuzz.ts)
 * --steps        how many of them (default 10)
 * --until        stop after this stage. The project is kept, and the command to go on is printed
 * --from-stage   go on from this stage, with the --project and the --dir a kept walk printed
 * --keep         do not delete the project
 * --log          a folder for each stage's output (default: logs/ in the episode folder)
 *
 * The project is deleted whatever happens, a failure and Ctrl-C too, unless --keep or --until is
 * given; and only when its title says "sandbox" and it is not the source.
 *
 * Exit code 0 when every stage held or had nothing to try, 1 when one did not, 2 when the command line could not be read,
 * 3 when the project should have been deleted and was not.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { commandFlags, FlagError, numFlag, orFlagExit } from "../cli/flags.js";
import { EXIT, runMain } from "../cli/exit.js";
import { parseProjectId } from "../lib/descript-api.js";
import { loadEpisodePointers } from "../lib/episode/pointers.js";
import { editHeadings, firstToEnd, NARRATION, notOurs, removeEnds, stagesBetween, TRANSCRIPT, type Fix, type WalkStage } from "../lib/episode/live-walk.js";
import { fuzzStep, keptIn } from "./live-walk-fuzz.js";
import { DO, say, stage, teardown, titleOf, type Walk, type WalkDriver } from "./live-walk-stages.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TSX = path.join(ROOT, "node_modules", ".bin", "tsx");

// ─── the live driver ─────────────────────────────────────────────────────────

let interrupted: string | undefined;
/** Stop the command that is running; undefined when none is. */
let stopRunning: (() => void) | undefined;

/** Each command a program of its own, against the Descript the signed-in app talks to. */
const LIVE: WalkDriver = {
  stoppedBy: () => interrupted,

  async run(file, args, { episodes, deadline, line: write }) {
    const child = spawn(TSX, [path.join("cli", file), ...args], {
      cwd: ROOT,
      // the walk's own episode is the only one its commands can find (dump and label look for it here)
      env: { ...process.env, FST_CHAIN_DIR: episodes },
      detached: true, // a group of its own: a limit stops what it started too, and Ctrl-C reaches us first
      stdio: ["ignore", "pipe", "pipe"],
    });
    const signal = (s: NodeJS.Signals): void => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, s);
      } catch {
        // gone already
      }
    };
    let hardStop: NodeJS.Timeout | undefined;
    const stop = (): void => {
      signal("SIGTERM");
      hardStop ??= setTimeout(() => signal("SIGKILL"), 5000);
    };
    stopRunning = stop;
    let timedOut = false;
    const limit = setTimeout(() => {
      timedOut = true;
      stop();
    }, Math.max(1000, deadline - Date.now()));

    const out: string[] = [], stderr: string[] = [];
    const read = (from: NodeJS.ReadableStream, also?: string[]): void => {
      createInterface({ input: from }).on("line", (line) => {
        out.push(line);
        also?.push(line);
        write(line);
      });
    };
    read(child.stdout);
    read(child.stderr, stderr);
    try {
      const code = await new Promise<number | null>((done, failed) => child.on("error", failed).on("close", done));
      return { code, timedOut, out: `${out.join("\n")}\n`, stderr: `${stderr.join("\n")}\n` };
    } finally {
      clearTimeout(limit);
      clearTimeout(hardStop);
      stopRunning = undefined;
    }
  },
};

// ─── the command line ────────────────────────────────────────────────────────

const list = (text: string): string[] => text.split(",").map((s) => s.trim()).filter(Boolean);

function readFixes(text: string): Fix[] {
  return list(text).map((f) => {
    const [from, to, ...more] = f.split("=").map((s) => s.trim());
    if (!from || !to || more.length) throw new FlagError(`--fix: "${f}" is not <heard>=<said>`);
    return { from, to };
  });
}

/** The walk the command line asks for. Nothing is written yet. Throws FlagError. */
function readCommandLine() {
  const { options } = commandFlags("live-walk", {
    values: ["source", "recordings", "speakers", "narration", "narrator", "fix", "until", "from-stage", "project", "fuzz", "steps"],
    reads: ["draft", "dir"], writes: ["log"], booleans: ["keep"],
  });
  return orFlagExit(() => {
    const bad = (why: string): FlagError => new FlagError(why);
    const source = options.source && parseProjectId(options.source);
    if (!source) throw bad("--source <project id> is needed: the project the recordings are copied out of, by its full id");
    if (!options.draft) throw bad("--draft <file> is needed");
    if (!fs.existsSync(options.draft)) throw bad(`--draft: no such file: ${options.draft}`);
    let stages: WalkStage[];
    try {
      stages = stagesBetween(options["from-stage"], options.until);
    } catch (e) {
      throw bad((e as Error).message);
    }
    const seed = numFlag(options, "fuzz", { min: 0 }), steps = numFlag(options, "steps", { above: 0 }) ?? 10;
    if (options.steps !== undefined && seed === undefined) throw bad("--steps goes with --fuzz <seed>");
    if (![seed ?? 0, steps].every(Number.isInteger)) throw bad("--fuzz and --steps want whole numbers");
    if (seed !== undefined) {
      if (options.until) throw bad("--fuzz has its own steps in place of the last stages: leave out --until");
      const upTo = stagesBetween(undefined, "in-step");
      stages = stages.filter((s) => upTo.includes(s));
    }
    const resumed = [options["from-stage"], options.project, options.dir].filter(Boolean).length;
    if (resumed !== 0 && resumed !== 3) throw bad("--from-stage, --project and --dir go together: they go on with a walk that was kept");
    const project = options.project && parseProjectId(options.project);
    if (options.project && !project) throw bad("--project wants the full id a kept walk printed");
    if (options.dir && stages[0] === "create") throw bad("--from-stage create would make a second project: leave out --project and --dir for a new walk");
    const recordings = list(options.recordings ?? "adam_enhanced.auph.wav,gwyn_enhanced.auph.wav");
    const speakers = list(options.speakers ?? "Adam,Gwyn");
    if (recordings.length !== speakers.length) throw bad(`${recordings.length} --recordings and ${speakers.length} --speakers: one name for each recording`);
    const name = path.basename(options.draft);
    if ([TRANSCRIPT, NARRATION, "narration.clean.md"].includes(name)) throw bad(`--draft: ${name} is the name of another file of the walk`);
    if (!options.dir) {
      try {
        // before anything is made: can its narration be taken out, and its headings and first line edited?
        const draft = fs.readFileSync(options.draft, "utf8");
        removeEnds(draft);
        if (stages.includes("headings")) editHeadings(draft);
        if (stages.includes("reorder")) firstToEnd(draft);
      } catch (e) {
        throw bad(`--draft: ${(e as Error).message}`);
      }
    }
    return {
      source, draft: options.draft, name, project: project || undefined, dir: options.dir, log: options.log, stages, recordings, speakers,
      narration: options.narration ?? "narration_enhanced.auph.wav", narrator: options.narrator ?? "Adam narration",
      fixes: readFixes(options.fix ?? "Halft Factory=half the factory"),
      keep: "keep" in options || options.until !== undefined, until: options.until, seed, steps,
    };
  });
}

async function main(): Promise<void> {
  const asked = readCommandLine();
  if (asked.project && asked.dir) {
    // the same question the teardown asks, before a stage writes to it
    const why = notOurs({ id: asked.project, title: await titleOf(asked.project), source: asked.source });
    if (why) throw new Error(`--project ${asked.project} is not touched: ${why}`);
    const toml = path.join(asked.dir, "data.toml");
    if (fs.existsSync(toml) && loadEpisodePointers(toml).projectId !== asked.project) throw new Error(`${toml} names another project than --project`);
  }
  // a folder of its own above it: dump finds the episode by looking through that one
  const dir = asked.dir ?? path.join(fs.mkdtempSync(path.join(os.tmpdir(), "live-walk-")), "900");
  const w: Walk = {
    ...asked, driver: LIVE, dir, draft: path.join(dir, asked.name), logs: asked.log ?? path.join(dir, "logs"), stage: "create", deadline: 0,
    ...(asked.dir ? { resumed: asked.stages[0] } : {}),
  };
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(w.logs, { recursive: true });
  if (!asked.dir) fs.copyFileSync(asked.draft, w.draft);
  else if (!fs.existsSync(w.draft)) throw new Error(`no ${asked.name} in ${dir}`);
  say(`Episode: ${dir}\nLogs:    ${w.logs}\n`);

  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(s, () => {
      if (w.stage === "teardown") return; // it is short, and the last thing
      interrupted = s;
      stopRunning?.();
    });
  }

  let held = true, gone = true;
  try {
    for (const name of asked.stages) {
      held = await stage(w, name, DO[name]);
      if (!held) break;
    }
    if (asked.seed !== undefined) {
      if (held) say(`\nseed ${asked.seed}, ${asked.steps} step(s)`);
      for (let n = 0; held && n < asked.steps; n++) {
        held = await stage(w, "fuzz", fuzzStep(asked.seed, n));
        if (!held) say(`      to walk this step again with no Descript:\n      FUZZ_KEPT=${keptIn(w, n)} RUN_EXACT=1 npx vitest run test/live-walk-fuzz.test.ts`);
      }
    }
  } finally {
    if (!w.project) say('no project id was seen, so nothing is deleted. If create was stopped part way, look in Descript for "sandbox - live walk"');
    else if (asked.keep) {
      const last = held ? asked.stages[asked.stages.length - 1] : w.stage;
      const all = stagesBetween();
      const next = held ? all[all.indexOf(last as WalkStage) + 1] : last;
      say(`\nkept     project ${w.project}\n         episode ${dir}`);
      if (next && next !== "create" && w.stage !== "fuzz") say(`go on    the same command with --from-stage ${next} --project ${w.project} --dir ${dir}`);
      say(`delete   descript delete ${w.project}`);
    } else {
      gone = await stage(w, "teardown", teardown);
      if (!gone) say(`The project is still there: https://web.descript.com/${w.project}\nTo delete it: descript delete ${w.project}`);
    }
  }
  process.exitCode = !gone ? EXIT.partial : held ? EXIT.done : EXIT.refused;
}

runMain(main);
