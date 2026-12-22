#!/usr/bin/env tsx
/**
 * swap.ts — re-match ONE draft line and replace just that line's clip(s) in an EXISTING composition.
 * DRY RUN unless --apply. Every other clip, and any hand edit outside the line, stays as it is.
 *
 *   descript swap <project> <comp> --draft <draft.md> <line-no|fragment> --speakers "narrator:…,host:…"            # plan + save gate
 *   descript swap <project> <comp> --draft <draft.md> <line-no|fragment> --speakers "…" --apply    # the same, then saves
 *
 * The usual loop: `descript pin <draft.md> <line> take2` (or a time), then swap. The line is a file
 * line number or a unique text fragment (as `pin`). Flags the build takes and swap passes through:
 * --speakers, --one-speaker, --source-audio, the --refine-* knobs. Use the SAME ones the comp was
 * built with — the neighbouring lines must match where they did then.
 *
 * How: the whole draft goes through the build's own plan (`planBuild` in cli/build-project.ts:
 * matcher, edge snapping, merge — nothing saved, a few seconds with a warm LLM cache), the
 * line's clips are taken from it, and they replace whatever the comp plays between the line
 * before and the line after (found in the comp by source span). Detail: lib/build/swap-line.ts.
 *
 * The dry run prints the line's match and its takes (the one the plan chose marked), the comp
 * clips the old take occupies and what happens to each, the old vs new words (refused when under
 * half the line's words are in the old region — the neighbours were not where the plan put them —
 * or when under 3/4 of the region's words are the line's — it holds another line too, e.g. a
 * neighbour whose take in the comp differs from the draft: swap that one first; --force overrides), the clips around the swap after it, heading markers that moved, and THE SAVE
 * GATE (the same check ProjectStore.save makes). Exit 1 when the gate fails or the plan is refused.
 *
 * All edits are live once --apply is given. Work on `descript clone` first when unsure; then
 * `descript validate` the result.
 */

import { resolveSequenceScope, scopedProject } from "../lib/sequence-scope.js";
import fs from "node:fs";
import { compositionOrExit, parseArgs, resolveProjectId } from "./shared.js";
import { ProjectStore } from "../lib/store/project-store.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { buildSegments, routeAlignment } from "../lib/build/build-composition.js";
import { validateDraft, formatDraftViolations, draftWarnings, formatDraftWarnings } from "../lib/build/validate-draft.js";
import { draftLines, findDraftLine, lineSegments, findTakes, formatAnchor } from "../lib/build/draft-lines.js";
import { matchText } from "../lib/build/draft-model.js";
import { planSwap, MIN_OVERLAP, MIN_PURITY } from "../lib/build/swap-line.js";
import { planBuild, parseSpeakersOpt, resolveRefineOpts } from "./build-project.js";
import { speakerKey } from "../lib/script.js";
import { audioTaus, findComp, listCompTaus } from "../lib/comp-edits.js";
import { markersByTau } from "../lib/comp-roundtrip/pull.js";
import { formatTime } from "../lib/utils.js";
import type { Edit } from "../lib/store/types.js";
import { gateFlags, returnGateBeforeEdit } from "./return-gate.js";

const USAGE =
  'Usage: descript swap <project> <comp> --draft <draft.md> <line-no|fragment> --speakers "narrator:…,host:…" [--one-speaker] [--apply] [--force]';

async function main(): Promise<void> {
  const { positional, options } = parseArgs(process.argv.slice(2), [
    "draft",
    "speakers",
    "source-audio",
    "refine-loud-cuts",
    "refine-loud",
    "refine-gain",
    "refine-reach-scale",
  ]);
  const [input, compName, sel] = positional;
  const apply = "apply" in options;
  const force = "force" in options;
  if (!input || !compName || !sel || !options.draft) {
    console.error(USAGE);
    process.exit(1);
  }

  // Offline first: the draft must validate (as for build) and the line must resolve.
  const markdown = fs.readFileSync(options.draft, "utf8");
  const violations = validateDraft(markdown);
  if (violations.length > 0) {
    console.error(formatDraftViolations(violations, options.draft));
    process.exit(1);
  }
  const warned = formatDraftWarnings(draftWarnings(markdown), options.draft);
  if (warned) console.warn(warned);
  const segments = buildSegments(markdown);
  const line = findDraftLine(draftLines(markdown), sel);
  const lineSegs = lineSegments(segments, line);
  console.log(`Line L${line.first}${line.last > line.first ? `–${line.last}` : ""} ${line.speaker ?? "narration"}: ${line.text.length > 90 ? line.text.slice(0, 89) + "…" : line.text}`);
  console.log(`   anchor: ${line.anchor === undefined ? "none" : `{@${formatAnchor(line.anchor)}} (${formatTime(line.anchor)})`}`);

  const { jwt, projectId } = await resolveProjectId(input);
  // the return gate: is the stored sequence text still ours? (cli/return-gate.ts)
  await returnGateBeforeEdit(jwt, projectId, { ...gateFlags(), dryRun: !apply, force: force });
  const store = new ProjectStore(jwt);
  console.log(apply ? "\n2. Fetching project..." : "\n2. Fetching project (dry run — read-only)...");
  const { project, projectInfo } = await store.load(projectId, { force, share: true });
  console.log(`   Project: "${projectInfo.name}"`);
  const rc = compositionOrExit(project.compositions, compName);
  const comp = rc.composition.name ?? compName;

  // The build's plan for the whole draft (same matcher, same edges), nothing saved.
  const oneSpeaker = "one-speaker" in options;
  // Over sequence twins (lib/sequence-twins.ts) the build plans within the sequence this
  // composition plays; refused when that can't be told. No twins: the project as loaded.
  const { located, edits: buildEdits, provenance } = await planBuild({
    project: scopedProject(project, resolveSequenceScope(project, { composition: comp })),
    projectId,
    jwt,
    segments,
    name: comp,
    speakerOverrides: parseSpeakersOpt(options.speakers),
    locate: { oneSpeaker },
    sourceAudio: options["source-audio"],
    refine: resolveRefineOpts(options),
  });
  const add = buildEdits.find((e): e is Extract<Edit, { type: "addComposition" }> => e.type === "addComposition");
  if (!add) throw new Error(`internal: the build plan has no addComposition edit`);

  console.log(`\n3. The line in the build plan`);
  for (const seg of lineSegs) {
    const r = located.stats.report?.find((x) => x.text === seg.text && x.startTime !== undefined && located.segmentMatches.get(seg)?.match?.startTime === x.startTime);
    const m = located.segmentMatches.get(seg)?.match;
    console.log(
      `   piece "${seg.text.slice(0, 50)}${seg.text.length > 50 ? "…" : ""}": ${m ? `${formatTime(m.startTime)}–${formatTime(m.endTime)} (${m.confidence.toFixed(3)}${r?.path ? ` · ${r.path}` : ""})` : "no match"}`,
    );
  }
  const route = located.speakerMapping.get(speakerKey(lineSegs[0]));
  const chosen = located.segmentMatches.get(lineSegs[0])?.match;
  if (route) {
    const takes = findTakes(matchText(lineSegs[0]), routeAlignment(route, oneSpeaker));
    console.log(`   takes of the first piece (pin one with \`descript pin <draft> ${line.first} take<N>\`):`);
    takes.forEach((t, i) => {
      const here = chosen && chosen.startTime < t.end && chosen.endTime > t.start;
      console.log(`     take${i + 1}  ${formatTime(t.start)}–${formatTime(t.end)}  {@${formatAnchor(t.start)}}  (${t.confidence.toFixed(3)})${here ? "  ← plan" : ""}`);
    });
  }

  console.log(`\n4. Swap in "${comp}"`);
  const plan = planSwap(project, comp, add.specs, provenance, lineSegs);
  for (const l of plan.describe) console.log(`   ${l}`);
  if (plan.unchanged) {
    store.discard(projectId);
    console.log(`\nNothing to change — "${comp}" already plays the plan's take of this line.`);
    return;
  }
  if ((plan.overlap < MIN_OVERLAP || plan.purity < MIN_PURITY) && !force) {
    store.discard(projectId);
    console.error(
      plan.overlap < MIN_OVERLAP
        ? `\nRefused: only ${(plan.overlap * 100).toFixed(0)}% of the line's words are in the region found — the neighbouring lines are not where the plan puts them (comp built from another draft or flags?). --force to swap anyway.`
        : `\nRefused: only ${(plan.purity * 100).toFixed(0)}% of the region's words are this line's — it also holds another line (a neighbour whose take in the comp differs from the draft? swap that one first). --force to swap anyway.`,
    );
    process.exit(1);
  }

  const result = applyEdits(project, plan.edits, { share: true });

  // After: the clips around the swap, and any heading marker that moved clip.
  const after = findComp(result, comp);
  const ids = new Set(plan.region.map((r) => r.id));
  const at = audioTaus(after).findIndex((t) => ids.has(t.id) || plan.newSpecs.some((s) => s.offset === t.audioSegment?.offset));
  if (at >= 0) {
    console.log(`   after (#idx comp time, source span, dur, words):`);
    for (const l of listCompTaus(after, [Math.max(0, at - 1), at + plan.newSpecs.length + 1])) console.log(`     ${l}`);
  }
  const mBefore = markersByTau(rc), mAfter = markersByTau(after);
  const where = (m: Map<string, { id: string; text: string }[]>) => new Map([...m].flatMap(([tau, ms]) => ms.map((x) => [x.id, { tau, text: x.text }] as const)));
  const wb = where(mBefore), wa = where(mAfter);
  for (const [id, b] of wb) {
    const a = wa.get(id);
    if (!a) console.log(`   ⚠ heading marker "${b.text}" is gone`);
    else if (a.tau !== b.tau) console.log(`   marker "${b.text}" re-anchored to another clip`);
  }

  console.log(`\n5. Save gate...`);
  const gate = store.gate(projectId, result);
  if (gate.length === 0) console.log(`   clean — no structural errors, no new tau-text-drift`);
  else {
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
    console.error(`\nNot saved: the save gate failed (above).`);
    process.exit(1);
  }
  console.log(`\n6. Saving live edit...`);
  await store.save(projectId, result, { note: { ops: ["swap"] } });
  console.log(`\n--- Done (live edit) ---`);
  console.log(`URL: https://web.descript.com/${projectId}`);
}

main().catch((err: Error) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
