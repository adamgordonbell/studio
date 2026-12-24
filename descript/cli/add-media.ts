/**
 * add-media.ts — add recordings to an EXISTING project, as their own sequence and a composition from
 * it. Existing tracks, sequences and compositions are untouched. Same code path as `create`
 * (cli/create-project.ts --into).
 *
 * Usage:
 *   descript add-media <project-id> <sequence-name> [--speakers name1,name2] <file1> [file2 ...]
 *   descript add-media <project-id> <sequence-name> --from <source project> [--speakers name1,name2] <recording name> [...]
 *   descript add-media c9d50667-... "Narration" --speakers "Host narration" narration_enhanced.auph.wav
 *
 * Files are uploaded and transcribed. With --from, the recordings are another project's, each picked by
 * its name (exact, else the only one containing it): Descript copies the sound, and the words, speaker
 * and loudness come from that project's document, which is only read.
 *
 * Edits are live. The project is backed up first, and a step the save gate refuses is not sent.
 */

import { fileURLToPath } from "node:url";

import { commandFlags } from "./flags.js";
import { EXIT, runMain } from "./exit.js";

export async function main(): Promise<void> {
  const { positional: [project, name, ...recordings], options } = commandFlags("add-media", { values: ["from", "speakers"] });
  if (!project || !name || recordings.length === 0) {
    console.error('Usage: descript add-media <project-id> <sequence-name> [--speakers "Name"] <file1> [file2 ...]\n' +
      '       descript add-media <project-id> <sequence-name> --from <source project> [--speakers "Name"] <recording name> [...]');
    process.exit(EXIT.error);
  }
  const passed = (["from", "speakers"] as const).flatMap((f) => (options[f] ? [`--${f}`, options[f]] : []));
  // argv[1] stays this file, so create-project's own "run if invoked directly" guard doesn't fire too.
  process.argv = [process.argv[0], process.argv[1], name, "--into", project, ...passed, ...recordings];
  await (await import("./create-project.js")).main();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runMain(main);
}
