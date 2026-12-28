#!/usr/bin/env tsx
/**
 * edit-project.ts — Live project editing CLI.
 *
 * Automates: auth → fetch → apply edit operation(s) → CRDT commit.
 * All edits are live. If you want safety, clone first.
 *
 * Usage:
 *   descript edit <operation[,operation,...]> [project] [composition] [options]
 *   descript edit <operation>                       # interactive picker
 *   descript edit <operation> --dry-run             # dry-run with picker
 *
 * Options:
 *   --dry-run                 Show what would change without applying
 *   --apply                   Save. Only for adopt-rollup, and a run with it among its operations: it has no undo,
 *                             so without this flag it is a dry run
 *   --no-sync                 After a live edit, do not run `descript sync` on the episode that names this project
 *   --composition <name>      Target composition. The ops that work in one composition (silence, remove-fillers,
 *                             resolve-slivers, merge-contiguous, redact-bleeds, apply-strikes)
 *                             need it where the project has several; its only one is used, and named, without it
 *   --sequence <name>         Target sequence (for source operations). Where the project has two
 *                             sequences over the same recordings (descript add-sequence), every op
 *                             acts on one: this one, else the one --composition plays; neither
 *                             refuses and lists them (lib/sequence-scope.ts)
 *   --speed <N>               For silence: speed up instead of trim (e.g. 2)
 *   --keep-breaths            For silence: cut around a breath, never through it (lib/audio/breaths.ts)
 *   --name <name>             Composition name (for create-composition)
 *   --draft <path>            Draft markdown path (for build — use `descript build` instead)
 *   --from <path>             Struck markdown path (for apply-strikes; from dump --strikes)
 *   --pool <name>             For remove-fillers: default | auto | seam-safe | word-safe | near-word.
 *                             "default" = the union of all three tiers, all but conf=low
 *                             (set via edit-defaults.yaml). The per-tier pools mirror the
 *                             FST chips: review the chip, Ignore the keepers, apply the rest.
 *   --max-spread <s>          For spread-crosstalk: leave rows whose spread would inject more than <s> for manual (default: no cap).
 *   --only <source>           Keep only edits on clips that play from one source: a sequence
 *                             by name ("Narration") or a single-track sequence's track/voice
 *                             ("Host narration"). Needs --composition; silence, remove-fillers,
 *                             merge-contiguous only. E.g. narration-only cleanup:
 *                               edit remove-fillers,silence <proj> --composition draft1 --only Narration
 *                             (lib/edit-scope.ts)
 *
 * Per-op default options live in edit-defaults.yaml (package root); explicit flags win.
 *
 * Operations:
 *   silence <composition>       Trim silence (default) or speed up (--speed 2)
 *   spread-crosstalk            De-overlap every crosstalk row (floor switches and yields)
 *   spread-tight-seam           Open every tight seam, so the turn has a clean cut
 *   merge-contiguous            Join one clip stored as two flush pieces (lossless)
 *   remove-continuers           Remove listener continuers (floor model + audio energy)
 *   remove-fillers              Excise filler words + their tails (um/uh/…, from the labels)
 *   redact-bleeds               Silence the other speaker's sound sliced at a clean cut, where no spread fits
 *   apply-strikes               Apply ~~struck~~ markdown back as blocked taus (--from <file>)
 *   apply-effects               Add compressor + limiter to sequence scenes (legacy; dynamics now in auphonic-enhance)
 *   clear-effects               Take every effect off the tracks (one History row; `descript revert` puts them back), and
 *                               list the clips that can be too loud or too quiet without them: a volume of
 *                               their own, or a recording played directly
 *   create-composition          Create a composition from a sequence
 *   resolve-slivers             Absorb / delete / dismiss trim-residue slivers (lib/fst/sliver-plan.ts)
 *   reset-sequence-words        Set the stored sequence text's word picks to ours where they differ, nothing else
 *                               (--sequence <name>, --range m:ss-m:ss; lib/sequence-words.ts)
 *   reset-sequence-breaks       Put our paragraph breaks back in the stored sequence text, words kept
 *                               (--sequence <name>, --range m:ss-m:ss; lib/sequence-breaks.ts).
 *                               `reset-sequence-words,reset-sequence-breaks`: the stored text becomes
 *                               our roll-up byte for byte, one History row each
 *   adopt-rollup                Rebuild the whole sequence text under our current roll-up rule and
 *                               record its version in the commit (--sequence <name>; an undo barrier, so a
 *                               dry run without --apply;
 *                               docs/app-rollup.md "Versions")
 *
 * Transcript cleaning (fillers, retakes, paragraphs) happens outside the program:
 * dump the markdown, clean it externally, lift back with replace-sequence-transcript
 * (sequence-level word fixes) or `dump --strikes` → apply-strikes (composition-level
 * cuts, e.g. retakes). See docs/clean-into-descript.md.
 *
 * Legacy aliases (still work):
 *   trim-silence → silence
 *   speed-silence → silence --speed 2
 *   absorb-slivers → resolve-slivers
 *   build-composition → (use `descript build` instead)
 */

import { downloadMediaAudio } from "../lib/descript-api.js";
import type { AudioFetcher } from "../lib/audio/audio-energy.js";
import { commandFlags, filledIn, GATE_FLAGS, orFlagExit } from "./flags.js";
import { howItSaves, plannedOp, planEditRun, type OperationName, type OpOptions, type OptionTexts, type PlannedOp } from "./edit-plan.js";
import { formatOpStats, spreadBatchStats, type OpStats, type SpreadCrosstalkStats } from "./edit-report.js";
import { compositionOrExit, resolveProjectId } from "./shared.js";
import { computeCreateCompositionEdits } from "../lib/create-composition-edits.js";
import { ensureLabels } from "./ensure-labels.js";
import { RELABEL_HINT } from "../lib/relabel-hint.js";
import { localProjectId } from "../lib/project-local-id.js";
import { Refused } from "../lib/refused.js";
import { asCurrent, labelsDirFor, notCurrent, readTrackLabels } from "../lib/labels.js";
import { trackMeta } from "../lib/audio/resolve-energy.js";
import { silenceTilesByRef } from "../lib/label-lift.js";
import { computeResolveSliverEdits, type SliverKeep } from "../lib/resolve-slivers-edits.js";
import { addIgnore, dismissalsOf, ignoredIn, readIgnores } from "../lib/fst/ignores.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { cname } from "../lib/pick-comp.js";
import { applyEdits, workCounters, resetWorkCounters } from "../lib/store/apply-edits.js";
import type { Edit } from "../lib/store/types.js";
import { computeMergeContiguousEdits } from "../lib/merge-contiguous-edits.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import type { ManualEntry } from "../lib/fst/resolved.js";
import { type ActionEntry } from "../lib/fst/resolved.js";
import { computeContinuerEdits } from "../lib/remove-continuers-edits.js";
import { computeRemoveFillerEdits } from "../lib/remove-fillers-edits.js";
import { computeRedactBleedEdits } from "../lib/redact-bleeds-edits.js";
import { computeSpreadCrosstalk } from "../lib/spread-crosstalk-edits.js";
import { computeSpreadTightSeam } from "../lib/spread-tight-seam-edits.js";
import { resolveTrackEnergyAsync } from "../lib/audio/resolve-energy.js";
import { computeApplyStrikesEdits } from "../lib/apply-strikes-edits.js";
import { resolveEditScope, scopeEdits, type EditScope } from "../lib/edit-scope.js";
import { describeScope, resolveSequenceScope, scopedProject } from "../lib/sequence-scope.js";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { computeClearEffectsEdits, computeEffectsEdits } from "../lib/apply-effects-edits.js";
import { computeTrimSilenceEdits } from "../lib/audio/compute-trim-edits.js";
import { trimSilenceToFixpoint } from "../lib/audio/trim-fixpoint.js";
import { computeSpeedSilenceEdits } from "../lib/audio/compute-speed-edits.js";
import { compositionsInStep } from "../lib/episode/comp-plays.js";
import { dataTomlOfProject } from "./open-episode.js";
import type { ResolvedProject } from "../lib/types.js";
import { computeAdoptRollupEdits, computeResetBreakEdits } from "../lib/sequence-breaks.js";
import { rollupNoteOp } from "../lib/episode/rollup-version.js";
import { ROLLUP_VERSION } from "../lib/resolve-formatted-words.js";
import { computeResetWordEdits } from "../lib/sequence-words.js";
import { finishLiveEdit, type HistoryPart } from "./live-edit.js";
import { openLive } from "./open-live.js";
import { runMain, EXIT } from "./exit.js";

// ─── Operation registry ──────────────────────────────────────────────────────

/** What an op returns. `edits` (when returned) are the applied batch, against the project passed in. */
export interface OpResult<K extends OperationName> {
  doc: ResolvedProject["doc"];
  stats: OpStats[K];
  edits?: Edit[];
  historyEntries?: ActionEntry[];
  keeps?: SliverKeep[];
  /** the composition the op made */
  made?: string;
}

/** The action-log rows of one op's run (FST's History, `descript revert`): the op's own when it made
 *  them (a spread removes no audio, so its edits do not say what it did), else what its edits took
 *  out of `pre`, the project it ran on. */
export function historyRowsFor(result: Pick<OpResult<OperationName>, "edits" | "historyEntries">, pre: ResolvedProject, op: string, comp: string | undefined): ActionEntry[] {
  if (result.historyEntries?.length) return result.historyEntries;
  return result.edits?.length ? manualEntriesForEdits(pre, result.edits, { op, comp }) : [];
}

/** What a run gives every op. */
export interface OpContext {
  projectId: string;
  fetchAudio: AudioFetcher;
  /** `--only` */
  editScope?: EditScope;
}

export interface Operation<K extends OperationName> extends OpTraits {
  run: (project: ResolvedProject, options: OpOptions[K], ctx: OpContext) => Promise<OpResult<K>>;
  hasChanges: (stats: OpStats[K]) => boolean;
}

/** What is known of an op before it runs. */
export interface OpTraits {
  description: string;
  nameSuffix: string;
  /** The op works in one composition (the others work on the sequence and its tracks, which every
   *  composition shares): with several in the project it has to be named (`compositionForOps`). */
  oneComposition?: true;
  /** The op labels the project first (`ensureLabels`, cli/ensure-labels.ts), with the imprint
   *  pass or without: it needs the labels' Python environment whenever a track's labeling is not
   *  current. `fix-run` checks this before any op runs (`labelsNeedPython`). */
  labels?: { imprint: boolean; /** makes older labels again, and goes on without the ones there are not */ onlyOlder?: boolean };
}

/** A spread cuts by the labels. Older ones are made again first; a track with none is said, and is planned by
 *  the transcript's own word times. Ones that stay older or cannot be read stop the run. */
async function labelsForSpread(project: ResolvedProject, ctx: OpContext): Promise<void> {
  const dir = labelsDirFor(localProjectId(project.doc));
  if (notCurrent(project, dir).some((l) => l.is !== "missing")) await ensureLabels(project, { fetcher: ctx.fetchAudio, preferExisting: true, projectId: ctx.projectId });
  const left = notCurrent(project, dir), bad = left.filter((l) => l.is !== "missing");
  if (bad.length) throw new Refused(`${bad.map((l) => `${l.name}: ${l.why}`).join("; ")}, and they could not be made again (is the track's audio there?). ${RELABEL_HINT}`);
  for (const l of left) console.log(filledIn(`   ⚠ ${l.name}: ${l.why}; its spreads are placed by the transcript's word times. ${RELABEL_HINT} for better ones`));
}

type OperationMap = { [K in OperationName]: Operation<K> };

export const getOperation = (name: OperationName): OpTraits => OPERATIONS[name];

/** Run one op: its result, whether it changed anything, and the lines that say what it did. */
export async function runOperation<K extends OperationName>({ op, options }: PlannedOp<K>, project: ResolvedProject, ctx: OpContext): Promise<Omit<OpResult<K>, "stats"> & { changed: boolean; report: string[] }> {
  const operation = OPERATIONS[op];
  const { stats, ...result } = await operation.run(project, options, ctx);
  return { ...result, changed: operation.hasChanges(stats), report: formatOpStats(op, stats) };
}

/** The composition a run of ops works in, by its own name: the one typed, else, when an op works in
 *  one composition, the project's only one. None where there are several lists them and exits 2.
 *  Undefined when none is typed and no op needs one. */
export function compositionForOps(comps: ResolvedProject["compositions"], ops: OperationName[], typed: string | undefined, projectName: string): string | undefined {
  const needed = ops.some((o) => getOperation(o).oneComposition);
  if (!typed && !needed) return undefined;
  const name = cname(compositionOrExit(comps, typed, projectName));
  if (needed) console.log(`   Composition: "${name}"`);
  return name;
}

/** An op's planned edits under `--only <source>` (lib/edit-scope.ts): the ones on its clips, said
 *  aloud, so a dry run shows exactly the scoped batch. Without --only, all of them. The ops' own
 *  stats still describe the unscoped plan; what survived the filter is what `edits` is long. */
function scoped(project: ResolvedProject, scope: EditScope | undefined, compositionName: string | undefined, edits: Edit[]): Edit[] {
  if (!scope) return edits;
  const { kept, dropped } = scopeEdits(project, compositionName, edits, scope);
  console.log(`   --only ${scope.resolved}: kept ${kept.length} of ${edits.length} edit(s); ${dropped} on other sources dropped`);
  return kept;
}

export const OPERATIONS: OperationMap = {
  "silence": {
    oneComposition: true,
    description: "Trim silence (default) or speed up silent parts (--speed 2)",
    run: async (project, options, ctx) => {
      const { speed, compositionName, keepBreaths } = options;
      const { fetchAudio } = ctx;

      if (speed > 0) {
        // Speed silence
        const { edits, stats } = await computeSpeedSilenceEdits(project, {
          compositionName,
          fetchAudio,
          silentSpeed: speed,
        });
        const scopedEdits = scoped(project, ctx.editScope, options.compositionName, edits);
        if (scopedEdits.length === 0) return { doc: project.doc, stats };
        const updated = applyEdits(project, scopedEdits, { share: true });
        return { doc: updated.doc, stats, edits: scopedEdits };
      }

      // Trim silence — to a fixpoint (why, and the applied-then-stop rule: lib/audio/trim-fixpoint.ts).
      // History rows are built per pass against that pass's pre-state so the action log stays
      // reversible.
      // A gap dismissed in FST (tau-silence row → Ignore) is a deliberate beat — never trimmed
      // behind the editor's back, same veto resolve-slivers honours.
      const silenceIgnores = readIgnores(ctx.projectId);
      const trimOpts = {
        compositionName,
        fetchAudio,
        keepBreaths,
        isIgnored: ignoredIn(project, "tau-silence", silenceIgnores), // the passes cut the composition only: the track clocks stay as they are
      };
      const historyEntries: ManualEntry[] = [];
      const { project: cur, stats, passes } = await trimSilenceToFixpoint(project, {
        plan: async (p) => {
          const r = await computeTrimSilenceEdits(p, trimOpts);
          return { ...r, edits: scoped(p, ctx.editScope, compositionName, r.edits) };
        },
        apply: (p, edits) => applyEdits(p, edits, { share: true }),
        onPass: (pre, edits) => historyEntries.push(...manualEntriesForEdits(pre, edits, { op: "silence", comp: compositionName })),
        log: (line) => console.log(`\n  ${line}`),
      });
      if (passes === 0) return { doc: project.doc, stats };
      return { doc: cur.doc, stats, historyEntries };
    },
    nameSuffix: " (silence)",
    hasChanges: (stats) => {
      if ("totalTimeSaved" in stats) return (stats.totalTimeSaved ?? 0) > 0;
      if ("segmentsSped" in stats) return (stats.segmentsSped ?? 0) > 0;
      return false;
    },
  },
  "create-composition": {
    description: "Create a composition from a sequence (full duration)",
    run: async (project, options) => {
      const { edits, stats } = computeCreateCompositionEdits(project, options);
      const made = stats.compositionName;
      if (edits.length === 0) return { doc: project.doc, stats, made };
      const updated = applyEdits(project, edits, { share: true });
      return { doc: updated.doc, stats, edits, made };
    },
    nameSuffix: " (composition)",
    hasChanges: (stats) => stats.created,
  },
  "remove-continuers": {
    description: "Remove listener continuers using floor-model detection",
    run: async (project, options, ctx) => {
      const { edits, stats } = await computeContinuerEdits(project, ctx.fetchAudio);
      if (edits.length === 0) return { doc: project.doc, stats };
      const updated = applyEdits(project, edits, { share: true });
      return { doc: updated.doc, stats, edits };
    },
    nameSuffix: " (continuer fix)",
    hasChanges: (stats) => (stats.continuerCount ?? 0) > 0,
  },
  "remove-fillers": {
    oneComposition: true,
    labels: { imprint: true },
    description: "Excise filler words with their tails (um/uh/… from the labels; --pool seam-safe|word-safe for the reviewed tiers)",
    run: async (project, options, ctx) => {
      // Self-labeling: a fresh project gets tiled AND imprint-scored right here
      // (both freshness-guarded no-ops when current), so remove-fillers is one
      // command — labels, imprint rescue, then the batch cut. Source audio comes
      // through the fetcher; existing labels are kept (preferExisting), so a re-decode never
      // silently re-tiles them.
      await ensureLabels(project, {
        fetcher: ctx.fetchAudio,
        imprint: true,
        preferExisting: true,
        projectId: ctx.projectId,
      });
      const { edits, stats } = computeRemoveFillerEdits(project, {
        compositionName: options.compositionName,
        projectId: ctx.projectId,
        pool: options.pool,
      });
      const scopedEdits = scoped(project, ctx.editScope, options.compositionName, edits);
      if (scopedEdits.length === 0) return { doc: project.doc, stats };
      const updated = applyEdits(project, scopedEdits, { share: true });
      return { doc: updated.doc, stats, edits: scopedEdits };
    },
    nameSuffix: " (fillers)",
    hasChanges: (stats) => (stats.tausEdited ?? 0) > 0,
  },
  "redact-bleeds": {
    oneComposition: true,
    description: "Silence the other speaker's word or noise sliced at a clean cut, where no spread fits (tau-cut-sound mute rows)",
    run: async (project, options, ctx) => {
      const { project: updated, stats, edits } = await computeRedactBleedEdits(project, {
        compositionName: options.compositionName,
        projectId: ctx.projectId,
        fetchAudio: ctx.fetchAudio,
      });
      return { doc: updated.doc, stats, edits };
    },
    nameSuffix: " (bleeds)",
    hasChanges: (stats) => (stats.applied ?? 0) > 0,
  },
  "spread-crosstalk": {
    labels: { imprint: false, onlyOlder: true },
    description: "De-overlap every crosstalk lint row (floor switches + yields) in the turn-consistent direction — the holder/finisher plays first (batch of the FST resolve button; --max-spread <s> leaves dearer rows for manual)",
    run: async (project, options, ctx) => {
      await labelsForSpread(project, ctx);
      // Per-track energy the crosstalk rule needs, through the fetcher (as redact-bleeds).
      const tracks = await resolveTrackEnergyAsync(project, {
        fetcher: ctx.fetchAudio,
      });
      if (tracks.length < 2) {
        const stats: SpreadCrosstalkStats = { rows: 0, applied: 0, totalSilence: 0, skipped: [], sample: [] };
        return { doc: project.doc, stats };
      }
      const res = computeSpreadCrosstalk(project, project.doc, tracks, { maxCost: options.maxSpread });
      const stats = spreadBatchStats(res, true);
      return { doc: res.project.doc, stats, historyEntries: res.entries };
    },
    nameSuffix: " (crosstalk)",
    hasChanges: (stats) => stats.applied > 0,
  },
  "spread-tight-seam": {
    labels: { imprint: false, onlyOlder: true },
    description: "Open every tight-seam (graze) lint row — a MINOR de-overlap so the turn has a clean cut (batch of the FST resolve button)",
    run: async (project, options, ctx) => {
      await labelsForSpread(project, ctx);
      const tracks = await resolveTrackEnergyAsync(project, {
        fetcher: ctx.fetchAudio,
      });
      if (tracks.length < 2) {
        const stats: SpreadCrosstalkStats = { rows: 0, applied: 0, totalSilence: 0, skipped: [], sample: [] };
        return { doc: project.doc, stats };
      }
      const res = computeSpreadTightSeam(project, project.doc, tracks);
      const stats = spreadBatchStats(res, false);
      return { doc: res.project.doc, stats, historyEntries: res.entries };
    },
    nameSuffix: " (tight-seam)",
    hasChanges: (stats) => stats.applied > 0,
  },
  "apply-strikes": {
    oneComposition: true,
    description: "Apply externally-struck markdown (from dump --strikes) back as blocked taus",
    run: async (project, options) => {
      const struckMarkdown = readFileSync(options.from, "utf8");
      const { edits, stats } = computeApplyStrikesEdits(project, {
        compositionName: options.compositionName,
        struckMarkdown,
      });
      if (edits.length === 0) return { doc: project.doc, stats };
      const updated = applyEdits(project, edits, { share: true });
      return { doc: updated.doc, stats , edits };
    },
    nameSuffix: " (strikes)",
    hasChanges: (stats) => (stats.tausEdited ?? 0) > 0,
  },
  "apply-effects": {
    description: "Add compressor + limiter to sequence scenes (LEGACY: the dynamics chain is now baked into the auphonic-enhance masters; do not run on new episodes)",
    run: async (project) => {
      const { edits, stats } = computeEffectsEdits(project);
      if (edits.length === 0) return { doc: project.doc, stats };
      const updated = applyEdits(project, edits, { share: true });
      return { doc: updated.doc, stats , edits };
    },
    nameSuffix: " (effects)",
    hasChanges: (stats) => (stats.effectsAdded ?? 0) > 0,
  },
  "clear-effects": {
    description: "Take every effect off the tracks (an older episode's compressor and limiter: the recordings have their own dynamics now, and export-wav refuses them); undone in one",
    run: async (project) => {
      const { edits, stats } = computeClearEffectsEdits(project);
      if (edits.length === 0) return { doc: project.doc, stats };
      const updated = applyEdits(project, edits, { share: true });
      return { doc: updated.doc, stats, edits };
    },
    nameSuffix: " (no effects)",
    hasChanges: (stats) => stats.tracks.length > 0,
  },
  "reset-sequence-words": {
    description: "Set the stored sequence text's words to our roll-up's picks where they differ (after the app re-rolled it), with the composition clips over them; separators are reset-sequence-breaks'",
    run: async (project, options) => {
      const { edits, stats } = computeResetWordEdits(project, options);
      if (edits.length === 0) return { doc: project.doc, stats };
      const updated = applyEdits(project, edits, { share: true });
      return { doc: updated.doc, stats, edits };
    },
    nameSuffix: " (words reset)",
    hasChanges: (stats) => stats.stretches > 0,
  },
  "reset-sequence-breaks": {
    description: "Reset the stored sequence text's paragraph breaks and spacing to our roll-up's rule, words kept (after the app re-rolled it; see lint seq-breaks-not-ours)",
    run: async (project, options) => {
      const { edits, stats } = computeResetBreakEdits(project, options);
      if (edits.length === 0) return { doc: project.doc, stats };
      const updated = applyEdits(project, edits, { share: true });
      return { doc: updated.doc, stats, edits };
    },
    nameSuffix: " (breaks reset)",
    hasChanges: (stats) => stats.changed > 0,
  },
  "adopt-rollup": {
    description: "Rebuild the whole sequence text (words, times, separators) under our current roll-up rule; the commit records the rule's version (an undo barrier: a DRY RUN without --apply)",
    run: async (project, options) => {
      const { edits, stats } = computeAdoptRollupEdits(project, options);
      const updated = applyEdits(project, edits, { share: true });
      return { doc: updated.doc, stats, edits };
    },
    nameSuffix: " (roll-up adopted)",
    // A commit needs a change: when the stored text already is what the rule writes, there is
    // nothing to post, and so no note to record the version by.
    hasChanges: (stats) => stats.words.places > 0 || stats.separators > 0,
  },
  "resolve-slivers": {
    oneComposition: true,
    labels: { imprint: false },
    description: "Resolve trim-residue slivers: absorb build gaps (length kept), delete orphan stubs, dismiss harmless silence",
    run: async (project, options, ctx) => {
      // Self-labeling, same contract as remove-fillers: the two silence gates read the
      // labeling, so a project that has never been tiled would otherwise silently absorb
      // nothing and report a clean run. Freshness-guarded, so it is a no-op when current.
      await ensureLabels(project, {
        fetcher: ctx.fetchAudio,
        preferExisting: true,
        projectId: ctx.projectId,
      });
      // trackMeta is THE name resolver, and `readTrackLabels` (lib/labels.ts trackLabelFile) the
      // file resolver ensure-labels writes through. Deriving either any other way reads no
      // labeling, and the failure is silent: every sliver reports "not labelled silence" and the
      // op looks like a clean no-op.
      const tracks = project.tracks
        .map((t, i) => {
          const meta = trackMeta(project, t, i);
          return meta ? { track: { name: meta.name, speakerId: meta.speakerId }, labels: readTrackLabels(project, t, meta, labelsDirFor(localProjectId(project.doc))) } : null;
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);
      // Say it out loud rather than reporting a clean run off no data.
      for (const { track, labels } of tracks) {
        const { why } = asCurrent(labels);
        if (why) console.log(filledIn(`   ⚠ no labels to go by for ${track.name} (${why}) — nothing is absorbed where that track plays; ${RELABEL_HINT}`));
      }
      const tiles = silenceTilesByRef(project, tracks.map(({ track, labels }) => ({ track, tilings: asCurrent(labels).tilings ?? null })));
      const ignores = readIgnores(ctx.projectId);
      const labelsByName = new Map<string, (typeof tracks)[number]["labels"]>(tracks.map((t) => [t.track.name, asCurrent(t.labels).is === "current" ? t.labels : null]));
      const { edits, stats, keeps } = computeResolveSliverEdits(project, {
        compositionName: options.compositionName,
        tiles,
        // the rule's pause verdict: a piece of a pause is info already, so no dismissal for it
        labelsFor: (name) => labelsByName.get(name) ?? null,
        // a sliver dismissed in FST is a keeper — never absorbed or deleted behind its back
        isIgnored: ignoredIn(project, "tau-suspect-sliver", ignores),
      });
      if (edits.length === 0) return { doc: project.doc, stats, keeps };
      const updated = applyEdits(project, edits, { share: true });
      return { doc: updated.doc, stats, edits, keeps };
    },
    nameSuffix: " (slivers)",
    hasChanges: (stats) => (stats.absorbed ?? 0) + (stats.deleted ?? 0) > 0,
  },
  "merge-contiguous": {
    oneComposition: true,
    description: "Collapse clips that were dragged flush — one clip stored as two (lossless)",
    run: async (project, options, ctx) => {
      const { edits, stats } = computeMergeContiguousEdits(project, {
        compositionName: options.compositionName,
      });
      const scopedEdits = scoped(project, ctx.editScope, options.compositionName, edits);
      if (scopedEdits.length === 0) return { doc: project.doc, stats };
      const updated = applyEdits(project, scopedEdits, { share: true });
      return { doc: updated.doc, stats, edits: scopedEdits };
    },
    nameSuffix: " (merged)",
    hasChanges: (stats) => (stats.runs ?? 0) > 0,
  },
};

// ─── Main ────────────────────────────────────────────────────────────────────

/** Per-op default options from edit-defaults.yaml (package root) — explicit CLI
 *  flags override. Missing/empty file ⇒ no defaults. */
export function loadEditDefaults(): Record<string, OptionTexts | undefined> {
  const p = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "edit-defaults.yaml");
  if (!existsSync(p)) return {};
  const parsed = parseYaml(readFileSync(p, "utf-8")) ?? {};
  const out: Record<string, Record<string, string>> = {};
  for (const [op, opts] of Object.entries(parsed as Record<string, unknown>)) {
    if (opts && typeof opts === "object") {
      out[op] = Object.fromEntries(Object.entries(opts as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
    }
  }
  return out;
}

export async function main(): Promise<void> {
  const { positional, options } = commandFlags("edit", {
    values: ["name", "composition", "speed", "sequence", "pool", "only", "max-spread", "range"], reads: ["draft", "from"],
    booleans: ["keep-breaths", "dry-run", "apply", "force", "no-sync", ...GATE_FLAGS],
    aliases: { "silent-speed": "speed" }, // the flag's old name
  });
  const force = "force" in options;
  if (positional.length === 0) {
    console.error("Usage: descript edit <operation> [project] [composition] [options]");
    console.error("");
    console.error("Operations:");
    for (const [name, op] of Object.entries(OPERATIONS)) {
      console.error(`  ${name.padEnd(25)} ${op.description}`);
    }
    console.error("");
    console.error("Legacy aliases: trim-silence, speed-silence, absorb-slivers");
    console.error("");
    console.error("All edits are live. If you need safety, run `descript clone <project>` first.");
    console.error("If no project ID is given, shows a picker of recent projects.");
    process.exit(EXIT.error);
  }

  const run = orFlagExit(() => planEditRun(positional, options));
  if ("error" in run) {
    for (const line of run.error) console.error(line);
    process.exit(EXIT.error);
  }
  const { ops: sortedOps, input, notes, options: namedOptions, needsReturnGate } = run.plan;
  for (const note of notes) console.log(note);
  const { dryRun, toSave } = howItSaves(sortedOps, options);

  // 1. Auth + resolve project ID
  const { jwt, projectId } = await resolveProjectId(input);
  // the episode whose files follow the edit, asked before anything is written
  const episodeToml = "no-sync" in options ? null : dataTomlOfProject(projectId);

  // 2. Fetch project
  console.log(dryRun ? "\n2. Fetching project (read-only)..." : "\n2. Fetching project...");
  // share: true — every op above uses immer-safe handlers (replaceTau / rebuildSequenceAlignment /
  // setSceneEffects / addComposition), so the structural-sharing fast commit applies to the whole
  // pipeline.
  const { store, project: loadedProject, projectInfo, target: { compName, scope, inScope, editScope } } = await openLive(jwt, projectId, {
    apply: !dryRun, force, share: true,
    gate: needsReturnGate,
    resolve: (p, { name }) => {
      // the composition typed, by its own name from here on: the ops, the action log and the notes all go by it
      // (after create-composition, the one it makes: below)
      const creates = sortedOps.includes("create-composition");
      const typed = compositionForOps(p.compositions, creates ? [] : sortedOps, namedOptions.compositionName, name);
      // Sequence twins (lib/sequence-twins.ts): a project with two sequences over the same
      // recordings is edited within ONE — the one --sequence names, else the one --composition plays;
      // with neither, refuse rather than act on the first. No twins: no scope, as before.
      const within = resolveSequenceScope(p, { sequence: namedOptions.sequence, composition: typed ?? namedOptions.compositionName });
      const inScope = scopedProject(p, within);
      return { compName: typed, scope: within, inScope, editScope: namedOptions.only ? resolveEditScope(inScope, namedOptions.only) : undefined };
    },
  });
  console.log(`   Project: "${projectInfo.name}"`);
  if (compName) namedOptions.compositionName = compName;
  let project = inScope;
  if (scope) console.log(`   Sequence: ${describeScope(loadedProject, scope)} (sequences over the same recordings left out)`);
  if (editScope) console.log(`   --only: edits restricted to clips from ${editScope.resolved}`);
  const editDefaults = loadEditDefaults();
  let anyChanges = false;

  const fetchAudio = (assetGuid: string) => downloadMediaAudio(jwt, projectId, assetGuid);

  // Action-log rows for every removal this run made — recorded only AFTER the save
  // lands (below), so a failed persist leaves no orphan History rows. Each op's lanes
  // are derived from its edits against the doc it saw (preProject), so per-op capture
  // is exact even across a multi-op pipeline.
  const history: HistoryPart[] = [];
  // resolve-slivers' harmless silences: dismissals for the FST ignore store, recorded once
  // the run is real. Not edits, so they land even when nothing else changed.
  const keeps: SliverKeep[] = [];

  for (const opName of sortedOps) {
    console.log(`\n3. Applying: ${opName}...`);
    const defaults = editDefaults[opName] ?? {};
    const defaulted = Object.entries(defaults).filter(([k]) => !(k in namedOptions));
    if (defaulted.length > 0) {
      console.log(`   (edit-defaults.yaml: ${defaulted.map(([k, v]) => `${k}=${v}`).join(", ")})`);
    }
    const preProject = project;
    resetWorkCounters();
    const opStart = Date.now();
    const result = await runOperation(plannedOp(opName, { ...defaults, ...namedOptions }), project, { projectId, fetchAudio, editScope });
    const opSecs = (Date.now() - opStart) / 1000;
    project = resolveProject(result.doc, scope ? { scope } : undefined);
    if (result.made !== undefined) namedOptions.compositionName ??= result.made;
    // Under --only the stats describe the unscoped plan; what counts is whether an edit survived the filter.
    if (editScope ? result.doc !== preProject.doc : result.changed) anyChanges = true;
    for (const line of result.report) console.log(line);
    // Whole-project work this step did. A step that edits N things should not show N of these.
    console.log(
      `   work: ${opSecs.toFixed(1)}s · ${workCounters.applyCalls} apply call(s) · ${workCounters.transcriptRebuilds} transcript rebuild(s) · ` +
        `${workCounters.fullResolves} full resolve(s)${workCounters.lightResolves ? ` · ${workCounters.lightResolves} light` : ""}`,
    );
    if (result.keeps) keeps.push(...result.keeps);
    const { historyEntries: made, edits = [] } = result;
    if (made?.length || edits.length) history.push({ op: opName, comp: namedOptions.compositionName, run: opName, pre: preProject, ...(made?.length ? { rows: () => made } : { edits }) });
  }

  // Dismissals only touch local review state (.fst-ignores/), never the project, so they are recorded
  // whether or not anything else changed, but not when the save was refused or failed: they were judged on
  // the timeline it would have left. Identity matches what FST's own /ignore records: source span +
  // raw-clock spans against the loaded doc, within the chosen sequence (over two sequences of the same
  // recordings a track name is two tracks, and reading clocks on the whole project refuses).
  const judgedIn = !dryRun && keeps.length > 0 ? scopedProject(loadedProject, scope) : null;
  const dismissed = judgedIn ? dismissalsOf(judgedIn, keeps, namedOptions.compositionName) : [];
  const recordDismissed = (): void => {
    for (const k of dismissed) addIgnore(projectId, k);
    if (dismissed.length > 0) console.log(`   Dismissed ${dismissed.length} harmless sliver(s) in FST.`);
  };

  if (!anyChanges) {
    recordDismissed();
    console.log("\nNothing to change — no edit needed.");
    store.discard(projectId);
    return;
  }

  // An edit can change the sequence's words (a spread brings talked-over words back), so an episode whose
  // data.toml names this project has its transcript and drafts carried after the save. Asked before it,
  // while the loaded document is still in hand: which of the episode's
  // drafts say what their compositions play (lib/episode/follow.ts runs `pull` for those after).
  const inStepBefore = episodeToml && !dryRun ? await compositionsInStep(episodeToml, loadedProject.doc) : [];
  // The commit says which passes made it and which composition they were aimed at: that note
  // in the project's own log is what later tells a rebuild whether it is safe (lib/episode/stage.ts).
  // adopt-rollup's word in the note is the rule's version, which is what lib/episode/rollup-version.ts reads
  const noteOps = sortedOps.map((o) => (o === "adopt-rollup" ? rollupNoteOp(ROLLUP_VERSION) : o));
  const saved = await finishLiveEdit({
    store, projectId, project, apply: !dryRun, step: 4, forcePastGate: force, toSave,
    note: { ops: noteOps },
    history,
    ...(episodeToml ? { follow: { dataToml: episodeToml, inStep: inStepBefore } } : {}),
  });
  if (!saved) return;
  recordDismissed();

  const url = `https://web.descript.com/${projectId}`;
  console.log(`\n--- Done (live edit) ---`);
  console.log(`URL: ${url}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runMain(main);
}
