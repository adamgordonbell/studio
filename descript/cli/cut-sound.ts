#!/usr/bin/env tsx
/**
 * cut-sound.ts — a plan for every "cut through a sound" row of a composition. READ-ONLY.
 *
 *   descript cut-sound plan <project> --comp <name> [--doc <doc.json>] [--draft <draft.md>]
 *                                     [--edits <edits.json> [--seams]] [--json <plan.json>] [--step <s>]
 *
 * Runs the tau-cut-sound rule on the composition and gives each row one step (lib/cut-sound-plan.ts):
 * move-edge, spread, mute, close-seam (what the rule offers), draft (no move keeps the words:
 * the options are every clean cut point — a pause, or a clear dip between touching words — each
 * way out to the sentence ends, ≤ 15 s, smallest change first, each with the draft-line diff it
 * implies; none is refused for the words it drops or adds: the reader picks the one the draft
 * still makes sense with), or accept (no clean cut point at all). Every row
 * without a one-step fix lists the rule's reasons (`refused`).
 *
 * Nothing here writes to the project. The mechanical steps become an edits.json (`--edits`) for
 * `descript edit-comp`, whose dry run and save gate come first and whose `--apply` is the only
 * write. Only the edge moves, which keep the words, go in unless `--seams`: a seam close plays
 * the removed stretch again, usually with words in it (then `descript pull` so the draft knows). A spread or mute is the Problems panel's (`descript problems resolve <id> --spread … |
 * --mute …`). A draft step's options print as changes to the draft line (`--draft`), which reach
 * the composition through `descript apply --restore`.
 *
 * `--doc` reads a saved document (a `GET /doc` reply or a bare document) instead of Descript, with
 * the audio from the local cache and the labels from the project's folder (`--labels` to point
 * elsewhere): the fully offline path. `--step draft` (etc.) prints only those rows.
 */

import fs from "node:fs";
import path from "node:path";
import { parseArgs, resolveProjectId } from "./shared.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { resolveSequenceScope } from "../lib/sequence-scope.js";
import { resolveTrackEnergyAsync } from "../lib/audio/resolve-energy.js";
import { sceneClocks } from "../lib/audio/track-clock.js";
import { readTrackLabelsByName, labelsDirFor, type TileLabel } from "../lib/labels.js";
import { localProjectId } from "../lib/project-local-id.js";
import { runRule } from "../lib/lint/inputs.js";
import { tauCutSoundRule } from "../lib/lint/rules/tau-cut-sound.js";
import { audioSlotPath } from "../lib/audio-cache-dir.js";
import { planCutSounds, mechanicalEdits, draftLineDiff, type CutSoundPlanRow } from "../lib/cut-sound-plan.js";
import { formatTime } from "../lib/utils.js";
import type { DescriptDocument } from "../lib/types.js";
import type { AudioFetcher } from "../lib/audio/audio-energy.js";
import { ProjectStore } from "../lib/store/project-store.js";
import { downloadMediaAudio } from "../lib/descript-api.js";

async function loadDoc(input: string, docPath: string | undefined): Promise<{ doc: DescriptDocument; projectId: string; fetcher: AudioFetcher }> {
  if (docPath) {
    const raw = JSON.parse(fs.readFileSync(docPath, "utf8")) as { doc?: DescriptDocument } & DescriptDocument;
    const doc = raw.doc ?? raw;
    const fetcher: AudioFetcher = async (g) => {
      const p = audioSlotPath(g);
      if (!fs.existsSync(p)) throw new Error(`--doc: no cached audio for asset ${g} (${p}); run once without --doc to fetch it`);
      return p;
    };
    return { doc, projectId: localProjectId(doc) || input, fetcher };
  }
  const { jwt, projectId } = await resolveProjectId(input);
  const { project } = await new ProjectStore(jwt).load(projectId, {}); // a read: nothing is saved
  const doc = project.doc;
  return { doc, projectId, fetcher: (g) => downloadMediaAudio(jwt, projectId, g) };
}

/** Options printed per row, smallest change first (the plan and --json carry them all). */
const SHOWN = 6;

/** The two lines cut down to where they differ, with a little either side. */
function around(a: string, b: string): [string, string] {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  let j = 0;
  while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
  const from = Math.max(0, i - 60);
  const cut = (s: string) => `${from > 0 ? "…" : ""}${s.slice(from, Math.min(s.length, s.length - j + 60))}${s.length - j + 60 < s.length ? "…" : ""}`;
  return [cut(a), cut(b)];
}

function printRow(p: CutSoundPlanRow, draft: string | undefined): void {
  const flag = p.flag ? `  → ${p.flag}` : p.edit && p.step !== "draft" ? `  → trim #${p.idx} ${p.edge} to ${p.edit.op === "trim" ? p.edit.to.toFixed(3) : "?"}` : "";
  console.log(`${formatTime(p.compTime).padStart(9)}  ${p.edge.padEnd(5)} ${p.speaker.padEnd(5)} ${p.category.padEnd(12)} ${p.step.toUpperCase()}: ${p.why}${flag}`);
  const c = p.context;
  const kept = p.edge === "end" ? `…${c.kept.join(" ")} ✂` : `✂ ${c.kept.join(" ")}…`;
  console.log(`             clip: ${kept}${c.removed.length ? `   removed here: ${c.removed.slice(0, 8).join(" ")}${c.removed.length > 8 ? " …" : ""}` : ""}`);
  if (c.sliced) console.log(`             sliced: ${c.sliced.kind}${c.sliced.w ? ` “${c.sliced.w}”` : ""}${c.sliced.kind === "word" ? (c.sliced.keptWord ? " (the clip's own edge word)" : " (not the clip's edge word: the removed neighbour, or a word the text lacks)") : ""}; other track: ${c.other}`);
  if (p.step !== "move-edge" && p.step !== "spread" && p.step !== "mute") for (const r of p.refused) console.log(`             refused: ${r}`);
  for (const o of p.options.slice(0, SHOWN)) {
    const d = draft ? draftLineDiff(draft, p, o) : undefined;
    if (o.kind === "rejoin") console.log(`             option rejoin +${o.words.length}: “${o.words.join(" ")}” back in → the clip meets its neighbour at seq ${formatTime(o.to)} and the cut is gone`);
    else console.log(`             option ${o.kind === "extend" ? "keep +" : "drop −"}${o.words.length}: “${o.words.join(" ")}” → edge into ${o.at === "dip" ? `the dip (${(o.dipDb ?? 0).toFixed(0)} dB under the words)` : `the ${o.pause.toFixed(2)} s pause`} at seq ${formatTime(o.to)} (other: ${o.other})`);
    if (d) console.log(`               draft line ${d.line}:\n               - ${around(d.before, d.after)[0]}\n               + ${around(d.before, d.after)[1]}`);
    else if (draft) console.log(`               (the draft line for this edge: not found, or more than one)`);
  }
  if (p.options.length > SHOWN) console.log(`             … ${p.options.length - SHOWN} more option(s), each a bigger change (--json lists them all)`);
}

async function main(): Promise<void> {
  const { positional, options } = parseArgs(process.argv.slice(2), ["comp", "doc", "draft", "edits", "json", "labels", "step"]);
  const verb = positional[0] === "plan" ? positional.shift()! : "plan";
  const input = positional[0];
  if (verb !== "plan" || !input || !options.comp) {
    console.error("Usage: descript cut-sound plan <project> --comp <name> [--doc <doc.json>] [--draft <draft.md>] [--edits <edits.json>] [--json <plan.json>] [--step <step>]");
    process.exit(1);
  }
  const comp = options.comp;
  // the wrapper cds into descript/: file arguments are relative to where it was called from
  const here = (f: string | undefined) => (f ? path.resolve(process.env.STUDIO_CWD ?? process.cwd(), f) : undefined);
  for (const k of ["doc", "draft", "edits", "json", "labels"] as const) if (options[k]) options[k] = here(options[k])!;
  const { doc, projectId, fetcher } = await loadDoc(input, options.doc);
  // the same view the editor lints: the composition's own sequence (twins resolve inside it)
  const scope = resolveSequenceScope(resolveProject(structuredClone(doc)), { composition: comp });
  const project = resolveProject(doc, { scope });
  const tracks = await resolveTrackEnergyAsync(project, { fetcher });
  const labelsDir = options.labels ?? labelsDirFor(projectId);
  const issues = runRule(tauCutSoundRule, doc, { tracks, labelsDir, projectId, scope });
  const tileCache = new Map<string, TileLabel[]>();
  const tiles = (name: string) => {
    let t = tileCache.get(name);
    if (!t) tileCache.set(name, (t = readTrackLabelsByName(project, name, labelsDir) ?? []));
    return t;
  };
  const plan = planCutSounds({ project, compName: comp, rows: issues.map((i) => i.data), clocks: sceneClocks(project), tiles, energy: (n) => tracks.find((t) => t.name === n) });
  const draft = options.draft ? fs.readFileSync(options.draft, "utf8") : undefined;

  const counts = new Map<string, number>();
  for (const p of plan) counts.set(p.step, (counts.get(p.step) ?? 0) + 1);
  console.log(`${plan.length} cut-sound row(s) in "${comp}": ${[...counts].map(([k, n]) => `${n} ${k}`).join(", ")}\n`);
  for (const p of plan) if (!options.step || p.step === options.step) printRow(p, draft);

  const edits = mechanicalEdits(plan, { seams: "seams" in options });
  if (options.edits) {
    fs.writeFileSync(options.edits, JSON.stringify(edits, null, 1) + "\n");
    console.log(`\n${edits.length} trim(s) → ${options.edits}\n  dry run + save gate: descript edit-comp ${input} --comp "${comp}" ${options.edits}   (then --apply)`);
  } else if (edits.length) console.log(`\n${edits.length} mechanical trim(s): --edits <file> writes them for \`descript edit-comp\``);
  const panel = plan.filter((p) => p.step === "spread" || p.step === "mute").length;
  if (panel) console.log(`${panel} spread/mute row(s): \`descript problems list --rule cut-sound --comp "${comp}"\` for their ids, then \`problems resolve <id> <flag>\``);
  if (options.json) fs.writeFileSync(options.json, JSON.stringify(plan, null, 1) + "\n");
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(2);
});
