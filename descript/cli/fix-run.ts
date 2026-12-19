#!/usr/bin/env tsx
/**
 * fix-run.ts — run fix types over a project automatically, each one checked and, if it makes
 * the episode worse, taken back at once.
 *
 *   descript fix-run <project | episode> --ops a,b[,…]                 # DRY RUN: what each would do
 *   descript fix-run <project | episode> --ops a,b --apply            # save each kept op as its own commit
 *     [--allow-unproven a,b]   run ops whose undo is not proven exact (it says so)
 *     [--composition <name>]   passed to the ops that take one (silence-fillers, redact-bleeds)
 *     [--no-sync]              with --apply: leave the episode's files for `descript sync`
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
 * places that differ, or lint reports more errors.
 *
 * Undo later by type: `descript revert <project> --op <type>`. docs/fix-runs.md has the whole
 * story, and what is not guaranteed.
 *
 * Exit 0 when every op ran or was cleanly undone, 1 when one failed or was refused, 2 on usage.
 */

import fs from "node:fs";
import { parseArgs, resolveProjectId } from "./shared.js";
import { ProjectStore } from "../lib/store/project-store.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { downloadMediaAudio } from "../lib/descript-api.js";
import { allRules, isDocOnly, runLint } from "../lib/lint/index.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { addResolved } from "../lib/fst/resolved.js";
import { describeSelfCheck } from "../lib/fst/run-check.js";
import { planFixRun, runFixes, type CheckState, type Checker } from "../lib/fst/fix-run.js";
import { chainLinks, followFiles, type ChainFiles } from "../lib/episode/chain-check.js";
import { dataTomlForProject, findDataToml, loadEpisodePointers } from "../lib/episode/pointers.js";
import { compositionsInStep } from "../lib/episode/comp-plays.js";
import { followEpisode } from "../lib/episode/follow.js";
import { getOperation, loadEditDefaults, type OperationName } from "./edit-project.js";
import type { DescriptDocument } from "../lib/types.js";

/** The doc-only lint: how many findings, how many errors. */
function lintCounts(doc: DescriptDocument): CheckState["lint"] {
  const r = runLint(structuredClone(doc), allRules.filter(isDocOnly));
  let errors = 0;
  for (const issues of r.issuesByRule.values()) errors += issues.filter((i) => i.severity === "error").length;
  return { total: r.total, errors };
}

/** The episode's files as text, for the in-memory chain check. */
function episodeFiles(dataToml: string): ChainFiles {
  const ptr = loadEpisodePointers(dataToml);
  const transcript = ptr.sequenceTranscript && fs.existsSync(ptr.sequenceTranscript) ? fs.readFileSync(ptr.sequenceTranscript, "utf8") : undefined;
  const comps = ptr.compositions.filter((c) => c.transcript === ptr.sequenceTranscript && fs.existsSync(c.draft)).map((c) => ({ name: c.name, draft: fs.readFileSync(c.draft, "utf8") }));
  return { sequenceName: ptr.sequenceName, transcript, comps };
}

const linkLine = (s: CheckState | undefined): string =>
  s ? `${s.links.filter((l) => l.verdict === "fail").length} failing${s.links.some((l) => l.failing) ? ` (${s.links.reduce((n, l) => n + l.failing, 0)} places)` : ""}` : "-";

async function main() {
  const { positional, options } = parseArgs(process.argv.slice(2), ["ops", "allow-unproven", "composition"]);
  const apply = "apply" in options;
  const [input] = positional;
  const ops = (options.ops ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!input || ops.length === 0) {
    console.error("Usage: descript fix-run <project | episode> --ops a,b [--apply] [--allow-unproven a,b] [--composition <name>]");
    process.exit(2);
  }
  const allowUnproven = (options["allow-unproven"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const { order, refused } = planFixRun(ops, allowUnproven);
  if (order.length === 0) {
    for (const r of refused) console.log(`refused  ${r.op}: ${r.why}`);
    process.exit(1);
  }
  console.log(`Order: ${order.map((o) => `${o.name}${o.undoExact === "proven" ? "" : " (undo NOT guaranteed)"}`).join(" → ")}`);

  // an episode (number, folder, data.toml) or a project
  let projectRef = input;
  let dataToml: string | null = null;
  try {
    if (/^\d+$/.test(input) || fs.existsSync(input)) {
      dataToml = findDataToml(input, process.env.STUDIO_CWD ?? process.cwd());
      projectRef = loadEpisodePointers(dataToml).projectId;
    }
  } catch {
    /* not an episode: take it as a project */
  }
  const { jwt, projectId } = await resolveProjectId(projectRef);
  dataToml ??= dataTomlForProject(projectId);

  const store = new ProjectStore(jwt);
  const { project: loaded, projectInfo } = await store.load(projectId, { share: true });
  console.log(`Project: "${projectInfo.name}"${dataToml ? `\nEpisode: ${dataToml}` : "\n(no episode names this project: lint counts only)"}`);
  const inStep = dataToml ? compositionsInStep(dataToml, loaded.doc) : [];

  let files: ChainFiles | null = dataToml ? episodeFiles(dataToml) : null;
  const checker: Checker = {
    evaluate: (p, from) => ({
      links: files ? chainLinks(p.doc, from ? followFiles(files, from.doc, p.doc) : files) : [],
      lint: lintCounts(p.doc),
    }),
    accept: (from, to) => {
      if (files) files = followFiles(files, from.doc, to.doc);
    },
  };

  const defaults = loadEditDefaults();
  const named: Record<string, unknown> = options.composition ? { compositionName: options.composition } : {};
  const fetchAudio = (assetGuid: string) => downloadMediaAudio(jwt, projectId, assetGuid);
  let saved = 0;

  const res = await runFixes(loaded, {
    ops,
    allowUnproven,
    checker,
    apply: async (op, p) => {
      console.log(`\n── ${op.name}`);
      const run = getOperation(op.name as OperationName);
      const result = await run.run(p, { fetchAudio, projectId, ...(defaults[op.name] ?? {}), ...named });
      run.printStats(result.stats);
      const project = resolveProject(result.doc);
      const rows = result.historyEntries?.length ? result.historyEntries : result.edits?.length ? manualEntriesForEdits(p, result.edits, { op: op.name, comp: options.composition }) : [];
      return { project, rows, edits: result.edits };
    },
    commit: apply
      ? async (op, p, rows) => {
          await store.save(projectId, p, { note: { ops: [op.name] } });
          saved++;
          try {
            addResolved(projectId, rows);
            console.log(`   Saved; recorded ${rows.length} row(s) as one run.`);
          } catch (e) {
            console.warn(`   (saved, but its rows were not recorded, so it cannot be undone by type: ${(e as Error).message})`);
          }
          // the next op starts from the project as saved
          return (await store.load(projectId, { share: true })).project;
        }
      : undefined,
  });

  console.log(`\n${"op".padEnd(20)} ${"verdict".padEnd(8)} ${"rows".padStart(5)}  ${"chain before".padEnd(22)} ${"chain after".padEnd(22)} lint errors (findings)`);
  for (const s of res.steps) {
    const lint = s.before && s.after ? `${s.before.lint.errors} → ${s.after.lint.errors} (${s.before.lint.total} → ${s.after.lint.total})` : "-";
    console.log(`${s.op.padEnd(20)} ${s.verdict.padEnd(8)} ${String(s.rows).padStart(5)}  ${linkLine(s.before).padEnd(22)} ${linkLine(s.after).padEnd(22)} ${lint}`);
    if (s.unproven && s.verdict !== "skipped") console.log(`${"".padEnd(20)} undo NOT guaranteed exact (run with --allow-unproven)`);
    if (s.why) console.log(`${"".padEnd(20)} ${s.verdict === "undone" ? "made it worse: " : ""}${s.why}`);
    if (s.selfCheck) console.log(`${"".padEnd(20)} ${describeSelfCheck(s.selfCheck).split("\n").join(`\n${"".padEnd(20)} `)}`);
  }
  if (res.stopped) console.error(`\nSTOPPED: ${res.stopped}. Nothing after it ran.`);

  const applied = res.steps.filter((s) => s.verdict === "applied").length;
  if (!apply) {
    store.discard(projectId);
    console.log(`\n(dry run: ${applied} op(s) would be kept. --apply saves each as its own commit)`);
  } else {
    store.discard(projectId);
    console.log(`\n${saved} op(s) saved. Undo one later by type: descript revert ${input} --op <type>`);
    if (saved && dataToml && !("no-sync" in options)) followEpisode(dataToml, inStep);
  }
  const bad = res.stopped || refused.length || res.steps.some((s) => s.verdict === "failed" || s.verdict === "skipped");
  process.exit(bad ? 1 : 0);
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(2);
});
