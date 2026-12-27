/**
 * walk-offline.ts — the offline driver of the walk (scripts/live-walk-stages.ts): its commands run in this
 * process, one after another, against a Descript in memory (memory-descript.ts) that has episode 125.
 * What stands in for what: walk-stand-ins.ts.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { exitOf } from "../cli/exit.js";
import { resetCommitLogMemo } from "../lib/transport/history.js";
import type { DescriptDocument } from "../lib/types.js";
import type { KeptStep } from "../scripts/live-walk-fuzz.js";
import { stage, type Outcome, type Walk, type WalkDriver } from "../scripts/live-walk-stages.js";
import { backupDoc, FIXTURES } from "./fixture-docs.js";
import { MemoryDescript } from "./memory-descript.js";
import { ourCommands } from "./our-files.js";
import { soundOf } from "./walk-stand-ins.js";

export const SOURCE = "c9d50667-b07e-4938-a9b6-56e4be296ed7";

// ─── the driver ──────────────────────────────────────────────────────────────

const COMMANDS = ourCommands(
  "cli/create-project.ts", "cli/add-media.ts", "cli/edit-project.ts", "cli/dump.ts", "cli/replace-sequence-transcript.ts", "cli/sync-episode.ts", "cli/label-project.ts",
  "cli/build-project.ts", "cli/check-episode.ts", "cli/pull-draft.ts", "cli/comp-roundtrip.ts", "cli/edit-comp.ts", "cli/revert.ts", "cli/delete-project.ts",
);

class Exited extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
  }
}

/** Run a command file as the program it is: its own argv, output and exit code, and nothing it remembers
 *  of the run before. */
async function runHere(file: string, args: readonly string[], episodes: string, line: (text: string) => void): Promise<Outcome> {
  const name = file.replace(/\.ts$/, ""), out: string[] = [], stderr: string[] = [];
  const { argv, exit, exitCode } = process, { log, warn, error } = console, { FST_CHAIN_DIR } = process.env;
  const hear = (to?: string[]) => (...said: unknown[]) => {
    for (const l of said.map(String).join(" ").split("\n")) { out.push(l); to?.push(l); line(l); }
  };
  process.argv = ["node", "", ...args]; // not its own path yet: loading it would run it
  const { main } = (await COMMANDS.load(name, false)) as { main: () => Promise<unknown> };
  resetCommitLogMemo();
  let code: number | undefined;
  try {
    process.argv = ["node", COMMANDS.path(name), ...args];
    process.env.FST_CHAIN_DIR = episodes;
    process.exitCode = undefined;
    process.exit = ((c?: number) => { code ??= Number(c ?? process.exitCode ?? 0); throw new Exited(code); }) as typeof process.exit;
    Object.assign(console, { log: hear(), warn: hear(stderr), error: hear(stderr) });
    await main();
    code ??= Number(process.exitCode ?? 0);
  } catch (e) {
    if (code === undefined) { console.error(e instanceof Error ? e.message : e); code = exitOf(e); }
  } finally {
    Object.assign(process, { argv, exit });
    process.exitCode = exitCode;
    process.env.FST_CHAIN_DIR = FST_CHAIN_DIR;
    Object.assign(console, { log, warn, error });
  }
  return { code, timedOut: false, out: `${out.join("\n")}\n`, stderr: `${stderr.join("\n")}\n` };
}

export const OFFLINE: WalkDriver = { run: (file, args, { episodes, line }) => runHere(file, args, episodes, line) };

const newFolder = (): string => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "walk-")), "900");
const walkIn = (dir: string, draft: string, project?: string): Walk => {
  fs.mkdirSync(path.join(dir, "logs"), { recursive: true });
  return {
    driver: OFFLINE, source: SOURCE, dir, logs: path.join(dir, "logs"), draft: path.join(dir, draft), stage: "create", deadline: 0, fixes: [{ from: "daily standup", to: "daily stand up" }],
    recordings: ["adam_enhanced.auph.wav", "gwyn_enhanced.auph.wav"], speakers: ["Adam", "Gwyn"], narration: "narration_enhanced.auph.wav", narrator: "Adam narration", ...(project ? { project } : {}),
  };
};

/** A walk of episode 125 that has not begun, and the Descript it is walked against. */
export async function walkOf125(): Promise<{ w: Walk; descript: MemoryDescript }> {
  const doc = await backupDoc("125/125.debackup"), descript = new MemoryDescript(soundOf(doc));
  descript.put(SOURCE, "125", doc);
  const w = walkIn(newFolder(), "draft6.md");
  fs.copyFileSync(path.join(FIXTURES, "125", "draft6.md"), w.draft);
  return { w, descript };
}

/** A step of a `--fuzz` walk as it was kept (scripts/live-walk-fuzz.ts): its episode, and its project in memory. */
export function keptWalk(kept: string) {
  const { seed, step, project, draft } = JSON.parse(fs.readFileSync(path.join(kept, "step.json"), "utf8")) as KeptStep;
  const doc = JSON.parse(fs.readFileSync(path.join(kept, "document.json"), "utf8")) as DescriptDocument;
  const descript = new MemoryDescript(soundOf(doc)), dir = newFolder();
  descript.put(project, "sandbox", doc);
  fs.cpSync(kept, dir, { recursive: true });
  return { w: walkIn(dir, draft, project), descript, seed, step };
}

/** A stage holds, and is not skipped; or what it said. After one that failed there is nothing to go on from. */
export async function holds(w: Walk, name: Walk["stage"], act: (w: Walk) => Promise<string>): Promise<void> {
  if (broken.has(w)) throw new Error("a stage before this one failed");
  const said: string[] = [], { log } = console;
  console.log = (line) => void said.push(String(line));
  try {
    await stage(w, name, act);
  } finally {
    console.log = log;
  }
  const text = said.join("\n");
  if (process.env.WALK_SAY) process.stderr.write(`${text}\n`);
  if (text.startsWith("ok ")) return;
  broken.add(w);
  throw new Error(text);
}
const broken = new WeakSet<Walk>();
