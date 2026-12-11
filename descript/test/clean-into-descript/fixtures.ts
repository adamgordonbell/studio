/**
 * Loader for the real-episode clean-into-descript fixtures (test/fixtures/<ep>/).
 *
 * The per-word STT (sequence/*.jsonl) lives in DVC — run `dvc pull` to fetch it. The
 * markdown clean stages (clean/*.md) and sequence/meta.json are committed as text.
 */
import fs from "node:fs";
import path from "node:path";
import { liftCleanToSTT, tokenizeWithTrailing } from "../../lib/clean-into-descript.js";
import { bareFromFormatted } from "../../lib/text/transcript-diff.js";
import type { FormattedWord } from "../../lib/types.js";

export const fixtureDir = (ep: string) => path.join(__dirname, "../fixtures", ep);
export const hasSequence = (ep: string) => fs.existsSync(path.join(fixtureDir(ep), "sequence/combined.jsonl"));

/** One JSONL word line → FormattedWord (the lift consumes bare + times + speakerId). */
export function loadWords(file: string): FormattedWord[] {
  return fs
    .readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((l) => {
      const o = JSON.parse(l);
      return {
        bare: o.bare,
        formatted: o.formatted,
        trailing: o.trailing,
        startTime: o.start,
        endTime: o.end,
        speaker: o.speaker ? { speakerId: o.speaker } : undefined,
      } as FormattedWord;
    });
}
export const loadCombined = (ep: string) => loadWords(path.join(fixtureDir(ep), "sequence/combined.jsonl"));
export const readClean = (ep: string, name: string) => fs.readFileSync(path.join(fixtureDir(ep), "clean", name), "utf8");

/** Published transcript.md → plain spoken stream: drop the "> speaker:" prefix per turn so
 *  the constant scaffolding never enters the diff. */
export function stripScaffolding(md: string): string {
  return md
    .split("\n")
    // drop layout added after cleaning (organize-transcript): ATX headings + markdownlint comments.
    .filter((line) => {
      const t = line.trimStart();
      return !t.startsWith("#") && !t.startsWith("<!--");
    })
    .map((line) => {
      const m = /^>\s*[A-Za-z0-9_]+:\s?(.*)$/.exec(line);
      if (m) return m[1];
      return line.startsWith(">") ? line.replace(/^>\s?/, "") : line;
    })
    .join("\n");
}

export interface LiftStats {
  lifted: number;
  equal: number;
  correction: number;
  merge: number;
  split: number;
  redistribute: number; // N:M timing fallback — the "plain text wasn't enough" signal
  deletions: number; // N:0 legal cuts (in-scope: few; discourse-repair: a flood)
  inserts: number; // 0:N, unsupported (no audio)
  anchorPct: number;
  result: ReturnType<typeof liftCleanToSTT>;
}

/** Lift a cleaned markdown onto a combined STT and summarize the cell taxonomy. */
export function liftStats(combined: FormattedWord[], cleanedMd: string): LiftStats {
  const result = liftCleanToSTT(combined, stripScaffolding(cleanedMd));
  const k: Record<string, number> = { equal: 0, correction: 0, merge: 0, split: 0, redistribute: 0 };
  for (const l of result.lifted) k[l.kind]++;
  return {
    lifted: result.lifted.length,
    equal: k.equal,
    correction: k.correction,
    merge: k.merge,
    split: k.split,
    redistribute: k.redistribute,
    deletions: result.deletions.length,
    inserts: result.unsupported.filter((u) => u.reason.startsWith("insert")).length,
    anchorPct: (100 * k.equal) / combined.length,
    result,
  };
}

/** Build FormattedWord[] from a markdown clean stage, with synthetic sequential times. For
 *  DRIFT-FREE cell classification: before and after are the same source text (two stages of the
 *  skill), so only the clean's own edits appear in the diff. Times are placeholders — alignment
 *  is what's under test here, not the recovered spans. */
export function wordsFromMarkdown(md: string): FormattedWord[] {
  return tokenizeWithTrailing(stripScaffolding(md)).map((t, i) => ({
    bare: bareFromFormatted(t.formatted),
    formatted: t.formatted,
    trailing: t.trailing,
    startTime: i,
    endTime: i + 0.9,
    speaker: { speakerId: "s" },
  }));
}

/** Classify a drift-free before→after markdown pair (only the skill's edits differ). The success
 *  bar for the feature: every cleaned word maps (inserts 0), and plain text suffices to align
 *  them (redistribute 0 → no timing needed). `mapped === afterTokens` ⇒ 100% word coverage. */
export function cellClassify(beforeMd: string, afterMd: string) {
  const result = liftCleanToSTT(wordsFromMarkdown(beforeMd), stripScaffolding(afterMd));
  const afterTokens = tokenizeWithTrailing(stripScaffolding(afterMd)).length;
  const by = (kind: string) => result.lifted.filter((l) => l.kind === kind).length;
  return {
    afterTokens,
    mapped: result.lifted.length,
    equal: by("equal"),
    correction: by("correction"),
    merge: by("merge"),
    split: by("split"),
    redistribute: by("redistribute"),
    deletions: result.deletions.length,
    inserts: result.unsupported.filter((u) => u.reason.startsWith("insert")).length,
    result,
  };
}
