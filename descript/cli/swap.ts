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
 * --speakers, --one-speaker, --skip-narration, --llm-match, --source-audio, --no-label, the --refine-* knobs. Use the SAME ones
 * the comp was built with — the neighbouring lines must match where they did then.
 *
 * How: the whole draft goes through the build's own plan (`readAndPlan` in cli/plan-build.ts:
 * matcher, edge snapping, merge — nothing saved), the line's clips are taken from it, and they
 * replace whatever the comp plays between the line before and the line after (found in the comp by source span). Detail: lib/build/swap-line.ts.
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

import { adviceFrom } from "../lib/command-line.js";
import { resolveSequenceScope, scopedProject } from "../lib/sequence-scope.js";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { commandFlags, GATE_FLAGS, numFlag, orFlagExit, speakerPairs } from "./flags.js";
import { compositionOrExit, resolveProjectId } from "./shared.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { routeWords } from "../lib/build/route-words.js";
import { buildSegments } from "../lib/build/draft-model.js";
import { validateDraft, formatDraftViolations, draftWarnings, formatDraftWarnings } from "../lib/build/validate-draft.js";
import { draftLines, findDraftLine, lineSegments, findTakes, formatAnchor } from "../lib/build/draft-lines.js";
import { matchText } from "../lib/build/draft-model.js";
import { matchOf, routeOf } from "../lib/build/line-outcome.js";
import { sequencesOfEpisode } from "./open-episode.js";
import { planSwap, MIN_OVERLAP, MIN_PURITY } from "../lib/build/swap-line.js";
import { readAndPlan, resolveRefineOpts } from "./plan-build.js";
import { speakerKey } from "../lib/script.js";
import { audioTaus, findComp, listCompTaus } from "../lib/comp-edits.js";
import { markersByTau } from "../lib/comp-roundtrip/pull.js";
import { formatTime } from "../lib/utils.js";
import type { ResolvedProject } from "../lib/types.js";
import type { AudioFetcher } from "../lib/audio/audio-energy.js";
import { buildActionRow, type ActionEntry } from "../lib/fst/resolved.js";
import { downloadMediaAudio } from "../lib/descript-api.js";
import { ensureLabels } from "./ensure-labels.js";
import { labelNotes, labelsDirFor } from "../lib/labels.js";
import { finishLiveEdit } from "./live-edit.js";
import { openLive } from "./open-live.js";
import { EXIT, runMain } from "./exit.js";
import { orRefused } from "../lib/refused.js";

const USAGE =
  'Usage: descript swap <project> <comp> --draft <draft.md> <line-no|fragment> --speakers "narrator:…,host:…" [--one-speaker] [--skip-narration] [--llm-match] [--no-label] [--apply] [--force]';

/** What the plan runs before it reads the audio, as `build` does: the track labels its cut edges are
 *  placed by, made again where they are missing or older than the words. A dry run makes none, and
 *  says when the plan is worked out without them. */
export function labelsBeforePlan(project: ResolvedProject, o: { apply: boolean; noLabel: boolean; projectId: string; fetcher: AudioFetcher }): (() => Promise<void>) | undefined {
  if (o.noLabel) return undefined;
  return async () => {
    if (!o.apply) {
      const stale = labelNotes(project, labelsDirFor(o.projectId));
      if (stale.length) console.log(`   [label] ${stale.join(", ")}. --apply makes them first, so its cut edges can differ from these`);
      return;
    }
    try {
      const { written, retiled } = await ensureLabels(project, { fetcher: o.fetcher, projectId: o.projectId });
      console.log(`   [label] ${written.length} track labeling file(s) current${retiled.length ? ` (${retiled.length} re-tiled)` : ""}`);
    } catch (e) {
      throw new Error(`could not label the tracks: ${(e as Error).message}\n   (--no-label swaps without labels: cut edges are then placed by level alone)`);
    }
  };
}

/** The History row of a swap. It says the swap happened and refuses to undo it: History undoes by
 *  what was cut, which would put the old take back beside the new one, and both would play. */
export const swapRow = (comp: string, line: { first: number }, plan: { oldWords: string[]; newWords: string[] }): ActionEntry =>
  buildActionRow({
    op: "swap", at: new Date().toISOString(), comp,
    by: { by: "none", reason: `a swap of draft line ${line.first} ("${plan.oldWords.join(" ").slice(0, 60)}" → "${plan.newWords.join(" ").slice(0, 60)}"): pin the old take (descript pin) and swap again` },
  }, null);

async function main(): Promise<void> {
  const { positional, options } = commandFlags("swap", { values: ["speakers", "refine-loud-cuts", "refine-loud", "refine-gain", "refine-reach-scale"], reads: ["draft"], readLists: ["source-audio"], booleans: ["apply", "force", "one-speaker", "skip-narration", "llm-match", "no-refine-loud-cuts", "no-label", ...GATE_FLAGS] });
  const [input, compName, sel] = positional;
  const apply = "apply" in options;
  const force = "force" in options;
  const noLabel = "no-label" in options;
  const speakerOverrides = orFlagExit(() => {
    // the build's reader (resolveRefineOpts) takes these as they come
    for (const name of ["refine-loud-cuts", "refine-loud", "refine-gain", "refine-reach-scale"] as const) numFlag(options, name);
    return speakerPairs(options);
  });
  if (!input || !compName || !sel || !options.draft) {
    console.error(USAGE);
    process.exit(EXIT.error);
  }

  // Offline first: the draft must validate (as for build) and the line must resolve.
  const markdown = fs.readFileSync(options.draft, "utf8");
  const violations = validateDraft(markdown);
  if (violations.length > 0) {
    console.error(formatDraftViolations(violations, options.draft));
    process.exit(EXIT.refused);
  }
  const warned = formatDraftWarnings(draftWarnings(markdown), options.draft);
  if (warned) console.warn(warned);
  const segments = buildSegments(markdown);
  const line = findDraftLine(draftLines(markdown), sel);
  const lineSegs = lineSegments(segments, line);
  console.log(`Line L${line.first}${line.last > line.first ? `–${line.last}` : ""} ${line.speaker ?? "unlabelled"}: ${line.text.length > 90 ? line.text.slice(0, 89) + "…" : line.text}`);
  console.log(`   anchor: ${line.anchor === undefined ? "none" : `{@${formatAnchor(line.anchor)}} (${formatTime(line.anchor)})`}`);

  const { jwt, projectId } = await resolveProjectId(input);
  console.log(apply ? "\n2. Fetching project..." : "\n2. Fetching project (dry run — read-only)...");
  const { store, project, projectInfo, target: { rc, comp, scope } } = await openLive(jwt, projectId, {
    apply, force, share: true,
    resolve: (p) => {
      const found = compositionOrExit(p.compositions, compName);
      const name = found.composition.name ?? compName;
      // Over sequence twins (lib/sequence-twins.ts) the build plans within the sequence this
      // composition plays; refused when that can't be told. No twins: the project as loaded.
      return { rc: found, comp: name, scope: resolveSequenceScope(p, { composition: name }) };
    },
  });
  console.log(`   Project: "${projectInfo.name}"`);

  // The build's plan for the whole draft (same matcher, same edges), nothing saved.
  const oneSpeaker = "one-speaker" in options;
  const { plan: { located, clips } } = await readAndPlan(
    {
      project: scopedProject(project, scope),
      projectId,
      jwt,
      segments,
      speakerOverrides,
      locate: { oneSpeaker, skipNarration: "skip-narration" in options, llmMatch: "llm-match" in options, episode: sequencesOfEpisode(project, projectId) },
      sourceAudio: options["source-audio"],
      noLabel,
      label: labelsBeforePlan(project, { apply, noLabel, projectId, fetcher: (g) => downloadMediaAudio(jwt, projectId, g) }),
    },
    { name: comp, refine: resolveRefineOpts(options) },
  );

  console.log(`\n3. The line in the build plan`);
  for (const seg of lineSegs) {
    const r = located.stats.report?.find((x) => x.text === seg.text && x.startTime !== undefined && matchOf(located.outcomes.get(seg))?.startTime === x.startTime);
    const m = matchOf(located.outcomes.get(seg));
    console.log(
      `   piece "${seg.text.slice(0, 50)}${seg.text.length > 50 ? "…" : ""}": ${m ? `${formatTime(m.startTime)}–${formatTime(m.endTime)} (${m.confidence.toFixed(3)}${r?.path ? ` · ${r.path}` : ""})` : "no match"}`,
    );
  }
  const route = routeOf(located.outcomes.get(lineSegs[0])) ?? located.speakerMapping.get(speakerKey(lineSegs[0]))?.[0];
  const chosen = matchOf(located.outcomes.get(lineSegs[0]));
  if (route) {
    const words = routeWords([...located.speakerMapping.values()].flat(), [], oneSpeaker);
    const takes = findTakes(matchText(lineSegs[0]), words.of(route), words.occupied(route));
    console.log(`   takes of the first piece (pin one with ${adviceFrom("swap")("pin", options.draft ?? "<draft>", { more: [String(line.first), "take<N>"], flags: { project: projectId } })}):`);
    takes.forEach((t, i) => {
      const here = chosen && chosen.startTime < t.end && chosen.endTime > t.start;
      console.log(`     take${i + 1}  ${formatTime(t.start)}–${formatTime(t.end)}  {@${formatAnchor(t.start)}}  (${t.confidence.toFixed(3)})${here ? "  ← plan" : ""}`);
    });
  }

  console.log(`\n4. Swap in "${comp}"`);
  const plan = orRefused(() => planSwap(project, comp, clips, lineSegs));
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
    process.exit(EXIT.refused);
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

  if (!(await finishLiveEdit({ store, projectId, project: result, apply, step: 5, note: { ops: ["swap"] }, history: [{ op: "swap", pre: project, rows: () => [swapRow(comp, line, plan)] }] }))) return;
  console.log(`\n--- Done (live edit) ---`);
  console.log(`URL: https://web.descript.com/${projectId}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runMain(main);
}
