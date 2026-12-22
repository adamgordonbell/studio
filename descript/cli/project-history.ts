#!/usr/bin/env tsx
/**
 * Print a Descript project's edit-history timeline from the full CRDT commit log.
 *
 * Answers: when and how was this project built, and which edits came from our
 * programmatic build-comp pipeline (CLI) vs manual hand-editing in the Descript
 * desktop app? This is the audit tool for "which episodes used build-composition,
 * and what touched them when."
 *
 * Provenance is inferred from the metadata that SURVIVES a read (the server strips
 * the write-time `debug.app.variant` block): `edit.message` ("In-place edit via CLI",
 * "Duplicating from project" = our CLI) and `edit.actionType` (EDITOR/* = desktop app).
 * See lib/transport/history.ts for the classifier.
 *
 * History is PROJECT-LEVEL (CRDT commits mutate the whole document). Composition
 * names are attributed per-commit from the delta paths when cheaply derivable, and
 * `--composition <name>` filters to commits that touched a matching composition.
 *
 * Usage:
 *   descript history <project>
 *   descript history <project-id> --composition "122 gate"
 *   descript history <project-id> --full        # one line per commit (default)
 *   descript history <project-id> --json
 *   descript history <project-id> --lint        # replay the log, lint each step: where it broke
 *   descript history <project-id> --replay [N]  # replay the log, per-commit structural diff of the last N
 *
 * `--lint` replays every commit from the start and runs the save-gate rules (plus drift) after
 * each, printing only the commits where the findings change. The last CLEAN line before the
 * first finding is the restore point; the commit after it is the one to explain. Built from
 * the 2026-09-27 hunt that pinned a real video project's breakage to two CLI trims (#67, #68).
 *
 * `--replay [N]` (default 25) replays the same way and prints, for each of the last N commits,
 * WHAT MOVED: per scene and composition, clip order / added / removed / geometry (ref, offset,
 * duration, speed, gain) / text-only changes, plus any alignment or ref-duration change. This
 * is the "did that commit touch audio or only text" question. Built from the 2026-10-23 scare on
 * a real episode where playback and transcript seemed to disagree after a text repair: the replay showed
 * commit #214 changed text only and the audio clocks were untouched (a stale render in the app).
 */

import {
  api,
  fetchCommitLog,
  classifyCommit,
  summarizeDelta,
  buildCompositionNameMap,
  applyDelta,
  assertSparseGraph,
  type LogCommit,
  type CommitSource,
} from "../lib/descript-api.js";
import type { DescriptDocument, ProjectInfo, SparseGraph } from "../lib/types.js";
import { runLint, saveGateRules, saveGateNoNewRules } from "../lib/lint/index.js";
import { commandFlags, numFlag, orFlagExit } from "./flags.js";
import { resolveProjectId } from "./shared.js";

const SOURCE_LABEL: Record<CommitSource, string> = {
  cli: "CLI ",
  app: "app ",
  server: "srvr",
  unknown: "????",
};

function fmtTimestamp(ts: string | undefined): string {
  if (!ts) return "(no timestamp)     ";
  // 2026-06-02T20:16:20.202Z -> 2026-06-02 20:16:20
  return ts.replace("T", " ").replace(/\.\d+Z$/, "").replace("Z", "");
}

/** Reconstruct the current document via sparse_graph (for composition name attribution). */
async function fetchCurrentDoc(jwt: string, projectId: string): Promise<DescriptDocument | undefined> {
  try {
    const graph = await api<SparseGraph>("GET", `/projects/${projectId}/collab/sparse_graph`, null, jwt);
    assertSparseGraph(graph, "sparse_graph");
    let doc: unknown;
    if (graph.snapshot) {
      doc = await api<unknown>("GET", `/snapshots/${graph.snapshot.id}?project=${projectId}`, null, jwt);
    }
    for (const commit of graph.commits || []) {
      const c = commit;
      doc = applyDelta(doc, c.delta || c.graph?.delta);
    }
    return doc as DescriptDocument | undefined;
  } catch {
    return undefined; // attribution is best-effort; timeline still works without names
  }
}

async function main(): Promise<void> {
  // --full is the default's name: one line per commit
  const { positional: [input], options } = commandFlags({ values: ["composition"], optional: ["replay"], booleans: ["json", "lint", "full"] });
  const json = "json" in options;
  const compFilter = options.composition;
  const replay = orFlagExit(() => numFlag(options, "replay", { min: 1, int: true })); // may be left out

  if (!input) {
    console.error("Usage: descript history <project> [--composition <name>] [--json] [--lint]");
    process.exit(1);
  }

  const { jwt, projectId } = await resolveProjectId(input, console.error);

  const project = await api<ProjectInfo>("GET", `/projects/${projectId}`, null, jwt);
  const { commits, partial } = await fetchCommitLog(jwt, projectId);
  if ("lint" in options) {
    lintBisect(project, commits, partial);
    return;
  }
  if (options.replay !== undefined) {
    replayStructure(project, commits, partial, replay ?? 25);
    return;
  }
  const doc = await fetchCurrentDoc(jwt, projectId);
  const compNames = buildCompositionNameMap(doc);

  // Build rows
  interface Row {
    ts: string | undefined;
    source: CommitSource;
    label: string;
    summary: string;
    compositions: string[];
  }
  const rows: Row[] = commits.map((c: LogCommit) => {
    const source = classifyCommit(c);
    const delta = c.graph?.delta ?? c.delta;
    const ds = summarizeDelta(delta, compNames);
    // Prefer actionType (desktop) or message (cli/server) as the label.
    const label = c.edit?.actionType?.replace(/^EDITOR\//, "") ?? c.edit?.message ?? "(no label)";
    return { ts: c.server?.timestamp, source, label, summary: ds.text, compositions: ds.compositions };
  });

  const filtered = compFilter
    ? rows.filter((r) => r.compositions.some((n) => n.toLowerCase().includes(compFilter.toLowerCase())))
    : rows;

  if (json) {
    console.log(JSON.stringify({ project: project.name, projectId, partial, commits: filtered }, null, 2));
    return;
  }

  // ─── Header ───────────────────────────────────────────────────────────────
  const timestamps = rows.map((r) => r.ts).filter(Boolean) as string[];
  timestamps.sort();
  const counts: Record<CommitSource, number> = { cli: 0, app: 0, server: 0, unknown: 0 };
  for (const r of rows) counts[r.source]++;

  console.log(`\n${project.name}  (${projectId})`);
  console.log("─".repeat(Math.min(72, project.name.length + projectId.length + 4)));
  console.log(`${commits.length} commits${partial ? " (PARTIAL — server truncated log)" : ""}`);
  if (timestamps.length) {
    console.log(`Range: ${fmtTimestamp(timestamps[0])}  →  ${fmtTimestamp(timestamps[timestamps.length - 1])}`);
  }
  console.log(`Provenance: ${counts.cli} CLI (build-comp/programmatic), ${counts.app} app (manual desktop edits), ${counts.server} server (import/merge)${counts.unknown ? `, ${counts.unknown} unknown` : ""}`);
  if (compFilter) {
    console.log(`Filter: composition matching "${compFilter}" → ${filtered.length} commits`);
  }
  console.log("");

  // ─── Timeline ─────────────────────────────────────────────────────────────
  for (const r of filtered) {
    const ts = fmtTimestamp(r.ts);
    const src = SOURCE_LABEL[r.source];
    const label = r.label.padEnd(46).substring(0, 46);
    console.log(`  ${ts}  ${src}  ${label}  ${r.summary}`);
  }
  console.log("");
}

/** Replay the log from commit 0, linting after each; print the commits where findings change. */
function lintBisect(project: ProjectInfo, commits: LogCommit[], partial: boolean): void {
  console.log(`\n${project.name} — ${commits.length} commits${partial ? " (PARTIAL log: replay starts mid-history, results unreliable)" : ""}`);
  const rules = [...saveGateRules, ...saveGateNoNewRules];
  let doc: unknown;
  let prev = "";
  commits.forEach((c, i) => {
    doc = applyDelta(doc, c.graph?.delta ?? c.delta);
    if (!(doc as DescriptDocument | undefined)?.compositions) return;
    const result = runLint(structuredClone(doc) as DescriptDocument, rules);
    const sig = rules
      .map((r) => [r.name, result.issuesByRule.get(r.name)?.length ?? 0] as const)
      .filter(([, n]) => n > 0)
      .map(([name, n]) => `${name}=${n}`)
      .join(" ");
    if (sig === prev) return;
    const label = c.edit?.actionType?.replace(/^EDITOR\//, "") ?? c.edit?.message ?? "";
    console.log(`  #${String(i).padStart(4)}  ${fmtTimestamp(c.server?.timestamp)}  ${SOURCE_LABEL[classifyCommit(c)]}  ${label.padEnd(30).substring(0, 30)}  ${sig || "CLEAN"}`);
    prev = sig;
  });
  console.log("");
}

// ─── --replay: what each commit moved ────────────────────────────────────────

type ClipRow = { order: string[]; geo: Map<string, string>; text: Map<string, string> };
interface StructureSnapshot {
  scenes: Record<string, ClipRow>;
  comps: Record<string, ClipRow>;
  align: Record<string, { n: number; last: number | undefined; sig: string }>;
  refDur: string;
}

interface ClipShape { id: string; text?: { string?: string }; audioSegment?: { mediaRefId?: string; offset?: number; duration?: number; speed?: number; gain?: number } }
interface TimelineOwner { id?: string; name?: string; timeline?: { superTau?: { taus?: ClipShape[] } } }

function clipRow(taus: ClipShape[]): ClipRow {
  const geo = new Map<string, string>();
  const text = new Map<string, string>();
  for (const t of taus) {
    const a = t.audioSegment ?? {};
    geo.set(t.id, `${a.mediaRefId ?? "-"}|${a.offset}|${a.duration}|${a.speed ?? 1}|${a.gain ?? 1}`);
    text.set(t.id, t.text?.string ?? "");
  }
  return { order: taus.map((t) => t.id), geo, text };
}

function snapshotStructure(doc: DescriptDocument): StructureSnapshot {
  const out: StructureSnapshot = { scenes: {}, comps: {}, align: {}, refDur: "" };
  for (const s of (doc.sequenceScenes ?? []) as TimelineOwner[]) out.scenes[s.name ?? s.id ?? "?"] = clipRow(s.timeline?.superTau?.taus ?? []);
  for (const c of (doc.compositions ?? []) as TimelineOwner[]) out.comps[c.name ?? c.id ?? "?"] = clipRow(c.timeline?.superTau?.taus ?? []);
  const refs = doc.mediaLibrary?.mediaRefs ?? [];
  for (const m of refs) {
    const al = m.voiceover?.metadata?.alignment;
    if (!al) continue;
    // Cheap signature: count + the text length + the first 50 start times. Catches a rebuilt or
    // truncated alignment without hashing 20k words per commit.
    const sig = `${al.length}:${al.map((w) => w.word).join(" ").length}:${al.slice(0, 50).map((w) => w.startTime).join(",")}`;
    out.align[m.id.slice(0, 8)] = { n: al.length, last: al[al.length - 1]?.endTime, sig };
  }
  out.refDur = refs.map((m) => `${m.id.slice(0, 8)}:${(m as { duration?: number }).duration ?? (m.voiceover as { duration?: number } | undefined)?.duration ?? "?"}`).join(" ");
  return out;
}

/** One phrase per changed timeline: ORDER, +added, -removed, geo~N (clip moved/resized), text~N (text only). */
function diffClipRow(a: ClipRow | undefined, b: ClipRow): string {
  if (!a) return "new";
  const parts: string[] = [];
  let geoCh = 0, txtCh = 0, added = 0, removed = 0;
  for (const [id, v] of b.geo) { if (!a.geo.has(id)) added++; else if (a.geo.get(id) !== v) geoCh++; }
  for (const id of a.geo.keys()) if (!b.geo.has(id)) removed++;
  for (const [id, v] of b.text) if (a.text.has(id) && a.text.get(id) !== v && a.geo.get(id) === b.geo.get(id)) txtCh++;
  if (a.order.join() !== b.order.join()) parts.push("ORDER");
  if (added) parts.push(`+${added}`);
  if (removed) parts.push(`-${removed}`);
  if (geoCh) parts.push(`geo~${geoCh}`);
  if (txtCh) parts.push(`text~${txtCh}`);
  return parts.length ? parts.join(" ") : "same";
}

/** Replay the log and print what each of the last `n` commits moved (see the header). */
function replayStructure(project: ProjectInfo, commits: LogCommit[], partial: boolean, n: number): void {
  console.log(`
${project.name} — ${commits.length} commits${partial ? " (PARTIAL log: replay starts mid-history, results unreliable)" : ""}, structural diff of the last ${Math.min(n, commits.length)}`);
  let doc: unknown;
  let prev: StructureSnapshot | undefined;
  const start = Math.max(0, commits.length - n);
  commits.forEach((c, i) => {
    doc = applyDelta(doc, c.graph?.delta ?? c.delta);
    const d = doc as DescriptDocument | undefined;
    if (!d?.compositions) return;
    const s = snapshotStructure(d);
    if (i >= start && prev) {
      const lines: string[] = [];
      for (const k of Object.keys(s.scenes)) { const r = diffClipRow(prev.scenes[k], s.scenes[k]); if (r !== "same") lines.push(`scene ${k}: ${r}`); }
      for (const k of Object.keys(s.comps)) { const r = diffClipRow(prev.comps[k], s.comps[k]); if (r !== "same") lines.push(`comp ${k}: ${r}`); }
      for (const k of Object.keys(s.align)) {
        const a = prev.align[k], b = s.align[k];
        if (!a || a.sig !== b.sig) lines.push(`align ${k}: ${a?.n ?? "-"}→${b.n} words, last ${a?.last?.toFixed(1) ?? "-"}→${b.last?.toFixed(1) ?? "-"}`);
      }
      if (prev.refDur !== s.refDur) lines.push(`refDur: ${prev.refDur} → ${s.refDur}`);
      const label = c.edit?.actionType?.replace(/^EDITOR\//, "") ?? c.edit?.message ?? "";
      console.log(`  #${String(i + 1).padStart(4)}  ${fmtTimestamp(c.server?.timestamp)}  ${SOURCE_LABEL[classifyCommit(c)]}  ${label.padEnd(30).substring(0, 30)}  ${lines.join(" ; ") || "no structural change"}`);
    }
    prev = s;
  });
  console.log("");
}

main().catch((err: Error) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
