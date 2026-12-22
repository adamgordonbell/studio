#!/usr/bin/env tsx
/**
 * fix-run.ts — run fix types over a project automatically, each one checked and, if it makes
 * the episode worse, taken back at once.
 *
 *   descript fix-run <project | episode> --ops a,b[,…]                 # DRY RUN: what each would do
 *   descript fix-run <project | episode> --ops a,b --apply            # save each kept op as its own commit
 *     [--allow-unproven a,b]   run ops whose undo is not proven exact (it says so)
 *     [--composition <name>]   passed to the ops that take one; needed when one of them works in a single
 *                              composition (silence-fillers) and the project has several
 *     [--sequence <name>]      where two sequences play the same recordings: the one every op acts on
 *                              (else the one --composition plays; neither refuses — lib/sequence-scope.ts)
 *     [--no-sync]              with --apply: leave the episode's files for `descript sync`
 *     [--verbose]              show the store's text validation warnings (counted otherwise)
 *
 * What may run, and in what order, is lib/fst/fix-ops.ts: the table of fix types. An op is
 * automatic only when its undo is proven exact by a test; the others are refused unless named
 * in --allow-unproven. The ops run in the table's order whatever order they are given in.
 *
 * For each op (lib/fst/fix-run.ts): apply it in memory, judge the document — the episode chain
 * check (when an episode's data.toml names the project; lib/episode/chain-check.ts) and the
 * doc-only lint counts — against the state before it, with the episode's files carried along
 * as `descript sync` / `descript pull` would carry them. Not worse: keep it (with --apply, one
 * commit `studio: <op>` and its rows as one run in the action log). Worse: undo it with the
 * revert engine, check the undo gave the text back, report it, and go on without it. A failed
 * undo or self-check stops the run.
 *
 * Worse means: a link that held now fails (or can no longer be checked), a link has more
 * places that differ, `sync` / `pull` would refuse to carry the edit into the files (simulated,
 * with the same legal-cut check they run: the link could not be brought back in step), lint
 * reports more errors, or a regression rule (REGRESSION_RULES in lib/fst/fix-ops.ts) reports
 * more findings. A line per op as it starts; the table at the end.
 *
 * Before any op runs, an op that labels the project first (remove-fillers, silence-fillers,
 * resolve-slivers) is refused when the labels' Python environment is missing and a track's
 * labeling is not current (`labelsPreflight`); the rest still run.
 *
 * Undo later by type: `descript revert <project> --op <type>`. docs/fix-runs.md has the whole
 * story, and what is not guaranteed.
 *
 * Exit codes (FIX_RUN_EXIT): 0 every op asked for was kept or had nothing to do; 3 some op was
 * undone (it made the episode worse) or refused; 1 the run stopped (an undo failed) or crashed;
 * 2 usage.
 */

import { commandFlags, GATE_FLAGS } from "./flags.js";
import { compositionOrExit, resolveProjectId } from "./shared.js";
import { ProjectStore } from "../lib/store/project-store.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { cname } from "../lib/pick-comp.js";
import { describeScope, resolveSequenceScope, scopedProject } from "../lib/sequence-scope.js";
import { downloadMediaAudio } from "../lib/descript-api.js";
import { allRules, isDocOnly, runLint } from "../lib/lint/index.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { addResolved } from "../lib/fst/resolved.js";
import { FIX_RUN_EXIT, fixRunExitCode, fixRunTable, planFixRun, runFixes, type CheckState, type Checker } from "../lib/fst/fix-run.js";
import { chainLinks, followFilesChecked, type ChainFiles } from "../lib/episode/chain-check.js";
import { legalCutText } from "../lib/episode/legal-cut.js";
import { REGRESSION_RULES } from "../lib/fst/fix-ops.js";
import { dataTomlOfProject, openEpisodeIfNamed } from "./open-episode.js";
import { compositionsInStep } from "../lib/episode/comp-plays.js";
import { followEpisode } from "../lib/episode/follow.js";
import { getOperation, loadEditDefaults, type OperationName } from "./edit-project.js";
import type { DescriptDocument, ResolvedProject } from "../lib/types.js";
import { episodeFiles, gateFlags, returnGateBeforeEdit } from "./return-gate.js";
import { labelsNeedPython, labelsPythonPresent } from "./ensure-labels.js";

/** The ops among `names` that would need the labels' Python environment when it is missing,
 *  each with the reason in plain words. Empty when the environment is there. */
export function labelsPreflight(project: ResolvedProject, names: string[], projectId?: string, present: boolean = labelsPythonPresent()): Record<string, string> {
  if (present) return {};
  const out: Record<string, string> = {};
  for (const name of names) {
    const labels = getOperation(name as OperationName)?.labels;
    if (!labels) continue;
    const tracks = labelsNeedPython(project, { imprint: labels.imprint, projectId });
    if (tracks.length === 0) continue;
    out[name] = `needs the labels' Python environment to label ${tracks.map((t) => `"${t}"`).join(", ")}${labels.imprint ? " (and score their fillers)" : ""}, and they cannot run here: uv (https://docs.astral.sh/uv/) is not installed and there is no python/.venv (see descript/README.md)`;
  }
  return out;
}

/** The doc-only lint: how many findings, how many errors, and each regression rule's count. */
function lintCounts(doc: DescriptDocument): CheckState["lint"] {
  const r = runLint(structuredClone(doc), allRules.filter(isDocOnly));
  let errors = 0;
  for (const issues of r.issuesByRule.values()) errors += issues.filter((i) => i.severity === "error").length;
  const watch = Object.fromEntries(REGRESSION_RULES.map((rule) => [rule, r.issuesByRule.get(rule)?.length ?? 0]));
  return { total: r.total, errors, watch };
}

async function main() {
  const { positional, options } = commandFlags({ values: ["ops", "allow-unproven", "composition", "sequence"], booleans: ["apply", "no-sync", "verbose", ...GATE_FLAGS] });
  const apply = "apply" in options;
  const verbose = "verbose" in options;
  const [input] = positional;
  const ops = (options.ops ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!input || ops.length === 0) {
    console.error("Usage: descript fix-run <project | episode> --ops a,b [--apply] [--allow-unproven a,b] [--composition <name>] [--sequence <name>] [--verbose]");
    process.exit(FIX_RUN_EXIT.usage);
  }
  const allowUnproven = (options["allow-unproven"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  let { order, refused } = planFixRun(ops, allowUnproven);
  if (order.length === 0) {
    for (const line of fixRunTable(refused.map((r) => ({ op: r.op, verdict: "refused", rows: 0, why: r.why })))) console.log(line);
    process.exit(FIX_RUN_EXIT.notAllKept);
  }
  console.log(`Order: ${order.map((o) => `${o.name}${o.undoExact === "proven" ? "" : " (undo NOT guaranteed)"}`).join(" → ")}`);
  for (const r of refused) console.log(`refused  ${r.op}: ${r.why}`);

  // The store prints a warning for every clip whose text and words disagree in count, a few
  // lines each and hundreds a run: counted, and shown with --verbose.
  let textWarnings = 0;
  if (!verbose) {
    const warn = console.warn.bind(console);
    console.warn = (...args: unknown[]) => {
      if (typeof args[0] === "string" && args[0].startsWith("Text validation warning")) textWarnings++;
      else warn(...args);
    };
  }

  // an episode (number, folder, data.toml) or a project
  const episode = openEpisodeIfNamed(input);
  const { jwt, projectId } = await resolveProjectId(episode?.projectId ?? input);
  const dataToml = episode?.dataToml ?? dataTomlOfProject(projectId);
  // the return gate: is the stored sequence text still ours? (cli/return-gate.ts)
  await returnGateBeforeEdit(jwt, projectId, { ...gateFlags(), dryRun: !apply, force: false });

  const store = new ProjectStore(jwt);
  const { project: whole, projectInfo } = await store.load(projectId, { share: true });
  console.log(`Project: "${projectInfo.name}"${dataToml ? `\nEpisode: ${dataToml}` : "\n(no episode names this project: lint counts only)"}`);
  // by its own name from here on: the ops and the action log go by it
  const mustName = whole.compositions.length > 1 && order.some((o) => getOperation(o.name as OperationName).oneComposition);
  if (options.composition || mustName) options.composition = cname(compositionOrExit(whole.compositions, options.composition, projectInfo.name));
  // Sequence twins (lib/sequence-twins.ts): every op acts within one sequence, as `descript edit` does.
  let scope;
  try {
    scope = resolveSequenceScope(whole, { sequence: options.sequence, composition: options.composition });
  } catch (e) {
    store.discard(projectId);
    throw e;
  }
  const within = (p: ResolvedProject) => scopedProject(p, scope);
  const loaded = within(whole);
  if (scope) console.log(`Sequence: ${describeScope(whole, scope)} (sequences over the same recordings left out)`);
  const inStep = dataToml ? compositionsInStep(dataToml, loaded.doc) : [];

  // Preflight, before any op runs: an op that labels the project first needs the labels' Python
  // environment for every track whose labeling is not current. Without it the op died mid-run
  // with a bare spawn ENOENT, after the ops before it had done their work. Refused here instead,
  // and the rest run.
  const unavailable = labelsPreflight(loaded, order.map((o) => o.name), projectId);
  if (Object.keys(unavailable).length) {
    ({ order, refused } = planFixRun(ops, allowUnproven, unavailable));
    for (const [op, why] of Object.entries(unavailable)) console.log(`refused  ${op}: ${why}`);
  }

  // The episode's files as `sync` / `pull` would leave them after each op, including where
  // they would refuse to write (the drafts held to the legal-cut check, as the real ones are).
  let files: ChainFiles | null = dataToml ? episodeFiles(dataToml) : null;
  let followed: { to: ResolvedProject; files: ChainFiles } | null = null;
  const checker: Checker = {
    evaluate: (p, from) => {
      if (!files) return { links: [], lint: lintCounts(p.doc) };
      if (!from) return { links: chainLinks(p.doc, files), lint: lintCounts(p.doc) };
      const f = followFilesChecked(files, from.doc, p.doc, legalCutText);
      followed = { to: p, files: f.files };
      return { links: chainLinks(p.doc, f.files), lint: lintCounts(p.doc), follow: f.refused };
    },
    accept: (from, to) => {
      if (files) files = followed?.to === to ? followed.files : followFilesChecked(files, from.doc, to.doc).files;
    },
  };

  const defaults = loadEditDefaults();
  const named: Record<string, unknown> = {
    ...(options.composition ? { compositionName: options.composition } : {}),
    ...(options.sequence ? { sequence: options.sequence } : {}),
  };
  const fetchAudio = (assetGuid: string) => downloadMediaAudio(jwt, projectId, assetGuid);
  let saved = 0;
  let n = 0;
  const t0 = Date.now();
  const clock = () => new Date().toTimeString().slice(0, 8);

  const res = await runFixes(loaded, {
    ops,
    allowUnproven,
    unavailable,
    checker,
    apply: async (op, p) => {
      n++;
      console.log(`\n[${n}/${order.length}] ${op.name}: started ${clock()} (${Math.round((Date.now() - t0) / 1000)} s in)`);
      const run = getOperation(op.name as OperationName);
      const result = await run.run(p, { fetchAudio, projectId, ...(defaults[op.name] ?? {}), ...named });
      run.printStats(result.stats);
      const project = resolveProject(result.doc, scope ? { scope } : undefined);
      const rows = result.historyEntries?.length ? result.historyEntries : result.edits?.length ? manualEntriesForEdits(p, result.edits, { op: op.name, comp: options.composition }) : [];
      return { project, rows, edits: result.edits };
    },
    commit: apply
      ? async (op, p, rows) => {
          await store.save(projectId, p, { note: { ops: [op.name] } });
          saved++;
          // the run's time in the log is when its rows were saved, each op its own
          const at = new Date().toISOString();
          for (const r of rows) r.at = at;
          try {
            addResolved(projectId, rows);
            console.log(`   Saved; recorded ${rows.length} row(s) as one run.`);
          } catch (e) {
            console.warn(`   (saved, but its rows were not recorded, so it cannot be undone by type: ${(e as Error).message})`);
          }
          // the next op starts from the project as saved
          return within((await store.load(projectId, { share: true })).project);
        }
      : undefined,
  });

  if (textWarnings) console.log(`\n(${textWarnings} text validation warning(s) from the store, not shown: --verbose shows them)`);
  console.log(`\n${"─".repeat(20)} fix-run: ${projectInfo.name} ${"─".repeat(20)}`);
  for (const line of fixRunTable(res.steps)) console.log(line);
  if (res.stopped) console.error(`\nSTOPPED: ${res.stopped}. Nothing after it ran.`);

  const applied = res.steps.filter((s) => s.verdict === "applied").length;
  store.discard(projectId);
  if (!apply) console.log(`\n(dry run: ${applied} op(s) would be kept. --apply saves each as its own commit)`);
  else {
    console.log(`\n${saved} op(s) saved.${saved ? ` Undo one later by type: descript revert ${input} --op <type>` : ""}`);
    if (saved && dataToml && !("no-sync" in options)) followEpisode(dataToml, inStep);
  }
  const code = fixRunExitCode(res);
  if (code === FIX_RUN_EXIT.notAllKept) console.log(`(exit ${code}: not every op asked for was kept)`);
  process.exit(code);
}

if (process.argv[1]?.endsWith("fix-run.ts")) {
  main().catch((e) => {
    console.error((e as Error).message);
    process.exit(FIX_RUN_EXIT.stopped);
  });
}
