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

import { asComp, asRef } from "../lib/clock-types.js";
import { fileURLToPath } from "node:url";
import { commandFlags, GATE_FLAGS, flagAs, numFlag, orFlagExit } from "./flags.js";
import { compositionOrExit, resolveProjectId } from "./shared.js";
import { ProjectStore } from "../lib/store/project-store.js";
import { cname } from "../lib/pick-comp.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { audioTaus } from "../lib/comp-edits.js";
import { planPatchWord, applyPatchWordPlan, describePatchWord, type PatchWordSpec } from "../lib/patch-word-edits.js";
import { finishLiveEdit } from "./live-edit.js";
import { gateFlags, returnGateBeforeEdit } from "./return-gate.js";
import { formatTimeHundredths, parseSpan, parseTime } from "../lib/utils.js";

const USAGE =
  "Usage: descript patch-word <project> --comp <name> --at <comp time> --donor <s0>-<s1> [--word <w>]\n" +
  "                           [--donor-ref <track|refId>] [--mute <s0>-<s1>] [--gain 1.0] [--fade 12] [--name <layer>] [--apply] [--force]";

export async function main(): Promise<void> {
  const { positional, options } = commandFlags({ values: ["comp", "at", "word", "donor", "donor-ref", "mute", "gain", "fade", "name"], booleans: ["apply", "force", ...GATE_FLAGS] });
  const apply = "apply" in options;
  const force = "force" in options;
  const [input] = positional;
  // Parse every argument before touching the network — a typo should fail in a millisecond.
  const { at, donor, mute, gain, fadeMs } = orFlagExit(() => ({
    at: flagAs(options, "at", (s) => parseTime(s, asComp)),
    donor: flagAs(options, "donor", (s) => parseSpan(s, asRef)),
    mute: flagAs(options, "mute", (s) => parseSpan(s, asRef)),
    gain: numFlag(options, "gain", { min: 0 }),
    fadeMs: numFlag(options, "fade", { min: 0 }),
  }));
  if (!input || at === undefined || !donor) {
    console.error(USAGE);
    process.exit(1);
  }

  const { jwt, projectId } = await resolveProjectId(input);
  // the return gate: is the stored sequence text still ours? (cli/return-gate.ts)
  await returnGateBeforeEdit(jwt, projectId, { ...gateFlags(), dryRun: !apply, force: force });
  const store = new ProjectStore(jwt);
  console.log(apply ? "\n2. Fetching project..." : "\n2. Fetching project (dry run — read-only)...");
  // share: true — both steps are immer-safe handlers (replaceTau, addAudioPin), so the diff on save
  // is the structural-sharing fast path (see ProjectStore.load).
  const { project: loaded, projectInfo } = await store.load(projectId, { force, share: true });
  console.log(`   Project: "${projectInfo.name}"`);

  const rc = compositionOrExit(loaded.compositions, options.comp, projectInfo.name);
  const comp = cname(rc);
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

  const saved = await finishLiveEdit({
    store, projectId, project: result.project, apply, step: 4,
    // the split's rows (a gain change yields no lane of its own); the pin has no lane, so only the line below names it
    history: [{ what: "the mute", rows: () => manualEntriesForEdits(result.split.pre, result.split.edits, { op: "patch-word mute", comp }) }],
  });
  if (!saved) return;
  console.log(`\n--- Done (live edit) ---`);
  console.log(`Layer "${plan.name}" laid at comp ${formatTimeHundredths(plan.target.compAt)}; check it in the app before exporting.`);
  console.log(`URL: https://web.descript.com/${projectId}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err: Error) => {
    console.error(`Fatal: ${err.message}`);
    process.exit(1);
  });
}
