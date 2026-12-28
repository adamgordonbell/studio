/**
 * settle.ts — what is owed after a batch of edits: the episode's files in step with its project, checked, committed and pushed.
 *
 * Usage:
 *   descript settle [<episode folder> | <data.toml> | <episode number>] [--composition <name>] [--dry-run] [--no-push]
 *
 * Run it when a batch of edits is done, however they were made: in the editor, by a command, in the Descript app.
 *
 *   1. sync     the transcript and the drafts take the sequence's words (`descript sync`)
 *   2. pull     each draft takes what its composition plays now (`descript pull`)
 *   3. check    `descript check`. Anything but a clean pass ends it here, with nothing committed
 *   4. record   finish.json beside data.toml: fingerprints of the words, of the sound and of each heading's words, and
 *               how many Fix rows are open (lib/episode/finish.ts). It is about the composition `[release]` names in
 *               data.toml, or the only one, or --composition
 *   5. commit   the episode's own files, and no others: data.toml and the transcripts and drafts it names, the records of
 *               the last time in step (.in-step/), finish.json. What else is changed or staged is listed or left as it is
 *   6. push     the branch to the one it follows (--no-push leaves it)
 *
 * It refuses while the editor has edits of this project that are not saved, and ends where the project changed
 * under it. Run again with nothing new it commits nothing, and pushes what an earlier push did not get to. Read-only on Descript.
 *
 * --dry-run says what sync and pull would write, what has changed since the last time and which files would go into the
 * commit. It writes nothing, so it does not run the check, which would judge the files as they are now.
 *
 * Exit code 0 when all of it is done (or there was nothing to do), 1 when it stopped before the commit, 2 when something
 * failed, 3 when it is committed and not pushed.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { advice } from "../lib/command-line.js";
import { downloadMediaAudio } from "../lib/descript-api.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { changesSince, finishFile, localIso, nextFinish, printsOf, readFinish, writeFinish } from "../lib/episode/finish.js";
import { cutFromSources, type EpisodePointers } from "../lib/episode/pointers.js";
import { EpisodeGit } from "../lib/episode/settle-git.js";
import { stepCommand } from "../lib/episode/step-command.js";
import { RECORDS } from "../lib/episode/step-record.js";
import { readIgnores } from "../lib/fst/ignores.js";
import { Refused } from "../lib/refused.js";
import { resolveSequenceScope, scopedProject } from "../lib/sequence-scope.js";
import { openRow } from "../lib/tidy.js";
import { createBackup } from "../lib/transport/fetch.js";
import type { ResolvedProject } from "../lib/types.js";
import { formatTimeTenths } from "../lib/utils.js";
import { editorHolding } from "./editor-or-direct.js";
import { EXIT, runMain } from "./exit.js";
import { commandFlags } from "./flags.js";
import { episodeComposition, openEpisode } from "./open-episode.js";
import { resolveProjectId } from "./shared.js";
import { lookAt } from "./tidy.js";

/** The composition the record is about. */
function released(ptr: EpisodePointers, wanted: string | undefined): string {
  if (wanted || !ptr.release) return episodeComposition(ptr, wanted).name;
  if (!ptr.compositions.some((c) => c.name === ptr.release)) throw new Refused(`${ptr.dataToml}: [release] names composition "${ptr.release}", and no [[descript.composition]] does`);
  return ptr.release;
}

/** The editor's copy has to be the one that is saved. */
async function nothingUnsaved(projectId: string): Promise<void> {
  const open = await editorHolding(projectId), waiting = (open?.unsaved ?? 0) + (open?.inflightWrites ?? 0);
  if (waiting || open?.saving) throw new Refused(`Nothing was settled: the editor has ${waiting || "some"} edit(s) of this project that are not saved yet. Run this again when they are`);
}

/** They hold a project to its files, which the check has just done; and they say "not run" of a composition with no draft. */
const CHECKED: readonly string[] = ["comp-draft-missing", "seq-transcript-drift"];

/** The open Fix rows of the composition; null, and why, when they could not be counted. */
async function openFixes(project: ResolvedProject, comp: string, projectId: string, jwt: string): Promise<{ rows: string[] | null; why?: string }> {
  try {
    const { rows, notRun } = await lookAt(project, comp, { projectId, fetcher: (guid) => downloadMediaAudio(jwt, projectId, guid), ignores: readIgnores(projectId) });
    const not = notRun.filter((rule) => !CHECKED.includes(rule));
    if (not.length) return { rows: null, why: `not looked at: ${not.join(", ")}` };
    return { rows: rows.filter((r) => openRow(r) && r.tier === "fix").map((r) => `${r.compTime == null ? "" : `${formatTimeTenths(r.compTime)} `}${r.id} ${r.rule}: ${r.message}`) };
  } catch (e) {
    return { rows: null, why: (e as Error).message };
  }
}

/** The files that are the episode's, whether they are there or not. */
const filesOf = (ptr: EpisodePointers): string[] => [
  ptr.dataToml, finishFile(ptr.episodeDir),
  ...ptr.sources.flatMap((s) => s.transcript ?? []),
  ...ptr.compositions.flatMap((c) => [c.draft, c.transcript, path.join(ptr.episodeDir, RECORDS, `${encodeURIComponent(c.name)}.json`)]),
];

export async function main(): Promise<void> {
  const { positional, options } = commandFlags("settle", { values: ["composition"], booleans: ["dry-run", "no-push"] });
  const ptr = openEpisode(positional[0]), comp = released(ptr, options.composition), dry = options["dry-run"] === "true", name = path.basename(ptr.episodeDir);
  const git = EpisodeGit.at(ptr.episodeDir), { ours, outside } = git.within(filesOf(ptr));
  await nothingUnsaved(ptr.projectId);
  const { jwt, projectId } = await resolveProjectId(ptr.projectId), at = localIso(), { doc, headRef } = await createBackup(jwt, projectId, {});
  const built = ptr.compositions.filter((c) => doc.compositions.some((x) => x.name === c.name) && cutFromSources(ptr, c)).map((c) => c.name);
  if (!doc.compositions.some((c) => c.name === comp)) throw new Refused(`composition "${comp}" is not in the project`);

  /** one of the three, and the end of the run where it did not pass */
  const step = (what: string, file: string, ...args: string[]): void => {
    console.log(`\n── ${what} ──`);
    const code = stepCommand(file, ptr.dataToml, ...args);
    if (code !== 0) throw new Refused(dry ? `\n${what} would stop it here (exit ${code}, above). Nothing was written` : `\nStopped at ${what} (exit ${code}): nothing was committed. Put right what it says above, then ${advice("settle", ptr.dataToml)}`);
  };
  const dryRun = dry ? ["--dry-run"] : [];
  step("sync", "cli/sync-episode.ts", ...dryRun);
  for (const c of built) step(`pull ${c}`, "cli/pull-draft.ts", "--composition", c, ...(dry ? dryRun : ["--quiet-in-step"]));
  if (!dry) {
    step("check", "cli/check-episode.ts");
    await nothingUnsaved(projectId);
    if ((await createBackup(jwt, projectId, {})).headRef !== headRef) throw new Refused(`\nThe project was edited while it was being settled: nothing was committed. Run it again: ${advice("settle", ptr.dataToml)}`);
  }

  console.log(`\n── ${comp} ──`);
  const whole = resolveProject(doc), project = scopedProject(whole, resolveSequenceScope(whole, { composition: comp }));
  const { rows, why } = await openFixes(project, comp, projectId, jwt), was = readFinish(ptr.episodeDir);
  const now = { at, project: projectId, composition: comp, ...printsOf(project, comp), open_fix: rows?.length ?? null };
  const changes = changesSince(was, now), finish = nextFinish(was, now);
  console.log(`since the last time: ${changes.join("; ") || "nothing changed"}`);
  console.log(rows ? `open Fix rows: ${rows.length}${rows.map((r) => `\n  ${r}`).join("")}` : `open Fix rows: not counted (${why})`);
  if (!dry && finish !== was) writeFinish(ptr.episodeDir, finish);

  console.log("\n── commit ──");
  const files = git.changed(ours), others = git.othersIn(ptr.episodeDir, files), list = (fs: string[]) => fs.map((f) => `\n  ${f}`).join("");
  if (dry && finish !== was) files.push(...ours.filter((f) => path.basename(f) === "finish.json" && !files.includes(f)));
  if (outside.length) console.log(`in another repository, and not committed:${list(outside)}`);
  if (others.length) console.log(`not the episode's own by data.toml, and left as they are: ${others.length} file(s) in ${name}/${list(others.slice(0, 5))}${others.length > 5 ? "\n  …" : ""}`);
  if (dry) return void console.log(`${files.length ? `it would commit:${list(files)}\n(and what sync and pull would write, above)` : "nothing to commit but what sync and pull would write, above"}\nDry run: nothing was written, and the check was not run.`);
  if (files.length) console.log(`${git.commit(files, `${name}: settled ${comp}${changes.length ? `\n\n${changes.map((c) => c[0].toUpperCase() + c.slice(1)).join("\n")}` : ""}`)} ${name}: settled ${comp}${list(files)}`);
  else console.log("nothing to commit");

  const ahead = git.ahead();
  if (options["no-push"] === "true") return void console.log("not pushed (--no-push)");
  if (ahead === 0) return void console.log("nothing to push");
  const not = ahead === undefined ? "this branch follows none on a remote" : git.push();
  if (not === undefined) return void console.log(`pushed ${ahead} commit(s)`);
  console.error(`Committed, and not pushed: ${not}`);
  process.exit(EXIT.partial);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) runMain(main);
