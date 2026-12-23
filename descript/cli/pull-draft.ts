/**
 * pull-draft.ts — Carry an edit made on a composition back into its draft (the reverse of build).
 *
 * Usage:
 *   descript pull [<episode folder> | <data.toml> | <episode number>] [--composition <name>] [--dry-run] [--force]
 *
 * `build` makes the composition from the draft. When the composition itself was edited (a
 * clip trimmed, extended, deleted or moved in FST or the Descript app), the draft no longer
 * says what it plays. This patches the draft where they differ (lib/episode/comp-to-draft.ts):
 * words the composition stopped playing leave the line, words it now plays join it, the
 * composition's headings (its markers) are added, moved, reworded and taken out (a line with a marker
 * inside it is split there: lib/episode/headings.ts), and everything else stays byte for byte. New text is copied from the transcript, so the draft
 * stays a legal cut. Fillers cut from the composition stay in the draft.
 *
 * Direction matters: this makes the DRAFT follow the COMPOSITION. If you edited the draft and
 * have not built yet, running this undoes those edits. Use --dry-run to see what it would do.
 *
 * A narration line whose clip plays another take than the line would get from a build ends in a
 * `{@t}` that says which (lib/episode/takes.ts). A clip that plays no named sequence (an AI
 * voice's patch, a recording added by hand) is listed with its words, never written in.
 *
 * It needs each transcript in step with the sequence (run `descript sync` if not), and reads
 * the episode's data.toml for the project and the composition ↔ draft pairs. With one
 * composition there, --composition is optional. Read-only on Descript.
 *
 * The patched draft is judged before it is written, by the gate `descript sync` uses
 * (lib/episode/legal-cut.ts): one that would not be a legal cut, or has pieces out of place, is
 * not written (--force writes it anyway).
 * Exit code 0 when the draft is in step afterwards (or already was), 1 when the patched draft
 * fails the legal check, 2 when it could not look or the legal check could not run.
 */

import { compositionStage } from "../lib/episode/stage.js";
import { fetchStageLog } from "../lib/transport/history.js";
import fs from "node:fs";
import path from "node:path";

import { commandFlags } from "./flags.js";
import { resolveProjectId } from "./shared.js";
import { createBackup } from "../lib/transport/fetch.js";
import { episodeComposition, openEpisode } from "./open-episode.js";
import { cutFromSources } from "../lib/episode/pointers.js";
import { allSources } from "../lib/episode/sources.js";
import { sourceMarkdown } from "../lib/episode/sequence-markdown.js";
import { syncText } from "../lib/episode/sync-text.js";
import { legalCut, pullDecision } from "../lib/episode/legal-cut.js";
import { inStep, pullComposition, sourceTexts } from "../lib/episode/comp-plays.js";
import { pullNotes } from "./check-rows.js";
import { EXIT, runMain } from "./exit.js";

const clip = (s: string, n = 150) => (s.length <= n ? s : `${s.slice(0, n / 2)} […] ${s.slice(-n / 2)}`);

async function main() {
  const { positional, options } = commandFlags({ values: ["composition"], booleans: ["dry-run", "force", "after-edit", "quiet-in-step"] });
  const dryRun = "dry-run" in options;

  const ptr = openEpisode(positional[0]);
  const rel = (p: string) => path.relative(ptr.episodeDir, p) || p;
  const pair = episodeComposition(ptr, options.composition);
  const sources = sourceTexts(ptr);
  if (!sources || !fs.existsSync(pair.draft)) {
    console.error(`Missing the draft or a sequence's transcript (named in ${ptr.dataToml})`);
    process.exit(EXIT.error);
  }
  if (!cutFromSources(ptr, pair)) {
    console.error(`${rel(pair.draft)} is cut from ${rel(pair.transcript)}, not from the sequence's transcript, so what the composition plays cannot be written into it.`);
    process.exit(EXIT.error);
  }

  console.log(`Episode: ${ptr.dataToml}`);
  const { jwt, projectId } = await resolveProjectId(ptr.projectId);
  const { doc, project: info } = await createBackup(jwt, projectId, {});
  console.log(`Project: "${info.name}"  composition "${pair.name}" → ${rel(pair.draft)}`);

  for (const s of allSources(sources)) {
    if (syncText(s.transcript, sourceMarkdown(doc, s), undefined, s.role).differences === 0) continue;
    console.error(`The transcript of ${s.sequence ? `"${s.sequence}"` : "the sequence"} is not its text any more: run \`descript sync\` first.`);
    process.exit(EXIT.error);
  }
  const draft = fs.readFileSync(pair.draft, "utf8");
  let r;
  try {
    r = await pullComposition(doc, sources, pair.name, draft);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(EXIT.error);
  }
  const notes = pullNotes(r);
  if (r.draft === draft) {
    if ("quiet-in-step" in options && inStep(r)) return;
    for (const n of notes) console.log(n);
    if (!inStep(r)) return console.log(`\nNothing a pull can write: ${rel(pair.draft)} is not in step, but not because of an edit to "${pair.name}" (above).`);
    console.log(`\nIn step already: ${rel(pair.draft)} says what "${pair.name}" plays${r.fillersLeft ? ` (apart from ${r.fillersLeft} place(s) where only fillers were cut)` : ""}.`);
    return;
  }
  console.log(`\n${rel(pair.draft)}: ${r.changes.length} line(s) and ${r.headings.length} heading(s) changed to follow the composition${r.fillersLeft ? `; ${r.fillersLeft} filler-only cut(s) left as written` : ""}`);
  for (const c of r.changes) {
    console.log(`  line ${c.line}`);
    console.log(`    - ${clip(c.before)}`);
    for (const l of c.after) console.log(`    + ${clip(l)}`);
  }
  if (r.ambiguous.length) {
    console.log(`  ${r.ambiguous.length} new piece(s) whose words occur more than once:`);
    for (const n of r.ambiguous) console.log(`    line ${n.line} ${JSON.stringify(clip(n.piece, 70))} — ${n.note}`);
  }
  for (const n of notes) console.log(n);
  // Which side moved? A composition nothing has touched since its build (lib/episode/stage.ts)
  // cannot be the one that changed: the difference is an edit to the DRAFT, and writing the
  // composition's words over it would undo that edit without a word.
  const log = await fetchStageLog(jwt, projectId);
  const stage = compositionStage(log, pair.name);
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
    process.exit(EXIT.refused);
  }
  // Judge the result before it replaces the draft: a moved or repeated clip can come out as a
  // line the draft format has no legal way to write, and the draft on disk is the only copy.
  const v = legalCut(r.draft, sources, r.saidInDraft);
  const d = pullDecision(v, "force" in options, { draft: rel(pair.draft), transcript: allSources(ptr.sources).map((s) => rel(s.transcript ?? "")).join(" and ") });
  if (d.write) fs.writeFileSync(pair.draft, r.draft);
  (d.write ? console.log : console.error)(`\n${d.message}`);
  process.exit(d.exit);
}

runMain(main);
