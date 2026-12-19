/**
 * cli/return-gate.ts — the return gate (lib/episode/return-gate.ts) for command-line commands
 * that apply changes to a project. Called before the command loads the project to edit it:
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

import fs from "node:fs";

import { ProjectStore } from "../lib/store/project-store.js";
import { addResolved } from "../lib/fst/resolved.js";
import { returnLogState, type ReturnLogState } from "../lib/episode/rollup-version.js";
import { needsComparison, returnGateOn, returnGateNoteOps, returnGateRows, type GateVerdict } from "../lib/episode/return-gate.js";
import { chainLinks, type ChainFiles } from "../lib/episode/chain-check.js";
import { dataTomlForProject, loadEpisodePointers } from "../lib/episode/pointers.js";

/** Exit code of a command the gate stopped. */
export const RETURN_GATE_EXIT = 4;

/** The episode's files as text, for the in-memory chain check. */
export function episodeFiles(dataToml: string): ChainFiles {
  const ptr = loadEpisodePointers(dataToml);
  const transcript = ptr.sequenceTranscript && fs.existsSync(ptr.sequenceTranscript) ? fs.readFileSync(ptr.sequenceTranscript, "utf8") : undefined;
  const comps = ptr.compositions.filter((c) => c.transcript === ptr.sequenceTranscript && fs.existsSync(c.draft)).map((c) => ({ name: c.name, draft: fs.readFileSync(c.draft, "utf8") }));
  return { sequenceName: ptr.sequenceName, transcript, comps };
}

/** The gate's flags, read off the command line as given. */
export function gateFlags(argv: string[] = process.argv.slice(2)): { skip: boolean; full: boolean } {
  return { skip: argv.includes("--no-return-gate"), full: argv.includes("--full") };
}

/** The log as the gate reads it, or "unreadable". */
export async function readReturnLog(store: ProjectStore, projectId: string): Promise<ReturnLogState | "unreadable"> {
  try {
    const log = await store.rawCommitLog(projectId);
    return returnLogState(log.commits, { partial: log.partial });
  } catch (e) {
    console.warn(`   (return gate: the commit log could not be read: ${(e as Error).message})`);
    return "unreadable";
  }
}

/**
 * Run the gate for `projectId` before a command applies changes to it. Returns the verdict
 * when the command may go on; exits the process when it may not. `dryRun` reports a reset
 * without writing it.
 */
export async function returnGateBeforeEdit(
  jwt: string,
  projectId: string,
  opts: { skip?: boolean; full?: boolean; dryRun?: boolean; force?: boolean } = gateFlags(),
): Promise<GateVerdict | null> {
  if (opts.skip) {
    console.log("Return gate: skipped (--no-return-gate).");
    return null;
  }
  const store = new ProjectStore(jwt);
  const log = await readReturnLog(store, projectId);
  // the cheap path decides before any download
  if (!needsComparison(log, opts)) return { action: "proceed", proceed: true, message: "" };

  const { project: loaded } = await store.load(projectId, { share: true, force: opts.force });
  const r = returnGateOn(loaded, log, opts);
  if (!r.verdict.proceed) {
    store.discard(projectId);
    console.error(`\n${r.verdict.message}\n`);
    if (opts.dryRun) {
      console.error("   (a run that applies changes would stop here; this one writes nothing, so it goes on)");
      return r.verdict;
    }
    process.exit(RETURN_GATE_EXIT);
  }
  if (r.verdict.message) console.log(r.verdict.message);
  if (r.verdict.action !== "reset" || !r.reset || r.reset.steps.length === 0) {
    store.discard(projectId);
    return r.verdict;
  }
  if (opts.dryRun) {
    console.log("   --dry-run: the reset is not written; what follows is computed against the app's text.");
    store.discard(projectId);
    return r.verdict;
  }
  await store.save(projectId, r.reset.project, { force: opts.force, note: { ops: returnGateNoteOps(r.reset.steps) } });
  const rows = returnGateRows(r.reset.steps);
  try {
    addResolved(projectId, rows);
    console.log(`   Return gate: reset saved; ${rows.length} History ${rows.length === 1 ? "row" : "rows"} (${r.reset.steps.map((s) => s.op).join(", ")}).`);
  } catch (err) {
    console.warn(`   (return gate: the reset is saved, but its History rows could not be: ${(err as Error).message})`);
  }
  printChainAfterReset(projectId, r.reset.project.doc);
  return r.verdict;
}

/** After an automatic reset: the composition text may have followed the sequence's, so say
 *  where the episode's chain stands. */
export function printChainAfterReset(projectId: string, doc: Parameters<typeof chainLinks>[0]): void {
  const toml = dataTomlForProject(projectId);
  if (!toml) {
    console.log("   Chain: no episode names this project; not checked.");
    return;
  }
  try {
    const links = chainLinks(doc, episodeFiles(toml));
    const bad = links.filter((l) => l.verdict === "fail");
    console.log(`   Chain after the reset: ${bad.length === 0 ? "every link holds" : `${bad.length} link${bad.length === 1 ? "" : "s"} do not hold`} (${toml})`);
    for (const l of links) console.log(`     ${l.verdict === "ok" ? "ok  " : l.verdict === "fail" ? "FAIL" : "skip"}  ${l.link}${l.detail ? `: ${l.detail}` : ""}`);
  } catch (e) {
    console.warn(`   (chain check after the reset failed: ${(e as Error).message})`);
  }
}
