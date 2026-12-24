#!/usr/bin/env tsx
/**
 * level.ts — how loud each speaker's track is over a stretch of the sequence, as edited and as recorded.
 * Read-only; the project is the one the editor has loaded, unsaved edits and all. `--project <id>` refuses
 * any other; without it the first line says which it is (`--json`: `project`).
 *
 *   descript level --from <seq time> --to <seq time> [--speaker <name>] [--comp <name>] [--step <seconds>] [--project <id>] [--json]
 *
 * For each speaker (or the one named): the mutes in the stretch, with the loudest sample recorded under each
 * and what plays there now; a character a step for its loudest moment as recorded and, under it, as edited,
 * so a mute is loud over silent; and the track's words, each played, under the other speaker, cut into by a
 * clip edge, or under a silence. Both rows are on the sequence's clock. A silence a spread put in has
 * nothing recorded under it.
 *
 * `--step` is made so that about 40 fit when left out. `--comp` names the sequence by a composition that
 * plays it: needed only when the project has several.
 * `--json`: levels are of samples from -1 to 1, times are seconds, null is where nothing is recorded.
 *
 * Times: seconds, m:ss.s or h:mm:ss.s, in the sequence, as `mute` takes them.
 */
import { fileURLToPath } from "node:url";
import type { LevelResponse } from "../lib/fst/routes.js";
import { levelLines } from "../lib/level-text.js";
import { parseTime } from "../lib/utils.js";
import { EXIT, runMain } from "./exit.js";
import { asJson, commandFlags, flagAs, numFlag, orFlagExit } from "./flags.js";
import { get, onProject, theProject } from "./fst-client.js";

const STEPS = 40;
/** The shortest round step that `STEPS` of cover the stretch. */
export function stepFor(seconds: number): number {
  for (let unit = 0.01; ; unit *= 10) {
    const n = [1, 2, 5].find((k) => k * unit * STEPS >= seconds - 1e-6);
    if (n) return Number((n * unit).toFixed(2));
  }
}

export async function main(): Promise<void> {
  const { options } = commandFlags("level", { values: ["project", "from", "to", "speaker", "comp", "step"], booleans: ["json"] });
  const [from, to, step] = orFlagExit(() => [flagAs(options, "from", (s) => parseTime(s)), flagAs(options, "to", (s) => parseTime(s)), numFlag(options, "step", { above: 0 })] as const);
  if (from === undefined || to === undefined || to <= from) {
    console.error("Usage: descript level --from <seq time> --to <seq time> [--speaker <name>] [--comp <name>] [--step <seconds>] [--project <id>] [--json]");
    process.exit(EXIT.error);
  }
  await onProject("level", options, { comp: false });
  const query = new URLSearchParams({ s0: String(from), s1: String(to), step: String(step ?? stepFor(to - from)) });
  if (options.speaker) query.set("speaker", options.speaker);
  if (options.comp) query.set("comp", options.comp);
  const got = await get<LevelResponse>(`/level?${query.toString()}`);
  console.log(asJson() ? JSON.stringify({ project: theProject(), ...got }, null, 2) : levelLines(got).join("\n"));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) runMain(main);
