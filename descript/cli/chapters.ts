#!/usr/bin/env tsx
/**
 * chapters.ts — a composition's heading markers as podcast chapters: a chapters file, a
 * page TOC, or ID3 chapter frames written into the exported MP3.
 *
 * WHY THIS EXISTS. The markers already hold where each section starts on the composition
 * clock (`descript markers` lists them), and the composition clock is the exported file's
 * clock. So chapter times do not need a second transcription of the finished audio; they
 * can be read off the project. Read-only on the project.
 *
 * Usage:
 *   descript chapters <project> --comp <name>                       # Podcasting 2.0 chapters JSON on stdout
 *   descript chapters <project> --comp <name> --out chapters.json
 *   descript chapters <project> --comp <name> --format toc          # heading TOC for a Hugo page
 *   descript chapters <project> --comp <name> --format ffmetadata --duration 3073.7
 *   descript chapters <project> --comp <name> --mp3 episode.mp3     # write ID3v2 CHAP/CTOC into the file
 *   descript chapters --from chapters.json --mp3 episode.mp3        # no project: chapters from a JSON file
 *
 * Options:
 *   --format podcast|toc|ffmetadata   what --out / stdout carries (default podcast)
 *   --offset <seconds>                audio put IN FRONT after export (an intro sting): shifts every chapter
 *   --mp3 <file>                      tag this MP3 (audio is stream-copied, never re-encoded); needs ffmpeg
 *   --mp3-out <file>                  write the tagged copy here instead of over --mp3
 *   --duration <seconds>              the published file's length, for ffmetadata without --mp3
 *   --from <file.json>                a chapters JSON (or an array of {title, startTime}) instead of a project
 *
 * Before trusting the times, two things must be true of the published file:
 *   1. It is an export of THIS composition as it is now. An edit after the export moves the
 *      markers and not the file. With --mp3 the two lengths are compared and a difference
 *      over a second is refused (--force overrides, --offset explains a known lead-in).
 *   2. Nothing was inserted or cut in the middle afterwards. One --offset covers a lead-in;
 *      it cannot cover a mid-roll.
 *
 * The marker set should be the published headings. A composition straight out of `build`
 * carries the draft's working section names; `descript markers --set-from` replaces them.
 * Markers sharing a start time are reported and only the first is kept.
 */

import { readFileSync, writeFileSync } from "fs";
import { resolve } from "path";
import { commandFlags, numFlag, orFlagExit } from "./flags.js";
import { compositionOrExit, resolveProjectId } from "./shared.js";
import { listMarkers } from "../lib/markers.js";
import { chaptersFromJson, chaptersFromMarkers, toFfmetadata, toPodcastChapters, toToc } from "../lib/chapters.js";
import type { ChapterSet } from "../lib/chapters.js";
import { mediaDurationS, writeMp3Chapters } from "../lib/chapters-mp3.js";
import { cname } from "../lib/pick-comp.js";
import { ProjectStore } from "../lib/store/project-store.js";
import { formatTime } from "../lib/utils.js";

const FORMATS = ["podcast", "toc", "ffmetadata"] as const;
type Format = (typeof FORMATS)[number];

/** Everything that is not the requested document goes to stderr, so stdout can be piped. */
const note = (s: string) => console.error(s);

function fail(msg: string): never {
  console.error(msg);
  process.exit(1);
}

/** The wrapper cds into the toolkit before running this; file arguments are relative to where the user was. */
const userPath = (p: string | undefined) => (p == null ? undefined : resolve(process.env.STUDIO_CWD || process.cwd(), p));

/** Run `load` with what it says on stdout sent to stderr: stdout is for the document. */
async function progressOnStderr<T>(load: () => Promise<T>): Promise<T> {
  const log = console.log;
  console.log = (...a: unknown[]) => console.error(...a);
  try {
    return await load();
  } finally {
    console.log = log;
  }
}

async function main(): Promise<void> {
  const { positional, options } = commandFlags({ values: ["comp", "format", "out", "offset", "mp3", "mp3-out", "duration", "from"], booleans: ["force"] });
  const typed = options.comp;
  const format = (options.format ?? "podcast") as Format;
  if (!FORMATS.includes(format)) fail(`--format must be one of ${FORMATS.join(", ")}`);
  const { offsetS = 0, typedDurationS } = orFlagExit(() => ({ offsetS: numFlag(options, "offset"), typedDurationS: numFlag(options, "duration", { above: 0 }) }));
  const force = options.force === "true";
  const from = userPath(options.from);
  const out = userPath(options.out);
  const mp3 = userPath(options.mp3);
  const mp3Out = userPath(options["mp3-out"]);
  if (mp3Out && !mp3) fail("--mp3-out needs --mp3");
  if (positional.length === 0 && !from) {
    fail("Usage: descript chapters <project> --comp <name> [--format podcast|toc|ffmetadata] [--out file] [--offset s] [--mp3 file [--mp3-out file]]\n       descript chapters --from chapters.json [...]");
  }

  let set: ChapterSet;
  let compDurationS: number | undefined;
  if (from) {
    set = chaptersFromJson(JSON.parse(readFileSync(from, "utf-8")), { offsetS });
  } else {
    const { project, projectInfo } = await progressOnStderr(async () => {
      const { jwt, projectId } = await resolveProjectId(positional[0]);
      return new ProjectStore(jwt).load(projectId, { force });
    });
    // the composition typed, by its own name from here on; none typed means the first, and says so
    const compName = cname(typed || project.compositions.length === 0 ? compositionOrExit(project.compositions, typed, projectInfo.name) : project.compositions[0]);
    const markers = listMarkers(project, compName);
    if (markers.length === 0) {
      console.error(`No markers in composition "${compName}" of "${projectInfo.name}"`);
      process.exit(2);
    }
    const last = markers[markers.length - 1];
    compDurationS = last.compTime + last.spanS;
    set = chaptersFromMarkers(markers, { offsetS });
    note(`\n"${projectInfo.name}" — "${compName}"${typed || project.compositions.length === 1 ? "" : ` (the first of ${project.compositions.length} compositions: --comp names another)`}: ${markers.length} marker(s), ${formatTime(compDurationS)} long`);
  }

  const { chapters, dropped, estimated } = set;
  if (chapters.length === 0) fail("No chapters.");
  note("");
  for (const c of chapters) note(`  ${formatTime(c.startTime).padStart(7)}  ${c.title}${estimated.includes(c.title) ? "  (estimated: anchored inside a clip)" : ""}`);
  for (const d of dropped) note(`  dropped  ${d.title} — ${d.reason}`);
  if (dropped.length > 0) note(`\n${dropped.length} marker(s) dropped. If these are draft section names, replace the marker set with the published headings: descript markers <project> --comp <name> --set-from transcript.md`);
  if (chapters[0].startTime > 0) note(`\nNote: the first chapter starts at ${formatTime(chapters[0].startTime)}, not 0:00. Some players show the stretch before it as untitled.`);

  // ── the published file, when there is one ────────────────────────────────
  let durationS = typedDurationS;
  if (mp3) {
    const fileS = mediaDurationS(mp3);
    durationS = fileS;
    if (compDurationS != null) {
      const diff = fileS - (compDurationS + offsetS);
      note(`\n${mp3}: ${fileS.toFixed(2)}s; composition${offsetS ? ` + offset` : ""}: ${(compDurationS + offsetS).toFixed(2)}s (file is ${diff >= 0 ? "+" : ""}${diff.toFixed(2)}s)`);
      if (Math.abs(diff) > 1 && !force) {
        fail(
          `The file and the composition differ by ${Math.abs(diff).toFixed(1)}s, so they are not on the same clock: the composition was edited after this export, or audio was added or removed afterwards.\n` +
            `If the difference is a lead-in added in front, pass --offset <seconds>. If it is all at the end (an outro), --force is safe. Otherwise re-export.`,
        );
      }
    }
  }

  // ── the document ─────────────────────────────────────────────────────────
  const wantsDoc = out != null || !mp3;
  if (wantsDoc) {
    let doc: string;
    if (format === "ffmetadata") {
      if (durationS == null) durationS = compDurationS != null ? compDurationS + offsetS : undefined;
      if (durationS == null) fail("--format ffmetadata needs the file's length: pass --duration <seconds> or --mp3 <file>");
      doc = toFfmetadata(chapters, durationS);
    } else {
      doc = JSON.stringify(format === "toc" ? toToc(chapters) : toPodcastChapters(chapters), null, 2) + "\n";
    }
    if (out) {
      writeFileSync(out, doc);
      note(`\nWrote ${chapters.length} chapter(s) to ${out} (${format})`);
    } else {
      process.stdout.write(doc);
    }
  }

  if (mp3) {
    const written = writeMp3Chapters(mp3, chapters, mp3Out);
    note(`\nWrote ${written.length} ID3 chapter(s) into ${mp3Out ?? mp3}`);
  }
}

main().catch((err: Error) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
