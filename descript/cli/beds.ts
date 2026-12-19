#!/usr/bin/env tsx
/**
 * beds.ts — podcast music beds: lay music WAVs under a composition's speech as pinned audio layers
 * (gain, fades, volume keyframes), optionally opening a silence in the speech first. DRY RUN unless
 * --apply.
 *
 *   descript beds <project> --comp <name> <plan.json> [--apply] [--force]
 *   descript beds <project> --comp <name> --score <score.md> [--kit kit.json] [--apply] [--force]
 *
 * --score compiles a music score (the composition's dump with bracketed cues; notation in
 * docs/music-beds.md, compiler in lib/score.ts) into a plan against the
 * loaded composition, prints the plan JSON (save it, hand-edit it, pass it back as plan.json), then
 * runs the same dry run / apply. The kit is --kit, else kit.json next to the score, else
 * $DESCRIPT_MUSIC_KIT (a kit.json path). The music files are not in this repo, so one is required.
 *
 * plan.json (full spec: lib/music-beds.ts, docs/music-beds.md):
 *
 *   { "assets": { "loop": "/abs/path/loop.wav", "tail": "/abs/path/tail.wav" },
 *     "beds": [ { "at": "37.2" | "1:17.2" | "word:So#1", "gapBefore": 4.8, "clips": [
 *         { "asset": "loop", "repeat": 5, "crossfade": 0.25, "gain": 0.6, "fadeIn": 0, "fadeOut": 1.5,
 *           "keyframes": [{"offset":0,"value":1},{"offset":5,"value":0.6}] },
 *         { "asset": "tail", "gain": 0.6 } ] } ] }
 *
 *   at          composition time (seconds or m:ss.s), or word:<w>#<n> (n-th kept occurrence, 1-based)
 *   gapBefore   seconds of silence opened in the speech right before that word; the bed starts in it
 *   repeat      N back-to-back layers, each starting duration − crossfade after the last; inner
 *               edges fade over the crossfade, outer edges use fadeIn/fadeOut
 *
 * What it writes — the shapes today's Descript app writes for a WAV dropped on the timeline
 * (captured 2026-10-23, test/fixtures/music-layer/app-made-layer.slim.json):
 *   1. per music file not already in the project: a mediaRef + its transcript scene (upload once;
 *      a ref with the same displayName and size/duration is reused — a second run uploads nothing);
 *   2. per gap: one `replaceTau` splitting the clip at the word into [before] [gap] [after];
 *   3. per layer: a pin scene with one audio clip (positive fades, volume effect) and a
 *      `sceneComponent` on the composition's pins track anchored to a word caret + nudge.
 *
 * The dry run uploads nothing: music files not yet in the project are registered in memory under
 * placeholder ids so the plan and THE SAVE GATE (`ProjectStore.gate`: validateDocumentDeep +
 * lintForSave against the loaded document) run on the real shapes. --apply re-checks the gate, then
 * uploads, rebuilds the plan with the real refs, gates again and saves. Exit 1 when the gate fails,
 * in either mode. `--force` loads a document that fails structural validation; it never forces the
 * save.
 *
 * All edits are live once --apply is given — try a plan on `descript clone` first.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseArgs, resolveProjectId } from "./shared.js";
import { ProjectStore } from "../lib/store/project-store.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { soleComposition } from "../lib/pick-comp.js";
import { findComp } from "../lib/comp-edits.js";
import { uploadAsset } from "../lib/descript-api.js";
import { energiesForFile } from "../lib/audio/audio-energy.js";
import { musicMediaRefEdit } from "../lib/media-ref.js";
import { probeAudioFile, findExistingMediaRef, registerAudioMediaRef, type LocalAudioFile } from "../lib/register-media.js";
import { parseBedsPlan, planBeds, applyBedsPlan, describeBeds, compWords, type BedAsset, type BedsPlanSpec } from "../lib/music-beds.js";
import { parseScore, compileScore, loadKit, type Kit, type ParsedScore } from "../lib/score.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { addResolved, type ActionEntry } from "../lib/fst/resolved.js";
import type { ResolvedProject } from "../lib/types.js";
import type { Edit } from "../lib/store/types.js";
import { gateFlags, returnGateBeforeEdit } from "./return-gate.js";

const USAGE = "Usage: descript beds <project> --comp <name> (<plan.json> | --score <score.md> [--kit kit.json]) [--apply] [--force]";

type AddMediaRef = Extract<Edit, { type: "addMediaRef" }>;

/** One music file of the plan, probed once (several asset names may share it). */
interface PlanFile {
  file: LocalAudioFile;
  names: string[];
  /** Already in the project → its BedAsset; otherwise registered by this run. */
  existing?: BedAsset;
}

function groupFiles(spec: BedsPlanSpec): Map<string, PlanFile> {
  const byKey = new Map<string, PlanFile>();
  for (const [name, p] of Object.entries(spec.assets)) {
    if (!path.isAbsolute(p)) throw new Error(`assets.${name}: want an absolute path, got "${p}"`);
    const file = probeAudioFile(p);
    const key = `${file.path}|${file.md5}`; // the per-run upload cache
    const hit = byKey.get(key);
    if (hit) hit.names.push(name);
    else byKey.set(key, { file, names: [name] });
  }
  return byKey;
}

/** Register edits + the asset map for one pass. `register` builds the edit for a new file. */
function assetsFor(files: Map<string, PlanFile>, registered: Map<string, AddMediaRef>): { edits: AddMediaRef[]; assets: Map<string, BedAsset> } {
  const edits: AddMediaRef[] = [];
  const assets = new Map<string, BedAsset>();
  for (const [key, f] of files) {
    let a = f.existing;
    if (!a) {
      const e = registered.get(key)!;
      edits.push(e);
      a = { mediaRefId: e.mediaRef.id, duration: f.file.duration, label: f.file.filename };
    }
    for (const n of f.names) assets.set(n, a);
  }
  return { edits, assets };
}

function build(loaded: ResolvedProject, comp: string, spec: BedsPlanSpec, files: Map<string, PlanFile>, registered: Map<string, AddMediaRef>) {
  const { edits, assets } = assetsFor(files, registered);
  const withRefs = edits.length > 0 ? applyEdits(loaded, edits, { share: true }) : loaded;
  const plan = planBeds(withRefs, comp, spec, assets);
  const result = applyBedsPlan(withRefs, plan, { share: true });
  return { plan, result, withRefs };
}

async function main(): Promise<void> {
  const { positional, options } = parseArgs(process.argv.slice(2), ["comp", "score", "kit"]);
  const apply = "apply" in options;
  const force = "force" in options;
  const [input, planPath] = positional;
  const scorePath = options.score;
  if (!input || (!planPath && !scorePath) || (planPath && scorePath)) {
    console.error(USAGE);
    process.exit(1);
  }

  // Parse before touching the network — a typo should fail in a millisecond.
  let spec: BedsPlanSpec | undefined;
  let score: ParsedScore | undefined;
  let kit: Kit | undefined;
  if (scorePath) {
    score = parseScore(fs.readFileSync(scorePath, "utf-8"));
    const besideScore = path.join(path.dirname(path.resolve(scorePath)), "kit.json");
    const kitPath = options.kit ?? (fs.existsSync(besideScore) ? besideScore : process.env.DESCRIPT_MUSIC_KIT?.trim() || undefined);
    if (!kitPath) {
      throw new Error(
        "No music kit: pass --kit <kit.json>, put a kit.json beside the score, or set DESCRIPT_MUSIC_KIT. " +
          'A kit.json names the music files ({"assets": {"opener": "opener.wav", "loop": "loop.wav", "ending": "ending.wav"}}, ' +
          "paths relative to the kit.json) and may override any length or level in Kit (lib/score.ts).",
      );
    }
    kit = loadKit(kitPath);
    console.log(`\n1. Score: ${score.words.length} words, ${score.cues.length} cue(s); kit ${kitPath}`);
  } else {
    spec = parseBedsPlan(JSON.parse(fs.readFileSync(planPath, "utf-8")));
  }

  const { jwt, projectId } = await resolveProjectId(input);
  // the return gate: is the stored sequence text still ours? (cli/return-gate.ts)
  await returnGateBeforeEdit(jwt, projectId, { ...gateFlags(), dryRun: !apply, force: force });
  const store = new ProjectStore(jwt);
  console.log(apply ? "\n2. Fetching project..." : "\n2. Fetching project (dry run — read-only)...");
  const { project: loaded, projectInfo } = await store.load(projectId, { force, share: true });
  console.log(`   Project: "${projectInfo.name}"`);
  const rc = options.comp ? findComp(loaded, options.comp) : soleComposition(loaded.compositions, projectInfo.name);
  const comp = rc.composition.name ?? options.comp;
  console.log(`   Composition: "${comp}" (${rc.taus.length} taus, ${rc.duration.toFixed(2)} s, ${rc.composition.timeline.pins?.components.length ?? 0} pins)`);

  if (score && kit) {
    const compiled = compileScore(score, compWords(loaded, rc), kit, { compEnd: rc.duration });
    console.log(`\n   Compiled score:`);
    for (const n of compiled.notes) console.log(`   ${n}`);
    for (const w of compiled.warnings) console.log(`   warn  ${w}`);
    spec = parseBedsPlan(JSON.parse(JSON.stringify(compiled.spec)));
    if (!apply) console.log(`\n--- plan JSON (save as plan.json to hand-edit) ---\n${JSON.stringify(spec, null, 2)}\n--- end plan JSON ---`);
  }
  if (!spec) throw new Error("no plan");
  console.log(`\n   Plan: ${spec.beds.length} bed(s), ${Object.keys(spec.assets).length} asset(s)`);
  const files = groupFiles(spec);
  for (const f of files.values()) {
    console.log(`   ${f.names.join(", ")}: ${f.file.filename} ${f.file.duration.toFixed(3)} s, ${f.file.channelCount} ch, ${(f.file.fileSize / 1e6).toFixed(1)} MB, md5 ${f.file.md5.slice(0, 8)}`);
  }
  if (kit) {
    // The compiler laid the music out from the kit's lengths; the files must agree.
    const want: Record<string, number> = { opener: kit.openerLength, loop: kit.loopLength, ending: kit.endingLength };
    for (const f of files.values()) {
      for (const n of f.names) {
        if (n in want && Math.abs(f.file.duration - want[n]) > 0.01) throw new Error(`kit ${n}: ${f.file.filename} is ${f.file.duration.toFixed(3)} s but the kit says ${want[n]} s — fix ${n}Length in kit.json`);
      }
    }
  }

  // Music already in the project is reused, never uploaded again.
  const pending: [string, PlanFile][] = [];
  for (const [key, f] of files) {
    const ref = findExistingMediaRef(loaded.doc, f.file);
    if (ref) {
      f.existing = { mediaRefId: ref.id, duration: ref.audio!.duration, label: ref.displayName ?? f.file.filename };
      console.log(`   ${f.file.filename}: already in the project (mediaRef ${ref.id.slice(0, 8)}) — not uploading`);
    } else pending.push([key, f]);
  }

  // Pass 1: placeholder refs (minted here, outside applyEdits) so the plan and the gate see the
  // real shapes without uploading anything.
  console.log(`\n3. Planning${pending.length ? ` (${pending.length} music file(s) registered in memory, not uploaded)` : ""}...`);
  const placeholders = new Map<string, AddMediaRef>();
  for (const [key, f] of pending) {
    placeholders.set(
      key,
      musicMediaRefEdit({ displayName: f.file.filename, duration: f.file.duration, channelCount: f.file.channelCount, assetGuid: "not-uploaded", energies: energiesForFile(f.file.path), mintId: () => crypto.randomUUID() }),
    );
  }
  let { plan, result } = build(loaded, comp, spec, files, placeholders);
  for (const line of describeBeds(plan, result)) console.log(`   ${line}`);

  const runGate = (label: string): string[] => {
    console.log(`\n${label}`);
    const gate = store.gate(projectId, result.project);
    const pre = store.preexisting(projectId).length;
    if (pre > 0) console.log(`   note: ${pre} structural finding(s) were already in the project before this edit — not counted`);
    if (gate.length === 0) console.log(`   clean — no new structural errors, no new lint findings`);
    else {
      console.log(`   ✗ ${gate.length} finding(s) — ProjectStore.save would refuse this:`);
      for (const g of gate) console.log(`     ${g}`);
    }
    return gate;
  };
  let gate = runGate("4. Save gate...");

  if (!apply) {
    store.discard(projectId);
    console.log(`\n(dry run — nothing uploaded, nothing saved; pass --apply to upload and save)`);
    if (gate.length > 0) process.exit(1);
    return;
  }
  if (gate.length > 0) {
    store.discard(projectId);
    console.error(`\nNot saved, nothing uploaded: the save gate failed (above). --force does not bypass the gate.`);
    process.exit(1);
  }

  // Pass 2: upload each new file once, rebuild with the real refs, gate again.
  if (pending.length > 0) {
    console.log(`\n5. Uploading ${pending.length} music file(s)...`);
    const real = new Map<string, AddMediaRef>();
    for (const [key, f] of pending) {
      real.set(key, await registerAudioMediaRef(f.file, { upload: (file) => uploadAsset(jwt, projectId, file) }));
    }
    ({ plan, result } = build(loaded, comp, spec, files, real));
    gate = runGate("6. Save gate (with the uploaded refs)...");
    if (gate.length > 0) {
      store.discard(projectId);
      console.error(`\nNot saved: the save gate failed after upload. The uploaded asset(s) are in the project's storage but not referenced.`);
      process.exit(1);
    }
  }

  console.log(`\n7. Saving live edit...`);
  await store.save(projectId, result.project);

  // History rows for the gap splits, best-effort — never fails the edit. Layers have no lane.
  const entries: ActionEntry[] = [];
  for (const ab of result.applied) {
    if (!ab.split) continue;
    try {
      entries.push(...manualEntriesForEdits(ab.split.pre, ab.split.edits, { op: "beds gap", comp }));
    } catch (err) {
      console.warn(`   (history: couldn't derive rows for bed ${ab.bed.index}'s gap: ${(err as Error).message})`);
    }
  }
  if (entries.length > 0) {
    try {
      addResolved(projectId, entries);
      console.log(`   Recorded ${entries.length} History ${entries.length === 1 ? "row" : "rows"}.`);
    } catch (err) {
      console.warn(`   (history: couldn't persist ${entries.length} rows: ${(err as Error).message})`);
    }
  }
  const layers = result.applied.reduce((n, ab) => n + ab.pins.edits.length, 0);
  console.log(`\n--- Done (live edit) ---`);
  console.log(`${layers} layer(s) in ${result.applied.length} bed(s) on "${comp}"; listen in the app before exporting.`);
  console.log(`URL: https://web.descript.com/${projectId}`);
}

main().catch((err: Error) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
