/**
 * watch-applied-edits.ts — in the exact tier, `applyEdits` tells test/applied-edits.ts of every call
 * (a vite plugin, vitest.config.ts).
 *
 * The wrapper goes on as the module is loaded. `vi.mock` would do it too, but a mock is set up again
 * for each test file, so the files could not share a worker's loaded modules.
 */
import path from "node:path";
import type { Plugin } from "vitest/config";

const DECLARED = "export function applyEdits(";

export const watchAppliedEdits = (root: string): Plugin => ({
  name: "watch-applied-edits",
  enforce: "pre",
  transform(code, id) {
    if (id !== path.join(root, "lib/store/apply-edits.ts")) return;
    // the check must never be off without anyone knowing
    if (code.split(DECLARED).length !== 2) throw new Error(`watch-applied-edits: ${id} no longer has one "${DECLARED}"`);
    const watched = code.replace(DECLARED, "function applyEditsItself(");
    return { code: `${watched}\nimport { watched } from ${JSON.stringify(path.join(root, "test/applied-edits.ts"))};\nexport const applyEdits = watched(applyEditsItself);\n`, map: null };
  },
});
