#!/usr/bin/env tsx
/**
 * patch-word.ts — patch a misspoken word inside the project: mute its span in the composition and
 * lay a donor take of the word on its own audio layer there. DRY RUN unless --apply.
 *
 *   descript patch-word <project> --comp <name> --at <comp time> --donor <s0>-<s1> [--word <w>]
 *                       [--donor-ref <track|refId>] [--mute <s0>-<s1>] [--gain 1.0] [--fade 12] [--name <layer>] [--apply]
 *
 *   --at        composition time of the bad word (1:17.2 or 77.2) — the comp column of `edit-comp --list`
 *   --word      the word expected there; fixes an --at that is a word off, refuses one that isn't there
 *   --donor     the good take, SOURCE seconds of the donor ref (the span column of `--list`): 373.79-374.58
 *   --donor-ref another track (by scene name) or media ref (id) to take the donor from; default = the
 *               target clip's own ref (same recording, another take — the case this was built for)
 *   --mute      the span to silence, SOURCE seconds of the target clip (default: the word's alignment
 *               span) — for a span picked by ear; must cover the word
 *   --gain      donor clip gain (default 1); --fade fade in/out in ms (default 12, the hand patch's value)
 *
 * What it writes — the same document structure the Descript app writes for the two gestures
 * (lib/patch-word-edits.ts has the app-made projects each was verified against):
 *   1. the clip under --at is split into [before] [word, gain 0] [after] — one `replaceTau`, text
 *      carved per piece. The word's time and picture stay; it plays silence (not `isBlocked` —
 *      that is the app's "Ignore", which cuts the time).
 *   2. an audio-only pinned layer (`addAudioPin`): a `PinScene` with one `channels:"audio"` clip of
 *      the donor span and a `sceneComponent` on the composition's pins track anchored to the muted
 *      clip — the app's "add media as a layer" with the video channel off.
 *
 * The dry run prints the resolved target word, the split, the donor's words (a warning when they
 * don't contain the target word, or when the donor's length differs from the mute by > 0.25 s), then
 * THE SAVE GATE — `ProjectStore.gate`: `validateDocumentDeep` + `lintForSave` against the loaded
 * document — exactly what `save` refuses on. Exit 1 when the gate fails, in either mode. `--force`
 * loads a document that fails structural validation; it does NOT force the save.
 *
 * All edits are live once --apply is given. Try it on `descript clone` first: pins are new ground for
 * this CLI (2026-09-27), and the first live run should be watched in the app (layer visible, video
 * unchanged, the word plays from the donor). Re-running the same patch is refused (the muted clip is
 * found under --at; the pin's ids are deterministic).
 */

import { compositionOrExit, parseArgs, resolveProjectId } from "./shared.js";
import { ProjectStore } from "../lib/store/project-store.js";
import { soleComposition } from "../lib/pick-comp.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { addResolved, type ActionEntry } from "../lib/fst/resolved.js";
import { audioTaus } from "../lib/comp-edits.js";
import { planPatchWord, applyPatchWordPlan, describePatchWord, parseTime, parseSpan, type PatchWordSpec } from "../lib/patch-word-edits.js";
import { gateFlags, returnGateBeforeEdit } from "./return-gate.js";
import { formatTimeHundredths } from "../lib/utils.js";

const USAGE =
  "Usage: descript patch-word <project> --comp <name> --at <comp time> --donor <s0>-<s1> [--word <w>]\n" +
  "                           [--donor-ref <track|refId>] [--mute <s0>-<s1>] [--gain 1.0] [--fade 12] [--name <layer>] [--apply] [--force]";

function num(v: string | undefined, flag: string): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${flag} wants a number ≥ 0, got "${v}"`);
  return n;
}

async function main(): Promise<void> {
  const { positional, options } = parseArgs(process.argv.slice(2), ["comp", "at", "word", "donor", "donor-ref", "mute", "gain", "fade", "name"]);
  const apply = "apply" in options;
  const force = "force" in options;
  const [input] = positional;
  if (!input || !options.at || !options.donor) {
    console.error(USAGE);
    process.exit(1);
  }

  // Parse every argument before touching the network — a typo should fail in a millisecond.
  const at = parseTime(options.at);
  const donor = parseSpan(options.donor);
  const mute = options.mute ? parseSpan(options.mute) : undefined;
  const gain = num(options.gain, "--gain");
  const fadeMs = num(options.fade, "--fade");

  const { jwt, projectId } = await resolveProjectId(input);
  // the return gate: is the stored sequence text still ours? (cli/return-gate.ts)
  await returnGateBeforeEdit(jwt, projectId, { ...gateFlags(), dryRun: !apply, force: force });
  const store = new ProjectStore(jwt);
  console.log(apply ? "\n2. Fetching project..." : "\n2. Fetching project (dry run — read-only)...");
  // share: true — both steps are immer-safe handlers (replaceTau, addAudioPin), so the diff on save
  // is the structural-sharing fast path (see ProjectStore.load).
  const { project: loaded, projectInfo } = await store.load(projectId, { force, share: true });
  console.log(`   Project: "${projectInfo.name}"`);

  const rc = options.comp ? compositionOrExit(loaded.compositions, options.comp) : soleComposition(loaded.compositions, projectInfo.name);
  const comp = rc.composition.name ?? options.comp;
  console.log(`   Composition: "${comp}" (${audioTaus(rc).length} audio taus, ${rc.composition.timeline.pins?.components.length ?? 0} pins)`);

  const spec: PatchWordSpec = {
    comp,
    at,
    word: options.word,
    donor,
    donorRef: options["donor-ref"],
    mute,
    gain,
    fade: fadeMs === undefined ? undefined : fadeMs / 1000,
    name: options.name,
  };

  console.log(`\n3. Planning...`);
  const plan = planPatchWord(loaded, spec);
  const result = applyPatchWordPlan(loaded, plan, { share: true });
  for (const line of describePatchWord(plan, result)) console.log(`   ${line}`);

  // The save gate, in memory — the code that decides whether `save` would commit.
  console.log(`\n4. Save gate...`);
  const gate = store.gate(projectId, result.project);
  if (gate.length === 0) {
    console.log(`   clean — no structural errors, no new tau-text-drift`);
  } else {
    console.log(`   ✗ ${gate.length} finding(s) — ProjectStore.save would refuse this:`);
    for (const g of gate) console.log(`     ${g}`);
  }

  if (!apply) {
    store.discard(projectId);
    console.log(`\n(dry run — pass --apply to save)`);
    if (gate.length > 0) process.exit(1);
    return;
  }
  if (gate.length > 0) {
    store.discard(projectId);
    console.error(`\nNot saved: the save gate failed (above). --force does not bypass the gate.`);
    process.exit(1);
  }

  console.log(`\n5. Saving live edit...`);
  await store.save(projectId, result.project);

  // History rows for the split, best-effort (a gain change yields no lane of its own) — a recording
  // failure must never fail the edit. The pin has no lane; it is reported in the log line only.
  const entries: ActionEntry[] = [];
  try {
    entries.push(...manualEntriesForEdits(result.split.pre, result.split.edits, { op: "patch-word mute", comp }));
  } catch (err) {
    console.warn(`   (history: couldn't derive rows for the mute: ${(err as Error).message})`);
  }
  if (entries.length > 0) {
    try {
      addResolved(projectId, entries);
      console.log(`   Recorded ${entries.length} History ${entries.length === 1 ? "row" : "rows"}.`);
    } catch (err) {
      console.warn(`   (history: couldn't persist ${entries.length} rows: ${(err as Error).message})`);
    }
  }
  console.log(`\n--- Done (live edit) ---`);
  console.log(`Layer "${plan.name}" laid at comp ${formatTimeHundredths(plan.target.compAt)}; check it in the app before exporting.`);
  console.log(`URL: https://web.descript.com/${projectId}`);
}

main().catch((err: Error) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
