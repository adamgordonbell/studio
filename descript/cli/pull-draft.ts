/**
 * pull-draft.ts — Carry an edit made on a composition back into its draft (the reverse of build).
 *
 * Usage:
 *   descript pull [<episode folder> | <data.toml> | <episode number>] [--composition <name>] [--dry-run] [--force]
 *
 * `build` makes the composition from the draft. When the composition itself was edited (a
 * clip trimmed, extended, deleted or moved in FST or the Descript app), the draft no longer
 * says what it plays. This patches the draft where they differ (lib/episode/comp-to-draft.ts):
 * words the composition stopped playing leave the line, words it now plays join it, and
 * everything else stays byte for byte. New text is copied from the transcript, so the draft
 * stays a legal cut. Fillers cut from the composition stay in the draft.
 *
 * Direction matters: this makes the DRAFT follow the COMPOSITION. If you edited the draft and
 * have not built yet, running this undoes those edits. Use --dry-run to see what it would do.
 *
 * It needs the transcript in step with the sequence (run `descript sync` if not), and reads
 * the episode's data.toml for the project and the composition ↔ draft pairs. With one
 * composition there, --composition is optional. Read-only on Descript.
 *
 * The patched draft is judged before it is written: one that would not be a legal cut is not
 * written (--force writes it anyway).
 * Exit code 0 when the draft is in step afterwards (or already was), 1 when the patched draft
 * fails the legal check, 2 when it could not look.
 */

import { compositionStage } from "../lib/episode/stage.js";
import { fetchStageLog } from "../lib/transport/history.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { parseArgs, resolveProjectId } from "./shared.js";
import { createBackup } from "../lib/transport/fetch.js";
import { findDataToml, loadEpisodePointers } from "../lib/episode/pointers.js";
import { sequenceMarkdown } from "../lib/episode/sequence-markdown.js";
import { syncText } from "../lib/episode/sync-text.js";
import { pullComposition } from "../lib/episode/comp-plays.js";

const STUDIO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const cwd = process.env.STUDIO_CWD ?? process.cwd();
const clip = (s: string, n = 150) => (s.length <= n ? s : `${s.slice(0, n / 2)} […] ${s.slice(-n / 2)}`);

async function main() {
  const { positional, options } = parseArgs(process.argv.slice(2), ["composition"]);
  const dryRun = "dry-run" in options;

  let ptr;
  try {
    ptr = loadEpisodePointers(findDataToml(positional[0], cwd));
  } catch (e) {
    console.error((e as Error).message);
    process.exit(2);
  }
  const rel = (p: string) => path.relative(ptr.episodeDir, p) || p;
  const wanted = options.composition;
  const pairs = ptr.compositions.filter((c) => !wanted || c.name === wanted);
  if (pairs.length !== 1) {
    console.error(pairs.length ? `${ptr.dataToml} names ${pairs.length} compositions (${pairs.map((c) => c.name).join(", ")}): pass --composition <name>` : `${ptr.dataToml} names no composition${wanted ? ` "${wanted}"` : ""}`);
    process.exit(2);
  }
  const pair = pairs[0];
  const transcriptPath = pair.transcript ?? ptr.sequenceTranscript;
  if (!transcriptPath || !fs.existsSync(transcriptPath) || !fs.existsSync(pair.draft)) {
    console.error(`Missing the draft or its transcript (named in ${ptr.dataToml})`);
    process.exit(2);
  }

  console.log(`Episode: ${ptr.dataToml}`);
  const { jwt, projectId } = await resolveProjectId(ptr.projectId);
  const { doc, project: info } = await createBackup(jwt, projectId, {});
  console.log(`Project: "${info.name}"  composition "${pair.name}" → ${rel(pair.draft)}`);

  const transcript = fs.readFileSync(transcriptPath, "utf8");
  if (syncText(transcript, sequenceMarkdown(doc, ptr.sequenceName, {})).differences > 0) {
    console.error(`${rel(transcriptPath)} is not the sequence's text any more: run \`descript sync\` first.`);
    process.exit(2);
  }
  const draft = fs.readFileSync(pair.draft, "utf8");
  let r;
  try {
    r = pullComposition(doc, ptr.sequenceName, pair.name, transcript, draft);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(2);
  }
  if (r.changes.length === 0) {
    if ("quiet-in-step" in options) return;
    console.log(`\nIn step already: ${rel(pair.draft)} says what "${pair.name}" plays${r.fillersLeft ? ` (apart from ${r.fillersLeft} place(s) where only fillers were cut)` : ""}.`);
    return;
  }
  console.log(`\n${rel(pair.draft)}: ${r.changes.length} line(s) changed to follow the composition${r.fillersLeft ? `; ${r.fillersLeft} filler-only cut(s) left as written` : ""}`);
  for (const c of r.changes) {
    console.log(`  line ${c.line}`);
    console.log(`    - ${clip(c.before)}`);
    for (const l of c.after) console.log(`    + ${clip(l)}`);
  }
  if (r.ambiguous.length) {
    console.log(`  ${r.ambiguous.length} new piece(s) whose words occur more than once:`);
    for (const n of r.ambiguous) console.log(`    line ${n.line} ${JSON.stringify(clip(n.piece, 70))} — ${n.note}`);
  }
  // Which side moved? A composition nothing has touched since its build (lib/episode/stage.ts)
  // cannot be the one that changed: the difference is an edit to the DRAFT, and writing the
  // composition's words over it would undo that edit without a word.
  const log = await fetchStageLog(jwt, projectId);
  const stage = compositionStage(log.commits, pair.name, { partial: log.partial });
  // --after-edit: the caller just changed the project under a draft that was in step
  // (lib/episode/follow.ts), so the difference is that edit's and the draft follows.
  const draftLed = stage.state === "rebuildable" && !("after-edit" in options);
  if (draftLed) console.log(`\n"${pair.name}" has not been edited since it was built, so these are edits to the draft, not to the composition.\nTo apply them: descript build --draft ${rel(pair.draft)} --name ${pair.name} --replace`);
  if (dryRun) {
    console.log(`\n--dry-run: nothing written`);
    return;
  }
  if (draftLed && !("force" in options)) {
    console.error(`\nNot written: a pull would undo those draft edits. --force writes the composition's words over them anyway.`);
    process.exit(1);
  }
  // Judge the result before it replaces the draft: a moved or repeated clip can come out as a
  // line the draft format has no legal way to write, and the draft on disk is the only copy.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "descript-pull-"));
  const candidate = path.join(tmp, path.basename(pair.draft));
  fs.writeFileSync(candidate, r.draft);
  const v = spawnSync("uv", ["run", "--quiet", "--project", path.join(STUDIO, "episode-format"), "episode-format", "draft", "lint", "--check", "legal", candidate, "--anchor", transcriptPath], { encoding: "utf8" });
  fs.rmSync(tmp, { recursive: true, force: true });
  const verdict = v.stdout.split("\n")[0] || v.stderr.trim();
  if (v.status !== 0 && !("force" in options)) {
    console.error(`\nNot written: the draft would no longer be a clean cut of ${rel(transcriptPath)}.\n  ${verdict}\nThe composition plays something a draft cannot say in order (a moved or repeated clip). --force writes it anyway.`);
    process.exit(1);
  }
  fs.writeFileSync(pair.draft, r.draft);
  console.log(`\nWritten. ${verdict.split(" — ")[0]}: ${rel(pair.draft)} is a clean cut of ${rel(transcriptPath)}`);
  process.exit(v.status === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(2);
});
