/**
 * add-media.ts — add audio/video files to an EXISTING project: upload, transcribe, then build
 * their own sequence and a composition from it. Existing tracks, sequences and compositions are
 * untouched. Same code path as `create` (cli/create-project.ts --into).
 *
 * Usage:
 *   descript add-media <project-id> <composition-name> [--speakers name1,name2] <file1> [file2 ...]
 *   descript add-media c9d50667-... "Narration" --speakers "Host narration" narration_enhanced.auph.wav
 *
 * Edits are live. The project is backed up first, and a step the save gate refuses is not sent.
 */

import { commandFlags } from "./flags.js";
import { EXIT } from "./exit.js";

const { positional: [project, compName, ...files], options } = commandFlags({ values: ["speakers"] });
if (!project || !compName || files.length === 0) {
  console.error('Usage: descript add-media <project-id> <composition-name> [--speakers "Name"] <file1> [file2 ...]');
  process.exit(EXIT.error);
}
// argv[1] stays this file, so create-project's own "run if invoked directly" guard doesn't fire too.
process.argv = [process.argv[0], process.argv[1], compName, "--into", project, ...(options.speakers ? ["--speakers", options.speakers] : []), ...files];
import("./create-project.js")
  .then(({ main }) => main())
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
