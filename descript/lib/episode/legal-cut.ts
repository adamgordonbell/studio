/**
 * lib/episode/legal-cut.ts — is a draft a clean cut of its transcript? The episode-format
 * tool's `draft lint --check legal`, the gate `descript sync` and `descript pull` hold a draft
 * to before they write it (a draft on disk is the only copy).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const STUDIO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

export interface LegalVerdict {
  ok: boolean;
  /** the tool's first line, with the pieces out of place when there are any */
  line: string;
  out: string;
}

/** The legal check on two files: passed with nothing out of place. */
export function legalCutFiles(draftPath: string, transcriptPath: string): LegalVerdict {
  const r = spawnSync("uv", ["run", "--quiet", "--project", path.join(STUDIO, "episode-format"), "episode-format", "draft", "lint", "--check", "legal", draftPath, "--anchor", transcriptPath], { encoding: "utf8" });
  if (r.error || r.status === null || r.status === 2) return { ok: false, line: r.error ? `could not run uv (${r.error.message})` : (r.stderr || r.stdout).trim(), out: "" };
  const misplaced = /(\d+) piece\(s\) out of place/.exec(r.stdout);
  return { ok: r.status === 0 && !misplaced, line: r.stdout.split("\n")[0] + (misplaced ? `; ${misplaced[1]} piece(s) out of place` : ""), out: r.stdout };
}

/** The same on texts, through a temp folder. */
export function legalCutText(draft: string, transcript: string): LegalVerdict {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "descript-legal-"));
  try {
    const t = path.join(tmp, "transcript.md");
    const d = path.join(tmp, "draft.md");
    fs.writeFileSync(t, transcript);
    fs.writeFileSync(d, draft);
    return legalCutFiles(d, t);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
