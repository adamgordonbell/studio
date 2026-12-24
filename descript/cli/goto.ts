#!/usr/bin/env tsx
/**
 * goto.ts — move the editor window that is already open to a place in a composition.
 *
 *   descript goto --comp <name> --at <comp time> [--project <id>] [--json]
 *   descript goto --comp <name> --seq <seq time> [--project <id>] [--json]
 *
 * Every page that has the project open goes there, as its deep link would take it: it changes composition
 * if it must, and does not start to play or come to the front. Nothing is saved. `--seq` goes to where the
 * composition plays that sequence time; played at several places, to the first, and the others are listed;
 * played at none, it is refused and the compositions that do play it are named. `--project` refuses any
 * project but the one the editor has loaded; without it the first line says which that is.
 *
 * Exit 1 when no page went there; its address is printed, to open one.
 *
 * The same as a link, from any machine that reaches the editor: http://<editor>/goto?comp=<name>&t=<seconds>
 * (or &seq=<seconds>).
 *
 * Times: seconds, m:ss.s or h:mm:ss.s.
 */
import { fileURLToPath } from "node:url";
import { pagesSaid } from "../lib/fst/goto.js";
import type { GotoResponse } from "../lib/fst/routes.js";
import { formatTimeHundredths, parseTime } from "../lib/utils.js";
import { EXIT, runMain } from "./exit.js";
import { asJson, commandFlags, flagAs, orFlagExit } from "./flags.js";
import { baseUrl, compNamed, onProject, post, theProject } from "./fst-client.js";

export async function main(): Promise<void> {
  const { options } = commandFlags("goto", { values: ["project", "comp", "at", "seq"], booleans: ["json"] });
  const [t, seq] = orFlagExit(() => [flagAs(options, "at", (s) => parseTime(s)), flagAs(options, "seq", (s) => parseTime(s))] as const);
  if ((t === undefined) === (seq === undefined)) {
    console.error("Usage: descript goto --comp <name> (--at <comp time> | --seq <seq time>) [--project <id>] [--json]");
    process.exit(EXIT.error);
  }
  await onProject("goto", options, { comp: true });
  const comp = await compNamed(options.comp);
  const got = await post<GotoResponse>("/goto", { comp, t, seq });
  const url = baseUrl() + got.link;
  if (asJson()) console.log(JSON.stringify({ project: theProject(), ...got, link: url }, null, 2));
  else {
    console.log(`"${got.comp}" ${formatTimeHundredths(got.t)}: ${pagesSaid(got)}${got.open ? "" : ": no editor page has connected yet (after a restart of the server one takes some seconds)"}`);
    if (got.others.length) console.log(`it also plays at ${got.others.map(formatTimeHundredths).join(", ")}`);
    if (!got.followed) console.log(`to open one there: ${url}`);
  }
  if (!got.followed) process.exitCode = EXIT.refused;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) runMain(main);
