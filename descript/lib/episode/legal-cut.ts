/**
 * lib/episode/legal-cut.ts — is a draft a clean cut of its transcript? The episode-format
 * tool's `draft lint --check legal`, the gate `descript sync` and `descript pull` hold a draft
 * to before they write it (a draft on disk is the only copy), and what `descript check` reports.
 *
 * The tool's exit status is not the verdict: it is 0 for a draft whose words are all in the
 * transcript but with pieces OUT OF PLACE (which a build cannot place). The gate refuses those.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const STUDIO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** What the tool said, or why it said nothing (no uv on this machine, a usage error, a crash). */
export type LegalRun = { ran: false; why: string } | { ran: true; status: number; stdout: string };

/** The one part of spawnSync used here; tests stand in for it. When the program cannot be
 *  started at all, `stdout` and `stderr` are null, whatever Node's types say. */
export type Spawn = (cmd: string, args: string[]) => { status: number | null; stdout: string | null; stderr: string | null; error?: Error };

const run: Spawn = (cmd, args) => spawnSync(cmd, args, { encoding: "utf8" });

/** Run the legal check on two files. */
export function runLegalCheck(draftPath: string, transcriptPath: string, spawn: Spawn = run): LegalRun {
  const r = spawn("uv", ["run", "--quiet", "--project", path.join(STUDIO, "episode-format"), "episode-format", "draft", "lint", "--check", "legal", draftPath, "--anchor", transcriptPath]);
  if (r.error) return { ran: false, why: `could not run uv (${r.error.message})` };
  const stdout = r.stdout ?? "";
  // a verdict always says something on stdout: a failure without one is a crash
  if (r.status === null || r.status === 2 || (r.status !== 0 && !stdout.trim())) return { ran: false, why: (r.stderr || stdout).trim() || `the legal check stopped with no output (exit ${r.status ?? "by a signal"})` };
  return { ran: true, status: r.status, stdout };
}

/** The indented lines under a heading of the tool's report, to the next blank line. */
export function reportSection(stdout: string, heading: RegExp): string[] {
  const out = stdout.split("\n");
  const i = out.findIndex((l) => heading.test(l));
  if (i === -1) return [];
  const end = out.findIndex((l, k) => k > i && l.trim() === "");
  return out.slice(i + 1, end === -1 ? undefined : end).filter((l) => l.startsWith("  "));
}

/** The pieces the transcript does not have at that spot, one line each. */
export const outOfPlace = (stdout: string): string[] => reportSection(stdout, /piece\(s\) out of place/);

export interface LegalVerdict {
  /** the check ran, and passed with nothing out of place */
  ok: boolean;
  /** false: the check could not run, and `line` says why */
  ran: boolean;
  /** the tool's first line, with the number of pieces out of place when there are any */
  line: string;
  /** the pieces out of place */
  misplaced: string[];
}

/** The legal check on two files: passed with nothing out of place. */
export function legalCutFiles(draftPath: string, transcriptPath: string, spawn?: Spawn): LegalVerdict {
  const r = runLegalCheck(draftPath, transcriptPath, spawn);
  if (!r.ran) return { ok: false, ran: false, line: r.why, misplaced: [] };
  const misplaced = outOfPlace(r.stdout);
  const head = r.stdout.split("\n").find((l) => l.trim()) ?? "";
  return { ok: r.status === 0 && misplaced.length === 0, ran: true, line: head + (misplaced.length ? `; ${misplaced.length} piece(s) out of place` : ""), misplaced };
}

/** What `descript pull` does with a pulled draft: write it or not, its exit code, what it says. */
export function pullDecision(v: LegalVerdict, force: boolean, names: { draft: string; transcript: string }): { write: boolean; exit: 0 | 1 | 2; message: string } {
  if (v.ok) return { write: true, exit: 0, message: `Written. ${v.line.split(" — ")[0]}: ${names.draft} is a clean cut of ${names.transcript}` };
  const why = [v.line, ...v.misplaced].map((l) => `  ${l}`).join("\n");
  if (force) return { write: true, exit: 1, message: `Written (--force), though ${v.ran ? `${names.draft} is not a clean cut of ${names.transcript}` : "the legal check could not run"}:\n${why}` };
  if (!v.ran) return { write: false, exit: 2, message: `Not written: the legal check could not run, so nothing says the draft would still be a clean cut of ${names.transcript}.\n${why}\n--force writes it unchecked.` };
  return { write: false, exit: 1, message: `Not written: the draft would no longer be a clean cut of ${names.transcript}.\n${why}\nThe composition plays something a draft cannot say in order (a moved or repeated clip), or the draft already had a piece out of place (\`descript check --offline\` lists those). --force writes it anyway.` };
}

/** The same on texts, through a temp folder. */
export function legalCutText(draft: string, transcript: string, spawn?: Spawn): LegalVerdict {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "descript-legal-"));
  try {
    const t = path.join(tmp, "transcript.md");
    const d = path.join(tmp, "draft.md");
    fs.writeFileSync(t, transcript);
    fs.writeFileSync(d, draft);
    return legalCutFiles(d, t, spawn);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
