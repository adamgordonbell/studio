#!/usr/bin/env tsx
/**
 * seams.ts — list every seam in a composition (a point where two kept pieces of source
 * meet) with how far the source jumps there. READ-ONLY: fetches the document like
 * `dump` and `markers` do and never writes to Descript.
 *
 * WHY. Heavy cutting leaves hundreds of seams. Most are a removed pause and invisible;
 * a few jump a long way in the source — another run of a walk, another part of the tape
 * — and those show in video. This finds them, and the JSON feeds the Studio video engine
 * so camera switches can land on the big seams and hide them. For podcasts it's a
 * spot-check list.
 *
 * Usage:
 *   descript seams <project>                                     # every seam (the project's only composition)
 *   descript seams <project> --comp <name>                       # every seam, as a table
 *   descript seams <project> --comp <name> --min 2s              # only |jump| >= 2 s
 *   descript seams <project> --comp <name> --min 2s --max 10s    # a band of |jump|
 *   descript seams <project> --comp <name> --kind jump,source    # only these kinds
 *   descript seams <project> --comp <name> --from 1:00 --to 3:00 # composition-time window
 *   descript seams <project> --comp <name> --json                # machine output (below)
 *   descript seams <project> --comp <name> --video export.mp4    # + duration check + visual score
 *
 * Durations (--min/--max/--from/--to) accept `2s`, `2`, `1:30`, `500ms`. `--comp` may be
 * omitted when the project has exactly one composition. `--force` reads a document that
 * fails structural validation (the fetch warns instead of aborting) — inspection only.
 *
 * Table columns: composition time (m:ss.s) · signed source jump (forward +, backward −,
 * m:ss once over a minute; `×` = different media) · source from → to · kind · visual
 * score (with --video) · "…last words | first words" around the seam. The final line
 * counts every kind across the WHOLE composition, even when filters hide rows.
 *
 * Kinds, by source distance between the two pieces:
 *   spacer  forward, under 2 s          (a removed pause)
 *   skip    forward, 2 s to 10 s
 *   jump    forward over 10 s, or ANY backward move
 *   source  the next piece plays a different sequence/track (a different file)
 *   insert  the next piece is loose media, not a recording (B-roll, music)
 * --min/--max filter on |jump|: `source`/`insert` have no jump, so they always pass
 * --min and never pass --max.
 *
 * Pieces: consecutive taus of the same media whose source ranges abut (<1 ms) are one
 * piece (Descript splits taus at paragraphs without cutting), so no seam is reported
 * there. Spacer/text-only taus are not pieces; their composition time between two
 * pieces is reported on the seam as `silenceMs`. Blocked (muted) taus keep their time
 * and stay pieces. Speed: a tau's offset/duration are source-clock, so the jump needs
 * no speed correction; the composition clock accumulates duration ÷ speed.
 *
 * --json prints ONE ARRAY of objects (the filtered rows; summary goes to stderr).
 * Fields, all always present unless marked:
 *   index         0-based position among ALL seams in the composition (filters don't renumber)
 *   compMs        composition clock, ms — where the incoming piece starts
 *   fromSourceMs  source clock, ms — where the outgoing piece ended
 *   toSourceMs    source clock, ms — where the incoming piece starts
 *   jumpMs        toSourceMs − fromSourceMs, signed; null for source/insert (different media)
 *   kind          spacer | skip | jump | source | insert
 *   fromMedia     { id, name, role }  role ∈ sequence | track | media   (outgoing piece)
 *   toMedia       { id, name, role }                                    (incoming piece)
 *   silenceMs     composition-clock ms of spacer/text taus between the two pieces (usually 0)
 *   wordsBefore   last words of the outgoing piece
 *   wordsAfter    first words of the incoming piece
 *   visual        0..1 frame difference across the seam — only with --video; null if unscorable
 *
 * --video <export.mp4>: first checks the export's length against the composition's
 * (within ~1 frame) and REFUSES the visual pass if they differ, reporting how far off —
 * a mismatch means the export is stale. Then, for each listed seam, pulls ~10 frames
 * around it at low resolution with ffmpeg (only at the seams) and reports `visual`:
 * how much more the picture changes across the seam than between the ordinary
 * neighbouring frames there (0..1, baseline-subtracted, so a walking shot and a
 * locked-off shot read alike — ~0 is invisible, a hard cut on a still shot scores its
 * full contrast). An audio-only export passes the duration check and skips the score.
 */

import { fileURLToPath } from "node:url";
import { parseArgs, resolveProjectId } from "./shared.js";
import { createBackup } from "../lib/descript-api.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { findComposition } from "./export-edits.js";
import { soleComposition } from "../lib/pick-comp.js";
import {
  extractSeams,
  filterSeams,
  fmtCompTime,
  fmtJump,
  fmtSourceTime,
  parseDurationMs,
  summaryLine,
  SEAM_KINDS,
  type Seam,
  type SeamFilter,
  type SeamKind,
} from "../lib/seams.js";
import { checkDuration, probeVideo, visualScores } from "../lib/seam-visual.js";

const USAGE =
  "Usage: descript seams <project> [--comp <name>] [--min 2s] [--max 10s] [--kind jump,source] [--from 1:00 --to 3:00] [--json] [--video export.mp4] [--force]\n" +
  "  --comp defaults to the project's only composition; required when there are several.\n" +
  "  --force reads a document that fails structural validation (warns instead of aborting).";

function parseKinds(csv: string): SeamKind[] {
  const kinds = csv
    .split(",")
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean);
  const bad = kinds.filter((k) => !(SEAM_KINDS as readonly string[]).includes(k));
  if (bad.length > 0) throw new Error(`Unknown --kind ${bad.join(", ")} (use ${SEAM_KINDS.join(", ")})`);
  return kinds as SeamKind[];
}

/** Run `fn` with console.log routed to stderr so stdout stays clean for the table / JSON. */
async function quietly<T>(fn: () => Promise<T>): Promise<T> {
  const log = console.log;
  console.log = (...a: unknown[]) => console.error(...a);
  try {
    return await fn();
  } finally {
    console.log = log;
  }
}

function printTable(rows: Seam[], withVisual: boolean): void {
  if (rows.length === 0) {
    console.log("  (no seams match the filters)");
    return;
  }
  const w = {
    idx: Math.max(3, String(rows[rows.length - 1].index).length),
    comp: Math.max(4, ...rows.map((r) => fmtCompTime(r.compMs).length)),
    jump: Math.max(4, ...rows.map((r) => fmtJump(r.jumpMs).length)),
    src: Math.max(6, ...rows.map((r) => srcCell(r).length)),
    kind: 6,
  };
  const head =
    `  ${"#".padStart(w.idx)}  ${"comp".padEnd(w.comp)}  ${"jump".padStart(w.jump)}  ${"source from → to".padEnd(w.src)}  ${"kind".padEnd(w.kind)}` +
    (withVisual ? "  visual" : "") +
    "  words";
  console.log(head);
  for (const r of rows) {
    const vis = withVisual ? `  ${r.visual == null ? "   —" : r.visual.toFixed(2).padStart(6)}` : "";
    const words = `…${r.wordsBefore} | ${r.wordsAfter}`;
    console.log(
      `  ${String(r.index).padStart(w.idx)}  ${fmtCompTime(r.compMs).padEnd(w.comp)}  ${fmtJump(r.jumpMs).padStart(w.jump)}  ${srcCell(r).padEnd(w.src)}  ${r.kind.padEnd(w.kind)}${vis}  ${words}`,
    );
  }
}

function srcCell(r: Seam): string {
  const same = r.fromMedia.id === r.toMedia.id;
  const from = fmtSourceTime(r.fromSourceMs);
  const to = fmtSourceTime(r.toSourceMs);
  return same ? `${from} → ${to}` : `${r.fromMedia.name}@${from} → ${r.toMedia.name}@${to}`;
}

async function main(): Promise<void> {
  const { positional, options } = parseArgs(process.argv.slice(2), [
    "comp",
    "composition",
    "min",
    "max",
    "kind",
    "from",
    "to",
    "video",
  ]);
  const compName = options.comp ?? options.composition;
  const json = options.json === "true";
  const force = options.force === "true";
  const video = options.video;

  if (positional.length === 0) {
    console.error(USAGE);
    process.exit(1);
  }

  const filter: SeamFilter = {};
  if (options.min) filter.minMs = parseDurationMs(options.min);
  if (options.max) filter.maxMs = parseDurationMs(options.max);
  if (options.from) filter.fromMs = parseDurationMs(options.from);
  if (options.to) filter.toMs = parseDurationMs(options.to);
  if (options.kind) filter.kinds = parseKinds(options.kind);

  // ── read the project (progress chatter → stderr) ──────────────────────────
  const { project, projectName, comp } = await quietly(async () => {
    const { jwt, projectId } = await resolveProjectId(positional[0]);
    const backup = await createBackup(jwt, projectId, { force });
    const project = resolveProject(backup.doc);
    // No --comp: a one-composition project needs no name; otherwise list them and stop.
    const comp = compName
      ? findComposition(project.compositions, compName)
      : soleComposition(project.compositions, backup.project.name);
    return { project, projectName: backup.project.name, comp };
  });

  const all = extractSeams(project, comp);
  const rows = filterSeams(all, filter);
  const compDurS = comp.duration;

  // ── optional export check + visual scores ─────────────────────────────────
  let withVisual = false;
  if (video) {
    const probe = await probeVideo(video);
    const check = checkDuration(probe, compDurS);
    const frames = check.deltaFrames === null ? "" : ` = ${check.deltaFrames.toFixed(1)} frames`;
    const line = `export ${fmtCompTime(check.exportS * 1000)} vs composition ${fmtCompTime(check.compS * 1000)} (Δ ${check.deltaS >= 0 ? "+" : "−"}${Math.abs(check.deltaS).toFixed(3)}s${frames})`;
    if (!check.ok) {
      console.error(`✗ duration mismatch: ${line} — export is stale; visual scores skipped`);
    } else if (!probe.hasVideo) {
      console.error(`✓ duration matches: ${line}; audio-only export, visual scores skipped`);
    } else {
      console.error(`✓ duration matches: ${line}`);
      const scores = await visualScores(
        video,
        rows.map((r) => r.compMs),
        probe.fps!,
        {
          onProgress: (d, t) => {
            if (d === t || d % 25 === 0) console.error(`   scored ${d}/${t} seams`);
          },
        },
      );
      rows.forEach((r, i) => (r.visual = scores[i]));
      withVisual = true;
    }
  }

  // ── output ────────────────────────────────────────────────────────────────
  const filtersUsed = Object.keys(filter).length > 0;
  const summary = summaryLine(all) + (filtersUsed ? `   (showing ${rows.length})` : "");
  if (json) {
    process.stdout.write(JSON.stringify(rows, null, 2) + "\n");
    console.error(summary);
    return;
  }
  console.log(
    `\n"${projectName}" — "${comp.composition.name}"  ${fmtCompTime(compDurS * 1000)}, ${comp.taus.length} taus\n`,
  );
  printTable(rows, withVisual);
  console.log(`\n${summary}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err: Error) => {
    console.error(`Fatal: ${err.message}`);
    process.exit(1);
  });
}
