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
 * Direction matters: this makes the DRAFT follow the COMPOSITION. Edits of the draft that are not in the
 * composition yet are kept: the record of the last time the two were in step (lib/episode/step-record.ts)
 * tells them from the composition's. A line both sides changed so that they cannot be put side by side is
 * named, and nothing is written. With no record, a pull into a draft that was edited after the build is
 * refused. --force makes the draft say what the composition plays, and drops the draft's own edits.
 *
 * A line whose clip plays another place on the tape than the line would get from a build ends in a
 * `{@t}` that says which (lib/episode/takes.ts). A clip that plays no named sequence (an AI
 * voice's patch, a recording added by hand) is listed with its words, never written in.
 *
 * It needs each transcript in step with the sequence (run `descript sync` if not), and reads
 * the episode's data.toml for the project and the composition ↔ draft pairs. With one
 * composition there, --composition is optional. Read-only on Descript.
 *
 * The patched draft is judged before it is written, by the gate `descript sync` uses
 * (lib/episode/legal-cut.ts): one that would not be a legal cut is not written (--force writes it
 * anyway). Lines you wrote that were no cut before the pull do not stop it.
 * Exit code 0 when the draft has all the composition's edits afterwards (or already had), 1 when it was
 * refused, 2 when it could not look.
 */

import { adviceFrom } from "../lib/command-line.js";
import { pairNamed } from "../lib/episode/pointers.js";
import { compositionStage } from "../lib/episode/stage.js";
import { fetchStageLog } from "../lib/transport/history.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { commandFlags, filledIn } from "./flags.js";
import { resolveProjectId } from "./shared.js";
import { createBackup } from "../lib/transport/fetch.js";
import { episodeComposition, openEpisode } from "./open-episode.js";
import { cutFromSources } from "../lib/episode/pointers.js";
import { sourceMarkdown } from "../lib/episode/sequence-markdown.js";
import { sourceDrift } from "../lib/episode/chain-check.js";
import { legalCut, pullDecision } from "../lib/episode/legal-cut.js";
import { inStep, pullComposition, sourceTexts } from "../lib/episode/comp-plays.js";
import { readRecord, sinceRecord, writeRecord } from "../lib/episode/step-record.js";
import { onlyPins } from "../lib/episode/comp-to-draft.js";
import { changeLines, conflictLines, pullNotes, guessNotes } from "./check-rows.js";
import { EXIT, runMain } from "./exit.js";

const clip = (s: string, n = 150) => (s.length <= n ? s : `${s.slice(0, n / 2)} […] ${s.slice(-n / 2)}`);

export async function main(): Promise<void> {
  const { positional, options } = commandFlags("pull", { values: ["composition"], booleans: ["dry-run", "force", "after-edit", "quiet-in-step"] });
  const dryRun = "dry-run" in options;

  const ptr = openEpisode(positional[0]);
  const rel = (p: string) => path.relative(ptr.episodeDir, p) || p;
  const pair = episodeComposition(ptr, options.composition);
  const at = pairNamed(ptr, pair), say = adviceFrom("pull"), composition = pair.name;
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

  for (const s of sources) {
    if (sourceDrift(s, sourceMarkdown(doc, s)).differences === 0) continue;
    console.error(`The transcript of ${s.sequence ? `"${s.sequence}"` : "the sequence"} is not its text any more: run ${say("sync", at.episode)} first.`);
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
  const notes = [...pullNotes(r, at), ...guessNotes(r.guessed)];
  /** May this draft be written? A line that was no cut before the pull may not be on tape yet, and does not
   *  stop it: only what the pull made no cut does. */
  const judge = (text: string, saidInDraft: number[]) => {
    const apart = (b: string) => b.replace(/^\s*line \d+ /, "");
    const own = new Set(legalCut(draft, sources, r.saidInDraft).bad.map(apart));
    const judged = legalCut(text, sources, saidInDraft);
    const bad = judged.bad.filter((b) => !own.has(apart(b)));
    const names = { draft: rel(pair.draft), transcript: ptr.sources.map((s) => rel(s.transcript ?? "")).join(" and ") };
    if (judged.bad.length && !bad.length) return { write: true, exit: 0, message: `Written. ${judged.bad.length} piece(s) of the draft are not on its transcripts, as before: ${say("check", at.episode, { flags: { offline: true } })} lists them.` };
    const d = pullDecision({ ...judged, ok: !bad.length, bad }, "force" in options, names);
    return { ...d, message: filledIn(d.message) };
  };
  if (r.draft === draft) {
    writeRecord(ptr, pair.name, draft);
    if ("quiet-in-step" in options && inStep(r)) return;
    for (const n of notes) console.log(n);
    if (!inStep(r)) return console.log(`\nNothing a pull can write: ${rel(pair.draft)} is not in step, but not because of an edit to "${pair.name}" (above).`);
    console.log(`\nIn step already: ${rel(pair.draft)} says what "${pair.name}" plays${r.fillersLeft ? ` (apart from ${r.fillersLeft} place(s) where only fillers were cut)` : ""}.`);
    return;
  }
  // The record tells the composition's edits from the draft's own. --after-edit: the caller changed the
  // project under a draft that was in step (lib/episode/follow.ts), so every difference is that edit's.
  const recorded = "force" in options || "after-edit" in options ? undefined : readRecord(ptr, pair.name);
  if (recorded !== undefined && recorded !== draft) {
    const s = await sinceRecord(doc, sources, pair.name, recorded, draft);
    if (s.moved === "conflict") {
      console.error(`\n${s.both.length} place(s) were edited in ${rel(pair.draft)} and in "${pair.name}" since they were last in step:`);
      for (const l of conflictLines(s.both)) console.error(l);
      console.error(`Not written. Give each of those lines of the draft the composition's words, pull, and then edit it again.\nOr take one side whole: ${say("pull", at.episode, { flags: { composition, force: true } })} the composition's, ${say("apply", at.episode, { flags: { composition, restore: true } })} the draft's.`);
      process.exit(EXIT.refused);
    }
    if (s.theirs.length) {
      console.log(`\n${s.theirs.length} edit(s) of "${pair.name}" since the two were last in step, to take into the draft:`);
      for (const l of changeLines(s.theirs)) console.log(l);
    } else console.log(`\n"${pair.name}" has no edit that ${rel(pair.draft)} has not.`);
    if (s.mine.length) {
      console.log(`\n${s.mine.length} edit(s) of the draft that "${pair.name}" does not play yet, kept as they are (${say("apply", at.episode, { flags: { composition } })} puts them in, ${say("pull", at.episode, { flags: { composition, force: true } })} drops them):`);
      for (const l of changeLines(s.mine)) console.log(l);
    }
    for (const n of [...pullNotes({ ...r, headings: [] }, at), ...guessNotes(r.guessed)]) console.log(n);
    // the end of what is printed says how it went and what is left, for whoever reads only that
    const left = s.mine.length ? `\n${s.mine.length} edit(s) of the draft are not in "${pair.name}" yet: ${say("apply", at.episode, { flags: { composition } })} puts them in.` : "";
    if (dryRun) {
      console.log(`\n--dry-run: nothing written. ${s.theirs.length} edit(s) of "${pair.name}" would be taken into ${rel(pair.draft)}.${left}`);
      return;
    }
    if (s.draft === draft) console.log(`\nNothing to write: ${rel(pair.draft)} has every edit of "${pair.name}".${left}`);
    else {
      const { saidInDraft } = await pullComposition(structuredClone(doc), sources, pair.name, s.draft);
      const d = judge(s.draft, saidInDraft);
      if (!d.write) {
        console.error(`\n${d.message}`);
        process.exit(d.exit);
      }
      fs.writeFileSync(pair.draft, s.draft);
      console.log(`\n${d.message}${left}`);
    }
    writeRecord(ptr, pair.name, s.played);
    return;
  }
  console.log(`\n${rel(pair.draft)}: ${r.changes.length} line(s) and ${r.headings.length} heading(s) changed to follow the composition${r.fillersLeft ? `; ${r.fillersLeft} filler-only cut(s) left as written` : ""}`);
  for (const c of r.changes) {
    console.log(`  line ${c.line}`);
    console.log(`    - ${clip(c.before)}`);
    for (const l of c.after) console.log(`    + ${clip(l)}`);
  }
  for (const n of notes) console.log(n);
  // Which side moved? A composition nothing has touched since its build (lib/episode/stage.ts)
  // cannot be the one that changed: the difference is an edit to the DRAFT, and writing the
  // composition's words over it would undo that edit without a word.
  // With a record there is no need to ask: the draft is as it was, so the edit is the composition's.
  // A pull that only writes pins undoes nothing: the words are the draft's own.
  const asks = recorded === undefined && !("after-edit" in options) && !(onlyPins(r.changes) && r.headings.length === 0);
  const draftLed = asks && compositionStage(await fetchStageLog(jwt, projectId), pair.name).state === "rebuildable";
  const build = say("build", projectId, { flags: { draft: pair.draft, name: composition, replace: true } });
  if (draftLed) console.log(`\n"${pair.name}" has not been edited since it was built, so these are edits to the draft, not to the composition.\nTo apply them: ${build}`);
  if (dryRun) {
    console.log(`\n--dry-run: nothing written. ${r.changes.length} line(s) and ${r.headings.length} heading(s) of ${rel(pair.draft)} differ from the composition${draftLed ? `, by edits of the draft that a pull would undo: ${build} applies them` : ": a pull writes what it plays"}.`);
    return;
  }
  if (draftLed && !("force" in options)) {
    console.error(`\nNot written: a pull would undo those draft edits. ${build} applies them; ${say("pull", at.episode, { flags: { composition, force: true } })} writes the composition's words over them anyway.`);
    process.exit(EXIT.refused);
  }
  // Judge the result before it replaces the draft: a moved or repeated clip can come out as a
  // line the draft format has no legal way to write, and the draft on disk is the only copy.
  const d = judge(r.draft, r.saidInDraft);
  if (d.write) {
    fs.writeFileSync(pair.draft, r.draft);
    writeRecord(ptr, pair.name, r.draft);
  }
  (d.write ? console.log : console.error)(`\n${d.message}`);
  process.exit(d.exit);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) runMain(main);
