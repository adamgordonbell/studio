#!/usr/bin/env tsx
/**
 * pin.ts — write, replace or clear the `{@t}` take anchor on ONE draft line, without hand-editing.
 *
 *   descript pin <draft.md> <line-no|fragment> <time>                      # seconds, m:ss(.s) or h:mm:ss(.s)
 *   descript pin <draft.md> <line-no|fragment> --clear                     # remove the anchor
 *   descript pin <draft.md> <line-no|fragment> take<N> --project <p> --speakers "narrator:…,host:…"
 *   descript pin <draft.md> <line-no|fragment> --takes --project <p> --speakers "…"   # list takes, write nothing
 *   … --dry-run                                                            # show the change, write nothing
 *
 * The line: a file line number (any line of its paragraph) or a text fragment that hits exactly
 * one line (case and punctuation ignored; an ambiguous fragment lists the candidates). The anchor
 * goes at the end of the line's last file line, replacing one already there; the time is on the
 * SOURCE clock the matcher searches (match-pipeline.md, Step 0), written as seconds.
 *
 * Takes (`take<N>`, also `t<N>` or `#<N>`) need the project: they are the occurrences of the line's
 * first piece in its speaker's alignment, in time order, found with the build's own passage search
 * (exact substring, else Smith-Waterman) at the time-anchor threshold (0.95) — so a broken-off
 * retake that never finishes the line is not a take. `--speakers` / `--one-speaker` as for build
 * (with --speakers no embedding call is made). The anchor written is the take's start. pin then
 * checks what Step 0 would pick from that anchor and warns when it lands on a different take.
 *
 * Writes only the draft file. Then `descript swap` puts the new take in an existing composition.
 */

import fs from "node:fs";
import { commandFlags, orFlagExit, speakerPairs } from "./flags.js";
import { resolveProjectId } from "./shared.js";
import { ProjectStore } from "../lib/store/project-store.js";
import { buildSegments } from "../lib/build/draft-model.js";
import {
  draftLines,
  findDraftLine,
  setAnchor,
  parseTimeArg,
  formatAnchor,
  lineSegments,
  lineTakes,
  type Take,
} from "../lib/build/draft-lines.js";
import { parseSpeakersOpt } from "./plan-build.js";
import { formatTime } from "../lib/utils.js";

const USAGE =
  "Usage: descript pin <draft.md> <line-no|fragment> <time | take<N> | --clear> [--dry-run]\n" +
  "       take<N> and --takes need --project <p> --speakers \"narrator:…,host:…\" [--one-speaker]";

function takeArg(s: string | undefined): number | null {
  const m = s ? /^(?:take|t|#)(\d+)$/i.exec(s) : null;
  return m ? Number(m[1]) : null;
}

function showTakes(takes: Take[], mark?: number): void {
  takes.forEach((t, i) =>
    console.log(
      `   take${i + 1}  ${formatTime(t.start)}–${formatTime(t.end)}  {@${formatAnchor(t.start)}}  (${t.confidence.toFixed(3)})${mark === i ? "  ←" : ""}`,
    ),
  );
}

async function main(): Promise<void> {
  const { positional, options } = commandFlags({ values: ["project", "speakers"], booleans: ["clear", "takes", "one-speaker", "dry-run"] });
  orFlagExit(() => speakerPairs(options)); // the build's reader (parseSpeakersOpt) drops a piece it cannot read
  const [draftPath, sel, what] = positional;
  const clear = "clear" in options;
  const listOnly = "takes" in options;
  const dryRun = "dry-run" in options;
  if (!draftPath || !sel || (!what && !clear && !listOnly)) {
    console.error(USAGE);
    process.exit(1);
  }

  const md = fs.readFileSync(draftPath, "utf8");
  const line = findDraftLine(draftLines(md), sel);
  const segs = lineSegments(buildSegments(md), line);
  console.log(`L${line.first}${line.last > line.first ? `–${line.last}` : ""} ${line.speaker ?? "narration"}: ${line.text.length > 90 ? line.text.slice(0, 89) + "…" : line.text}`);
  console.log(`   anchor now: ${line.anchor === undefined ? "none" : `{@${formatAnchor(line.anchor)}} (${formatTime(line.anchor)})`}`);

  const n = takeArg(what);
  let t: number | null = null;
  if (clear) t = null;
  else if (n !== null || listOnly) {
    if (!options.project) throw new Error(`take${n ?? ""}: needs --project <p> (takes are read from the recording)`);
    const { jwt, projectId } = await resolveProjectId(options.project);
    const store = new ProjectStore(jwt);
    const { project } = await store.load(projectId, { share: true });
    store.discard(projectId);
    const { speaker, takes, struckIn } = await lineTakes(project, segs, parseSpeakersOpt(options.speakers), "one-speaker" in options);
    console.log(`   ${takes.length} take(s) of the first piece in ${speaker}'s alignment:`);
    if (struckIn.length) console.log(`   (only what the project's compositions play was searched: struck clips in ${struckIn.map((c) => `"${c}"`).join(", ")})`);
    const { anchor } = line;
    const at = anchor === undefined ? -1 : takes.findIndex((k) => anchor >= k.start - 1 && anchor <= k.end + 1);
    showTakes(takes, at >= 0 ? at : undefined);
    if (listOnly || n === null) return;
    if (n < 1 || n > takes.length) throw new Error(`take${n}: the line has ${takes.length} take(s)`);
    const take = takes[n - 1];
    t = take.start;
    // Step 0 takes the nearest EXACT occurrence; fuzzy takes go to the best-scoring one in ±120 s.
    // Say so when the anchor would not land on the take asked for.
    const others = takes.filter((k) => k !== take && Math.abs(k.start - take.start) <= 120);
    if (take.confidence < 1 && others.some((k) => k.confidence > take.confidence)) {
      console.log(`   ⚠ take${n} is a fuzzy match and a better-scoring take sits within 120 s — Step 0 may pick that one; check the build/swap dry run`);
    }
  } else {
    t = parseTimeArg(what);
    if (t === null) throw new Error(`"${what}" is not a time (seconds, m:ss or h:mm:ss) or take<N>`);
  }

  const out = setAnchor(md, line, t);
  const rows = out.split("\n");
  console.log(`   line ${line.last} → ${rows[line.last - 1].length > 110 ? "…" + rows[line.last - 1].slice(-109) : rows[line.last - 1]}`);
  // Self-check: the rewritten draft parses to the same lines with the new anchor on this one.
  const again = findDraftLine(draftLines(out), String(line.first));
  if ((again.anchor ?? null) !== (t === null ? null : Number(formatAnchor(t)))) throw new Error(`internal: rewritten line parses with anchor ${again.anchor} — not written`);
  if (out === md) {
    console.log(`   unchanged`);
    return;
  }
  if (dryRun) {
    console.log(`(dry run — nothing written)`);
    return;
  }
  fs.writeFileSync(draftPath, out);
  console.log(`   written: ${draftPath}`);
}

main().catch((err: Error) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
