#!/usr/bin/env tsx
/**
 * markers.ts — list a composition's heading markers with their playback times, and
 * rewrite their labels in place.
 *
 * WHY THIS EXISTS. Chapter times for a published episode used to be recovered by transcribing
 * the exported audio a second time and text-matching each heading into the resulting word
 * stream. The composition already knows (and `descript chapters` now reads it): build
 * writes a marker per draft heading, anchored to a TAU, so the position survives every
 * ripple the edit pipeline does. `--list` prints exactly that, on the composition clock.
 *
 * What the markers carry is the DRAFT's working section names, not the published headings,
 * which is the one thing standing between "the project knows" and "the TOC can use it".
 * `--from` closes that: it rewrites the labels and touches nothing else, so section
 * positions stay where editing put them.
 *
 * Usage:
 *   descript markers <project> --comp <name>                  # list, with times + spacing
 *   descript markers <project> --comp <name> --from heads.md  # relabel from the ## lines
 *   descript markers <project> --comp <name> --set-from transcript.md
 *                                     # REPLACE the heading set from a dumped transcript
 *                                     # carrying ## lines — adds, moves and removes
 *   descript markers <project> --comp <name> --from heads.md --dry-run
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { commandFlags, GATE_FLAGS } from "./flags.js";
import { compositionOrExit, resolveProjectId } from "./shared.js";
import { listMarkers, setMarkerTextEdits, computeSetMarkersEdits, headingsFromMarkdown } from "../lib/markers.js";
import { cname } from "../lib/pick-comp.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { finishLiveEdit } from "./live-edit.js";
import { openLive } from "./open-live.js";
import { formatTime } from "../lib/utils.js";
import { EXIT, runMain } from "./exit.js";

/** Published headings are Title Case and capped by the TOC preprocessor. */
const MAX_HEADING_LEN = 51;

/** Each marker with the heading it gets, in order; `now` is one heading per marker. The count is of
 *  the labels that change. */
export function relabelLines(project: string, markers: { text: string; compTime: number }[], now: string[]): string[] {
  const rows = markers.map((m, i) => ({ at: formatTime(m.compTime).padStart(6), was: m.text.replace(/^#+\s*/, ""), now: now[i] }));
  const changed = rows.filter((r) => r.was !== r.now).length;
  return [
    `\n"${project}" — relabelling ${changed} of ${rows.length} marker(s)\n`,
    ...rows.flatMap((r) => (r.was === r.now ? [`  ${r.at}  = ${r.now}`] : [`  ${r.at}  → ${r.now}`, `          was  ${r.was}`])),
  ];
}

export async function main(): Promise<void> {
  const { positional, options } = commandFlags({ values: ["comp"], reads: ["from", "set-from"], booleans: ["dry-run", "force", ...GATE_FLAGS] });
  const typed = options.comp;
  const fromPath = options.from;
  const setFromPath = options["set-from"];
  const dryRun = options["dry-run"] === "true";
  const force = options.force === "true";

  if (positional.length === 0) {
    console.error("Usage: descript markers <project> --comp <name> [--from headings.md | --set-from transcript.md] [--dry-run]");
    process.exit(EXIT.error);
  }

  if (fromPath && setFromPath) {
    console.error("--from relabels the headings there are, --set-from replaces the set: give one of them");
    process.exit(EXIT.error);
  }
  // the file first: a heading it cannot take is refused before anything is read or saved
  const headingsPath = setFromPath ?? fromPath;
  const writes = headingsPath !== undefined;
  const md = writes ? readFileSync(headingsPath, "utf-8") : "";
  const headings = headingsFromMarkdown(md);
  const long = headings.filter((h) => h.length > MAX_HEADING_LEN);
  if (long.length > 0) {
    console.error(`${long.length} heading(s) over ${MAX_HEADING_LEN} chars — the TOC preprocessor enforces this:`);
    for (const h of long) console.error(`  ${h.length}  ${h}`);
    process.exit(EXIT.refused);
  }

  const { jwt, projectId } = await resolveProjectId(positional[0]);
  const { store, project, projectInfo, target: { compName, markers } } = await openLive(jwt, projectId, {
    apply: !dryRun, force, share: true,
    gate: writes, // the gate can save a reset, and a listing writes nothing
    resolve: (p, info) => {
      // the composition typed, by its own name from here on. None typed: listing takes the first (and
      // says so), a rewrite only the project's only one
      const name = cname(typed || writes || p.compositions.length === 0 ? compositionOrExit(p.compositions, typed, info.name) : p.compositions[0]);
      const now = listMarkers(p, name);
      if (setFromPath) return { compName: name, markers: now };
      if (now.length === 0) {
        console.error(`No markers in composition "${name}" of "${info.name}"`);
        process.exit(EXIT.error);
      }
      if (fromPath && headings.length !== now.length) {
        // Positional pairing is the only sane mapping (the new text shares no words with the
        // old by design), so a count mismatch cannot be reconciled here — off by one and every
        // subsequent chapter gets the wrong title. Fail loudly instead.
        console.error(
          `Count mismatch: ${headings.length} heading(s) in ${fromPath} vs ${now.length} marker(s) in the composition.\n` +
            `Markers are positions the edit pipeline preserved; headings added or merged since then have no marker to land on.\n` +
            `Fix the file to one heading per marker (list them with --comp ${name} and no --from).`,
        );
        process.exit(EXIT.refused);
      }
      return { compName: name, markers: now };
    },
  });

  const ending = { apply: !dryRun, forcePastGate: force, toSave: "run without --dry-run to save" };

  // ── replace the whole heading set from an edited transcript ───────────────
  if (setFromPath) {
    const { edits, stats } = computeSetMarkersEdits(project, compName, md);
    console.log(`\n"${projectInfo.name}" — "${compName}": ${stats.before} marker(s) → ${stats.headings}`);
    console.log(`  ${stats.added} added · ${stats.dropped} dropped · ${stats.unchanged} unchanged`);
    for (const t of stats.droppedTitles) console.log(`    dropped: ${t}`);
    console.log("");

    const updated = edits.length > 0 ? applyEdits(project, edits) : project;
    for (const m of listMarkers(updated, compName)) {
      const span = m.spanS < 90 ? `${m.spanS.toFixed(0)}s ⚠ tight` : m.spanS > 360 ? `${(m.spanS / 60).toFixed(1)}m ⚠ gap` : `${(m.spanS / 60).toFixed(1)}m`;
      console.log(`  ${formatTime(m.compTime).padStart(6)}  ${span.padEnd(12)} ${m.text.replace(/^#+\s*/, "")}`);
    }
    if (edits.length === 0) {
      console.log(`\nNothing to change — the composition already carries exactly these headings.`);
      return;
    }
    if (await finishLiveEdit({ store, projectId, project: updated, ...ending, wayBack: "a replaced set is written again from a transcript carrying the old headings; the pre-save backup has them" })) console.log(`\nSaved.`);
    return;
  }

  if (!fromPath) {
    console.log(`\n"${projectInfo.name}" — ${markers.length} marker(s) in "${compName}"${typed || project.compositions.length === 1 ? "" : ` (the first of ${project.compositions.length} compositions: --comp names another)`}\n`);
    for (const m of markers) {
      const span = m.spanS < 90 ? `${m.spanS.toFixed(0)}s ⚠ tight` : m.spanS > 360 ? `${(m.spanS / 60).toFixed(1)}m ⚠ gap` : `${(m.spanS / 60).toFixed(1)}m`;
      console.log(`  ${formatTime(m.compTime).padStart(6)}  ${span.padEnd(12)} ${m.text}`);
    }
    console.log(`\nSpacing flags follow the transcript-headings-clean rule: <90s too cramped, >6m leaves a gap.`);
    return;
  }

  // ── relabel ───────────────────────────────────────────────────────────────
  // Stored bare — see the note in computeSetMarkersEdits. Hashes would render literally
  // in Descript's marker UI and would be the only markers in the project carrying them.
  const texts = markers.map((m, i) => ({ id: m.id, text: headings[i] }));
  const edits = setMarkerTextEdits(project, compName, texts);

  for (const line of relabelLines(projectInfo.name, markers, headings)) console.log(line);

  if (edits.length === 0) {
    console.log(`\nNothing to change — every label already matches.`);
    return;
  }
  if (!(await finishLiveEdit({ store, projectId, project: applyEdits(project, edits), ...ending, wholeOnly: true, history: [{ what: "the labels", rows: () => manualEntriesForEdits(project, edits, { op: "markers", comp: compName }) }] }))) return;
  console.log(`\nSaved. Anchors untouched — only labels changed.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runMain(main);
}
