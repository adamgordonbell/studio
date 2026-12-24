#!/usr/bin/env tsx
/**
 * open.ts — what the editor server has loaded. Read-only: it loads nothing.
 *
 *   descript open [--project <id>] [--json]
 *
 * The first command to run before any that works through the editor (`problems`, `edge`, `mute`, `cut`,
 * `spread`, `plays`, `level`, `goto`, `revert --open`): the server has one project loaded, and whoever is at
 * its page can load another at any time. It prints that project's id (what their `--project` takes), its
 * compositions and the one on screen (`--comp`), the head (`--if-head`: a receipt's), edits not saved yet,
 * how many pages are connected, and whether the server runs older code than is on disk.
 *
 * With `--project` it is refused when another is loaded. Exit 0: a project is loaded; 1: none, or another;
 * 2: no server answers.
 */
import { fileURLToPath } from "node:url";
import { EXIT, runMain } from "./exit.js";
import { asJson, commandFlags } from "./flags.js";
import { baseUrl, NothingLoaded, onProject, theProject, type Standing } from "./fst-client.js";

/** How it stands, a line for each thing: what the server does not say (it runs older code) is said to be so. */
export function standingLines(s: Standing): string[] {
  const line = (what: string, said: string): string => `  ${what.padEnd(12)} ${said}`;
  const edits = s.unsaved === undefined ? undefined : s.unsaved === 0 ? "all saved" : `${s.unsaved} not saved yet${s.saving ? ", a save is on its way" : ""}: the head moves when they are`;
  const pages = s.sseClients === undefined ? undefined : `${s.sseClients} connected`;
  const build = s.stale ? `STALE: ${s.stale.files.length} file(s) changed since it started; it restarts itself when nobody has used it for some minutes` : "current";
  const unsaid = "not said: the server runs older code";
  return [
    line("compositions", s.compositions?.map((c) => `"${c}"${c === s.shown ? " (on screen)" : ""}`).join(", ") ?? unsaid),
    line("head", s.saved ?? unsaid),
    line("edits", (edits ?? unsaid) + (s.allowWrite === false ? "; this server is read-only" : "")),
    line("pages", pages ?? unsaid),
    line("build", s.restarting ? "restarting" : build),
  ];
}

export async function main(): Promise<void> {
  const { options } = commandFlags("open", { values: ["project"], booleans: ["json"] });
  let s: Standing;
  try {
    s = await onProject("open", options, { comp: false, wait: false });
  } catch (e) {
    if (!(e instanceof NothingLoaded)) throw e;
    if (asJson()) console.log(JSON.stringify({ project: null, server: baseUrl(), why: e.message }, null, 2));
    else console.log(e.message);
    process.exitCode = EXIT.refused;
    return;
  }
  if (!asJson()) return void standingLines(s).forEach((l) => console.log(l));
  const { compositions, shown, saved: head, unsaved, saving, sseClients: pages, stale, restarting, allowWrite } = s;
  console.log(JSON.stringify({ project: theProject(), server: baseUrl(), compositions, shown, head, unsaved, saving, pages, stale, restarting, allowWrite }, null, 2));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) runMain(main);
