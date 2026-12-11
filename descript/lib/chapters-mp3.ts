/**
 * chapters-mp3.ts — write chapters into an MP3 as ID3v2 CHAP/CTOC frames.
 *
 * ffmpeg does the tagging: it reads the chapters from an FFMETADATA1 file and writes one
 * CHAP frame per chapter plus the CTOC that lists them. The audio is stream-copied, so not
 * one sample is re-encoded; existing tags and cover art are carried over. ffmpeg cannot tag
 * in place, so the result is written beside the target and renamed over it only after it
 * has been read back and found to hold the chapters asked for.
 */

import { execFileSync } from "child_process";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { basename, dirname, extname, join, resolve } from "path";
import type { Chapter } from "./chapters.js";
import { toFfmetadata } from "./chapters.js";

export interface FileChapter {
  title: string;
  startTime: number;
  endTime: number;
}

/** Duration of a media file in seconds, from its container. */
export function mediaDurationS(file: string): number {
  const raw = execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], { encoding: "utf-8" });
  const d = Number(raw.trim());
  if (!(d > 0)) throw new Error(`${file}: ffprobe reported no duration`);
  return d;
}

/** The chapters a media file carries, in file order. */
export function readFileChapters(file: string): FileChapter[] {
  const raw = execFileSync("ffprobe", ["-v", "error", "-print_format", "json", "-show_chapters", file], { encoding: "utf-8" });
  const parsed = JSON.parse(raw) as { chapters?: { start_time: string; end_time: string; tags?: { title?: string } }[] };
  return (parsed.chapters ?? []).map((c) => ({ title: c.tags?.title ?? "", startTime: Number(c.start_time), endTime: Number(c.end_time) }));
}

/**
 * Write `chapters` into `input`, replacing any chapters it had. The result goes to `output`
 * (default: over `input`). Returns the chapters read back from the written file.
 */
export function writeMp3Chapters(input: string, chapters: Chapter[], output?: string): FileChapter[] {
  if (chapters.length === 0) throw new Error("no chapters to write");
  const target = resolve(output ?? input);
  const durationS = mediaDurationS(input);
  const work = mkdtempSync(join(tmpdir(), "chapters-"));
  // Beside the target, so the final rename never crosses a filesystem.
  const staged = join(dirname(target), `.${basename(target, extname(target))}.chapters-${process.pid}${extname(target) || ".mp3"}`);
  try {
    const meta = join(work, "chapters.ffmeta");
    writeFileSync(meta, toFfmetadata(chapters, durationS));
    execFileSync(
      "ffmpeg",
      // -map 0 keeps every stream (cover art is a video stream); tags come from the audio
      // file, chapters only from the metadata file; ID3v2.3 is the version players read.
      ["-v", "error", "-y", "-i", input, "-f", "ffmetadata", "-i", meta, "-map", "0", "-map_metadata", "0", "-map_chapters", "1", "-c", "copy", "-id3v2_version", "3", "-f", "mp3", staged],
      { stdio: ["ignore", "ignore", "inherit"] },
    );
    const written = readFileChapters(staged);
    const same = written.length === chapters.length && written.every((w, i) => w.title === chapters[i].title && Math.abs(w.startTime - chapters[i].startTime) < 0.002);
    if (!same) throw new Error(`chapters read back from the written file do not match (${written.length} of ${chapters.length}); ${target} left untouched`);
    const drift = Math.abs(mediaDurationS(staged) - durationS);
    if (drift > 0.1) throw new Error(`tagging changed the audio length by ${drift.toFixed(2)}s; ${target} left untouched`);
    renameSync(staged, target);
    return written;
  } finally {
    rmSync(staged, { force: true });
    rmSync(work, { recursive: true, force: true });
  }
}
