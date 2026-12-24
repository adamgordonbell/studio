/**
 * cli/return-gate.ts — the return gate (lib/episode/return-gate.ts) for command-line commands
 * that apply changes to a project. Asked by `openLive` (cli/open-live.ts) and nothing else, once what
 * the command line names is found in the project:
 *
 *   proceed / notice   prints the notice (if any) and returns
 *   reset              saves the reset (words then breaks) as its own commit with History
 *                      rows, runs the episode's chain check and prints its verdict, returns
 *   stop / alarm       prints why and where, exits RETURN_GATE_EXIT; nothing is written
 *
 * A run that writes nothing (a preview, --dry-run) gets the same report and is never stopped.
 *
 * --no-return-gate skips it (emergencies). --full compares even when the log says nothing
 * but our own commits touched the tracks or sequence since our last one.
 */

import { fillIn } from "../lib/command-line.js";
import fs from "node:fs";

import type { ProjectStore } from "../lib/store/project-store.js";
import { recordRows } from "./live-edit.js";
import { returnLogState, type ReturnLogState } from "../lib/episode/rollup-version.js";
import { needsComparison, returnGateOn, returnGateNoteOps, returnGateRows } from "../lib/episode/return-gate.js";
import { chainLinks, type ChainFiles } from "../lib/episode/chain-check.js";
import { sourceTexts } from "../lib/episode/comp-plays.js";
import { cutFromSources, dataTomlForProject, loadEpisodePointers } from "../lib/episode/pointers.js";
import { NO_LIMIT, type TimeLimit } from "../lib/time-limit.js";
import type { Opened } from "./open-live.js";

/** Exit code of a command the gate stopped. */
export const RETURN_GATE_EXIT = 4;

/** The episode's files as text, for the in-memory chain check. */
export function episodeFiles(dataToml: string): ChainFiles {
  const ptr = loadEpisodePointers(dataToml);
  const sources = sourceTexts(ptr);
  const comps = ptr.compositions.filter((c) => cutFromSources(ptr, c) && fs.existsSync(c.draft)).map((c) => ({ name: c.name, draft: fs.readFileSync(c.draft, "utf8") }));
  return { ...(sources ? { sources } : {}), comps };
}

/** The gate's flags, read off the command line as given. */
export function gateFlags(argv: string[] = process.argv.slice(2)): { skip: boolean; full: boolean } {
  return { skip: argv.includes("--no-return-gate"), full: argv.includes("--full") };
}

/** The log as the gate reads it, or "unreadable". */
export async function readReturnLog(store: ProjectStore, projectId: string): Promise<ReturnLogState | "unreadable"> {
  try {
    const log = await store.rawCommitLog(projectId);
    return returnLogState(log);
  } catch (e) {
    console.warn(`   (return gate: the commit log could not be read: ${(e as Error).message})`);
    return "unreadable";
  }
}

/** What the command does about the gate's answer: go on, stop, or save the reset first; and what it
 *  prints (`warn` to stderr, `say` to stdout). A dry run writes nothing, so it always goes on. Knows
 *  nothing of the store, and does not say that a reset was saved: that is known only afterwards. */
export function gateStep(r: Pick<ReturnType<typeof returnGateOn>, "verdict" | "reset">, dryRun: boolean): { act: "go on" | "stop" | "reset"; warn: string[]; say: string[] } {
  const { verdict } = r;
  if (!verdict.proceed) {
    const why = `\n${verdict.message}\n`;
    return dryRun
      ? { act: "go on", warn: [why, "   (a run that applies changes would stop here; this one writes nothing, so it goes on)"], say: [] }
      : { act: "stop", warn: [why], say: [] };
  }
  const say = verdict.message ? [verdict.message] : [];
  if (verdict.action !== "reset" || !r.reset?.steps.length) return { act: "go on", warn: [], say };
  if (dryRun) return { act: "go on", warn: [], say: [...say, "   --dry-run: the reset is not written; what follows is computed against the app's text."] };
  return { act: "reset", warn: [], say };
}

/**
 * Run the gate on an opened project before a command applies changes to it. Returns when the command
 * may go on, `reset` when a reset was saved: the project given is then the old one. Exits the process
 * when it may not. `dryRun` reports a reset without writing it. `saving` runs the save (lib/time-limit.ts), for a command with a time limit.
 */
export async function returnGateBeforeEdit(
  { store, projectId, project: loaded }: Pick<Opened<unknown>, "store" | "projectId" | "project">,
  opts: { skip?: boolean; full?: boolean; dryRun?: boolean; force?: boolean; saving?: TimeLimit["saving"] } = gateFlags(),
): Promise<{ reset: boolean }> {
  if (opts.skip) {
    console.log("Return gate: skipped (--no-return-gate).");
    return { reset: false };
  }
  const log = await readReturnLog(store, projectId);
  if (!needsComparison(log, opts)) return { reset: false };

  const r = returnGateOn(loaded, log, opts);
  const step = gateStep(r, !!opts.dryRun);
  for (const line of step.warn) console.error(fillIn(line, { project: projectId }));
  for (const line of step.say) console.log(fillIn(line, { project: projectId }));
  if (step.act !== "reset" || !r.reset) {
    if (step.act === "stop") {
      store.discard(projectId);
      process.exit(RETURN_GATE_EXIT);
    }
    return { reset: false };
  }
  const { project, steps } = r.reset;
  // it names no clip by its id, and the repair of damage that stops every save comes after it
  await (opts.saving ?? NO_LIMIT.saving)(() => store.save(projectId, project, { force: opts.force, oldFindingsOk: true, note: { ops: returnGateNoteOps(steps) } }));
  console.log(`   Return gate: reset saved (${steps.map((s) => s.op).join(", ")}).`);
  recordRows(projectId, returnGateRows(steps));
  await printChainAfterReset(projectId, project.doc);
  return { reset: true };
}

/** After an automatic reset: the composition text may have followed the sequence's, so say
 *  where the episode's chain stands. */
export async function printChainAfterReset(projectId: string, doc: Parameters<typeof chainLinks>[0]): Promise<void> {
  try { // the reset is saved: nothing here fails the command
    const toml = dataTomlForProject(projectId);
    if (!toml) {
      console.log("   Chain: no episode names this project; not checked.");
      return;
    }
    const links = await chainLinks(doc, episodeFiles(toml));
    const bad = links.filter((l) => l.verdict === "fail");
    console.log(`   Chain after the reset: ${bad.length === 0 ? "every link holds" : `${bad.length} link${bad.length === 1 ? "" : "s"} do not hold`} (${toml})`);
    for (const l of links) console.log(`     ${l.verdict === "ok" ? "ok  " : l.verdict === "fail" ? "FAIL" : "skip"}  ${l.link}${l.detail ? `: ${l.detail}` : ""}`);
  } catch (e) {
    console.warn(`   (chain check after the reset failed: ${(e as Error).message})`);
  }
}
