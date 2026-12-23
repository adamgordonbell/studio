/**
 * lib/episode/legal-cut.ts — is a draft a clean cut of its transcript? The episode-format
 * tool's `draft lint --check legal`, the gate `descript sync` and `descript pull` hold a draft
 * to before they write it (a draft on disk is the only copy), and what `descript check` reports.
 *
 * The tool's exit status is not the verdict: it is 0 for a draft whose words are all in the
 * transcript but with pieces OUT OF PLACE (which a build cannot place). The gate refuses those.
 *
 * An episode's draft is held to each of its sources (`legalCut`): the labelled lines to the
 * interviews' transcripts, and the bare paragraphs, once there is a narration recording, to its
 * transcript, by their words alone (`narrationRun`). Its order in the draft is free and it is full
 * of retakes, so no piece of it is out of place: which take is meant is lib/episode/takes.ts's.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { draftModel } from "../build/draft-model.js";
import { wordKeys } from "../word-key.js";
import { allSources, bareLines, transcriptReader, type SourceRole, type Sources } from "./sources.js";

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
export const legalCutFiles = (draftPath: string, transcriptPath: string, spawn?: Spawn): LegalVerdict => verdictOf(runLegalCheck(draftPath, transcriptPath, spawn));

function verdictOf(r: LegalRun): LegalVerdict {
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
export const legalCutText = (draft: string, transcript: string, spawn?: Spawn): LegalVerdict => verdictOf(runOnText(draft, transcript, spawn));

function runOnText(draft: string, transcript: string, spawn?: Spawn): LegalRun {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "descript-legal-"));
  try {
    const t = path.join(tmp, "transcript.md");
    const d = path.join(tmp, "draft.md");
    fs.writeFileSync(t, transcript);
    fs.writeFileSync(d, draft);
    return runLegalCheck(d, t, spawn);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** A narration transcript as one run of words: a paragraph may be cut across its breaks. */
function narrationWords(transcript: string): string[] {
  const read = transcriptReader("narration");
  return draftModel(transcript).lines.filter((l) => read(l) !== undefined).flatMap((l) => l.pieces.flatMap((p) => wordKeys(p.text)));
}

/**
 * A draft's bare paragraphs against the narration's transcript, by their words. The interviews are
 * held to their transcript byte for byte, because their lines are copied out of it. A narration line
 * is written before it is recorded, so its punctuation and capitals are its writer's and the
 * transcript's are the transcriber's: what the two have to share is the words, each piece of a line
 * a run of them said in a row. The report is worded as the tool's is, so one reader takes both.
 */
export function narrationRun(draft: string, transcript: string, skip: ReadonlySet<number> = new Set()): LegalRun {
  const tape = ` ${narrationWords(transcript).join(" ")} `;
  const lines = draftModel(draft).lines.filter((l) => bareLines(l) !== undefined && l.pieces.length && !skip.has(l.first));
  const bad = lines.filter((l) => l.pieces.some((p) => !tape.includes(` ${wordKeys(p.text).join(" ")} `)));
  if (!bad.length) return { ran: true, status: 0, stdout: `LEGAL — all ${lines.length} kept lines say words the narration says in a row\n` };
  const shown = bad.map((l) => {
    const text = draft.slice(l.range.start, l.range.end).replace(/\s*\n\s*/g, " ");
    return `  line ${l.first} ${JSON.stringify(text.length > 90 ? `${text.slice(0, 87)}...` : text)}`;
  });
  return { ran: true, status: 1, stdout: `ILLEGAL — ${bad.length} narration line(s) say words the narration does not say in a row\n${shown.join("\n")}\n\n` };
}

/** The legal check of a draft on each kind of source it is cut from. `said`: lines (1-based) that are
 *  heard from a clip of no source (comp-plays.ts `saidApart`): no transcript has them, and none is asked. */
export function legalRuns(draft: string, sources: Sources<string>, said: readonly number[] = [], spawn?: Spawn): { role: SourceRole; run: LegalRun }[] {
  const skip = new Set(said.flatMap((first) => {
    const l = draftModel(draft).lines.find((x) => x.first === first);
    return l ? Array.from({ length: l.last - l.first + 1 }, (_, i) => first + i) : [];
  }));
  const asked = skip.size ? draft.split("\n").map((l, i) => (skip.has(i + 1) ? "" : l)).join("\n") : draft;
  const interviews = allSources(sources).filter((s) => s.role === "interview").map((s) => s.transcript);
  return [
    ...(interviews.length ? [{ role: "interview" as const, run: runOnText(asked, interviews.join("\n\n"), spawn) }] : []),
    ...(sources.narration ? [{ role: "narration" as const, run: narrationRun(draft, sources.narration.transcript, skip) }] : []),
  ];
}

/** Is a draft a clean cut of all its sources? One verdict: the first that is not, or the interview's. */
export function legalCut(draft: string, sources: Sources<string>, said: readonly number[] = [], spawn?: Spawn): LegalVerdict {
  const verdicts = legalRuns(draft, sources, said, spawn).map(({ role, run }): LegalVerdict => {
    const v = verdictOf(run);
    if (role === "interview") return v;
    return { ...v, ok: v.ran && run.ran && run.status === 0, line: `narration: ${v.line.replace(/; \d+ piece\(s\) out of place$/, "")}`, misplaced: [] };
  });
  return verdicts.find((v) => !v.ok) ?? verdicts[0];
}
