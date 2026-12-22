#!/usr/bin/env tsx
/**
 * insert-words.ts — add words the transcription missed to a track, at their times in the file.
 *
 *   insert-words <project> <plan.json> [--apply]
 *   insert-words <project> --breaks-from <document.json> [--apply]
 *
 * For speech said under the other speaker that the transcriber dropped: the voice is on the
 * track, the transcript has no word for it, so nothing downstream (crosstalk, spread, the
 * sequence text, a draft) can see it. `replace-sequence-transcript` corrects words a project
 * already has and refuses an insert, because a cleaned text gives an inserted word no audio.
 * Here each word comes with its own time, from a second listen of that track.
 *
 * plan.json, times in seconds of the track's own file:
 *   { "adam": [ { "word": "because", "start": 5719.38, "end": 5719.50 }, … ], "don": [ … ] }
 *
 * Each new word takes the speaker of the track's nearest word. A word is fitted into the gap
 * between its neighbours (never over one); with under 30 ms of room it is refused. Every track
 * that plays the file takes the words, and every sequence is rolled up again from its tracks.
 *
 * A track's paragraph breaks belong to each sequence's own copy of it, while the words are the
 * file's and shared. So after the words are replaced, every copy gets back the breaks it had.
 * `--breaks-from` does only that second half from a saved document: each track copy's breaks as
 * they were there, matched by sequence and track name (the repair for a word change that carried
 * one sequence's breaks into another).
 *
 * Dry run unless --apply: prints each word with its neighbours, the sequences' word counts
 * after the roll-up, and whether the save gate would pass. New text/alignment drift is refused;
 * --apply saves past anything else the gate finds, printing it.
 */
import fs from "node:fs";
import { ProjectStore } from "../lib/store/project-store.js";
import { commandFlags } from "./flags.js";
import { resolveProjectId } from "./shared.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { resolveProject, sequenceLabel } from "../lib/doc-helpers.js";
import { validateDrift } from "../lib/validate-drift.js";
import type { Edit } from "../lib/store/types.js";
import { recordingWords, setTrackWordsEdit } from "../lib/recording-words.js";
import { asTrack } from "../lib/clock-types.js";
import type { DescriptDocument, ResolvedProject, ResolvedTrack } from "../lib/types.js";

type TrackWord = ResolvedTrack["formattedWords"][number];
interface PlanWord { word: string; start: number; end: number }

const MIN_ROOM = 0.03;
const lower = (s: string | undefined) => (s ?? "").toLowerCase();
const bareOf = (w: string) => w.replace(/^[^\p{L}\p{N}']+|[^\p{L}\p{N}']+$/gu, "");

/** The recording's words with the plan's added, each fitted between its neighbours. `existing` is
 *  every word of the recording, silenced ones too, so a new word never lands on one of those. */
export function withInsertedWords(existing: TrackWord[], add: PlanWord[]): { words: TrackWord[]; placed: { word: TrackWord; before?: TrackWord; after?: TrackWord }[]; refused: string[] } {
  const words = [...existing].sort((a, b) => a.startTime - b.startTime);
  const placed: { word: TrackWord; before?: TrackWord; after?: TrackWord }[] = [];
  const refused: string[] = [];
  for (const a of [...add].sort((x, y) => x.start - y.start)) {
    const mid = (a.start + a.end) / 2;
    let i = words.findIndex((w) => w.startTime > mid);
    if (i < 0) i = words.length;
    const before = words[i - 1], after = words[i];
    const lo = Math.max(a.start, before ? before.endTime : 0);
    const hi = Math.min(a.end, after ? after.startTime : Infinity);
    const bare = bareOf(a.word);
    if (!bare) { refused.push(`"${a.word}" at ${a.start.toFixed(2)}: no letters in it`); continue; }
    if (hi - lo < MIN_ROOM) {
      refused.push(`"${a.word}" at ${a.start.toFixed(2)}–${a.end.toFixed(2)}: no room between "${before?.bare ?? "(start)"}" (ends ${before?.endTime.toFixed(2) ?? "—"}) and "${after?.bare ?? "(end)"}" (starts ${after?.startTime.toFixed(2) ?? "—"})`);
      continue;
    }
    const near = before && after ? (mid - before.endTime <= after.startTime - mid ? before : after) : (before ?? after);
    if (!near) { refused.push(`"${a.word}" at ${a.start.toFixed(2)}: the track has no words to take a speaker from`); continue; }
    // the neighbour gives the layer mark and the speaker; text, times and trailing are the new word's
    const word: TrackWord = { ...near, flags: undefined, energy: undefined, otherTrackEnergy: undefined, bare, formatted: a.word, startTime: asTrack(lo), endTime: asTrack(hi), trailing: " " };
    words.splice(i, 0, word);
    placed.push({ word, before, after });
  }
  return { words, placed, refused };
}

const wkey = (w: { startTime: number; bare: string }) => `${w.startTime}|${w.bare}`;
/** Every track copy's breaks, keyed "sequence / track" → word → trailing. */
function breaksOf(p: ResolvedProject): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>();
  for (const s of p.sequences) for (const t of s.tracks) out.set(`${sequenceLabel(s)} / ${lower(t.scene.name)}`, new Map(t.formattedWords.map((w) => [wkey(w), w.trailing ?? ""])));
  return out;
}
/** The edits that give each track copy of `now` the trailings `want` holds for it, for the words both have. */
function restoreBreaks(now: ResolvedProject, want: Map<string, Map<string, string>>): { edits: Edit[]; lines: string[] } {
  const edits: Edit[] = [], lines: string[] = [];
  for (const s of now.sequences) for (const t of s.tracks) {
    const name = `${sequenceLabel(s)} / ${lower(t.scene.name)}`;
    const w0 = want.get(name);
    if (!w0) continue;
    const words = t.formattedWords.filter((w) => w0.has(wkey(w)) && w0.get(wkey(w)) !== (w.trailing ?? "")).map((w) => ({ startTime: w.startTime, bare: w.bare, from: w.trailing ?? "", to: w0.get(wkey(w))! }));
    if (!words.length) continue;
    lines.push(`${name}: ${words.length} word(s) get back the break or space they had`);
    edits.push({ type: "setTrackTrailings", trackMediaRefId: t.mediaRef.id, sceneId: t.scene.id, words } as Edit);
  }
  return { edits, lines };
}

export async function main(): Promise<void> {
  const { positional, options } = commandFlags({ values: ["breaks-from"], booleans: ["apply"] });
  const [input, planPath] = positional;
  if (!input || (!planPath && !options["breaks-from"])) {
    console.error("Usage: descript insert-words <project> <plan.json> [--apply]");
    process.exit(1);
  }
  const apply = "apply" in options;
  const plan = planPath ? (JSON.parse(fs.readFileSync(planPath, "utf8")) as Record<string, PlanWord[]>) : {};
  const { jwt, projectId } = await resolveProjectId(input);
  const store = new ProjectStore(jwt);
  const { project, projectInfo } = await store.load(projectId, { force: true });
  console.log(`Project: "${projectInfo.name}"`);

  const edits: Edit[] = [];
  const problems: string[] = [];
  for (const [name, add] of Object.entries(plan)) {
    const t = project.tracks.find((x) => lower(x.scene.name) === lower(name));
    if (!t) { problems.push(`no track named "${name}" (have ${[...new Set(project.tracks.map((x) => x.scene.name))].join(", ")})`); continue; }
    const r = withInsertedWords(recordingWords(t), add);
    console.log(`\n${name}: ${t.alignment.length} words → ${r.words.length}`);
    for (const p of r.placed) console.log(`  + "${p.word.formatted}" ${p.word.startTime.toFixed(2)}–${p.word.endTime.toFixed(2)}   after "${p.before?.bare ?? "(start)"}" (${p.before?.endTime.toFixed(2) ?? "—"}), before "${p.after?.bare ?? "(end)"}" (${p.after?.startTime.toFixed(2) ?? "—"})`);
    for (const x of r.refused) problems.push(`${name}: ${x}`);
    edits.push(setTrackWordsEdit(t, r.words));
  }
  if (problems.length) {
    for (const p of problems) console.error(`✗ ${p}`);
    store.discard(projectId);
    process.exit(1);
  }
  // each track copy keeps its own breaks: what it had before, or what the saved document holds
  let want = breaksOf(project);
  if (options["breaks-from"]) {
    const raw = JSON.parse(fs.readFileSync(options["breaks-from"], "utf8")) as { doc?: DescriptDocument } & DescriptDocument;
    want = breaksOf(resolveProject(structuredClone(raw.doc ?? raw)));
  }
  const mid = edits.length ? applyEdits(project, edits) : project;
  const br = restoreBreaks(mid, want);
  if (br.lines.length) console.log("");
  for (const l of br.lines) console.log(l);
  if (!edits.length && !br.edits.length) { console.log("Nothing to change."); store.discard(projectId); return; }
  edits.push(...br.edits);
  for (const s of project.sequences) edits.push({ type: "rebuildSequenceAlignment", sequenceMediaRefId: s.mediaRef.id } as Edit);

  const before = new Set(validateDrift(project));
  const counts = new Map(project.sequences.map((s) => [s.mediaRef.id, s.formattedWords.length]));
  const result = applyEdits(project, edits);
  const drift = validateDrift(result).filter((d) => !before.has(d));
  console.log("");
  for (const s of result.sequences) console.log(`sequence "${sequenceLabel(s)}": ${counts.get(s.mediaRef.id)} words → ${s.formattedWords.length} after the roll-up`);
  if (drift.length) {
    console.error(`✗ ${drift.length} new text/alignment drift issue(s) — not saving.`);
    for (const d of drift.slice(0, 6)) console.error(`    ${d}`);
    store.discard(projectId);
    process.exit(1);
  }
  console.log("no new text/alignment drift");
  if (!apply) {
    const errors = store.gate(projectId, result);
    console.log(errors.length ? `save gate: ${errors.length} problem(s); --apply saves anyway` : "save gate: would pass");
    for (const e of errors) console.log(`    ${e}`);
    console.log("\nDry run: nothing saved. --apply saves.");
    store.discard(projectId);
    return;
  }
  await store.save(projectId, result, { force: true });
  console.log(`\nSaved to "${projectInfo.name}".`);
}

if (process.argv[1]?.endsWith("insert-words.ts")) {
  main().catch((e: Error) => {
    console.error(`Fatal: ${e.message}`);
    process.exit(1);
  });
}
