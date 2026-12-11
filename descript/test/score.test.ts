/**
 * score.test.ts — `descript beds --score`: the cue markup (music-beds/scores/FORMAT.md) compiled to
 * a beds plan.
 *
 * What has to hold:
 *   - parsing: `> speaker:` labels and `>` stripped, narration lines are speech, `#`/blank ignored,
 *     cue lines and inline cues sit before the next word, gaps read from the cue text;
 *   - the score's words are matched to the composition's by position, and the first mismatch
 *     names its line and both words;
 *   - the loop count: the ending resolves (ringAt into it) within the tolerance of the [music stops]
 *     word on the bed's clock, which includes the bed's own lead and every [space] inside it;
 *   - a [space] takes its role from the cue before it: lead after [music starts], ring-out after
 *     [music stops], run-past after the last word, else a pause; the old forms still compile;
 *   - a ring-out [space] becomes a gap-only bed; volume cues become bed keyframes;
 *   - end to end on fixture 120: the compiled plan goes through planBeds/applyBedsPlan and the
 *     ending layer lands where the compiler said, next to its word, gate-clean.
 */

import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import JSZip from "jszip";
import { resolveProject } from "../lib/doc-helpers.js";
import { computeCreateCompositionEdits } from "../lib/create-composition-edits.js";
import { applyEdits, musicLayerSceneId } from "../lib/store/apply-edits.js";
import { lintForSave } from "../lib/lint/index.js";
import { validateDocumentDeep } from "../lib/validate-project-lib.js";
import { findComp } from "../lib/comp-edits.js";
import { musicMediaRefEdit } from "../lib/media-ref.js";
import { compWords, compAnchorPoints, anchorToCompTime, layoutClips, parseBedsPlan, planBeds, applyBedsPlan, type BedAsset, type CompWord } from "../lib/music-beds.js";
import { parseScore, parseCue, matchScoreWords, matchableWords, compileScore, endingLayout, stopLayout, shortestLoop, automation, DEFAULT_KIT as KIT } from "../lib/score.js";
import type { FormattedWord, PinComponent, ResolvedProject } from "../lib/types.js";
import type { Edit } from "../lib/store/types.js";

/** Synthetic composition words: `texts[i]` at `i * step` seconds, every one anchorable. */
function synthWords(texts: string[], step = 1): CompWord[] {
  return texts.map((t, i) => {
    const word: FormattedWord = { bare: t, formatted: t, startTime: i * step, endTime: i * step + 0.5, trailing: " " };
    return { word, time: i * step, tauIndex: 0, point: { tauId: "tau", tauIndex: 0, location: i * 10, time: i * step, word } };
  });
}

const W = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`);

/** A score over `texts` with cue lines inserted before the given word indexes. */
function scoreOf(texts: string[], cues: Record<number, string[]>): string {
  const lines: string[] = ["# test score", ""];
  let run: string[] = [];
  texts.forEach((t, i) => {
    if (cues[i]) {
      if (run.length) lines.push(`> adam: ${run.join(" ")}`);
      run = [];
      for (const c of cues[i]) lines.push(`[${c}]`);
    }
    run.push(t);
  });
  if (run.length) lines.push(`> adam: ${run.join(" ")}`);
  return lines.join("\n");
}

// ─── Parse ─────────────────────────────────────────────────────────────────────

describe("parseScore", () => {
  it("speech is the `>` lines with the speaker label stripped; headings, blanks, prose and cue notes are ignored", () => {
    const md = [
      "# Episode 124: proposed music markup",
      "Intro bed: under the whole cold open, [music starts] mentioned in prose.",
      "---",
      "# Section (A)",
      "> Adam: Hello, this is CoRecursive.",
      "[music starts] (the opener; a note)",
      "> About a month ago",
      ">",
      "> Don Smith: Two-word speaker label.",
      "[music builds]",
    ].join("\n");
    const s = parseScore(md);
    expect(s.words.map((w) => w.norm)).toEqual(["hello", "this", "is", "corecursive", "about", "a", "month", "ago", "twoword", "speaker", "label"]);
    expect(s.cues).toEqual([
      { kind: "start", text: "music starts", line: 6, alone: false, wordIndex: 4 },
      { kind: "builds", text: "music builds", line: 10, wordIndex: 11 },
    ]);
    expect(s.words[4]).toMatchObject({ text: "About", line: 7 });
  });

  it("an inline cue sits before the next word; several cues on one line keep their order", () => {
    const s = parseScore("> adam: the same [music quieter] (a note) group of [space ~1.5 s][music louder] people");
    expect(s.words.map((w) => w.norm)).toEqual(["the", "same", "group", "of", "people"]);
    expect(s.cues.map((c) => [c.kind, c.wordIndex, c.gap])).toEqual([
      ["quieter", 2, undefined],
      ["space", 4, 1.5],
      ["louder", 4, undefined],
    ]);
  });

  it("reads every cue of the notation", () => {
    expect(parseCue("music starts", 1)).toMatchObject({ kind: "start", alone: false });
    expect(parseCue("music starts, plays alone", 1)).toMatchObject({ kind: "start", alone: true });
    expect(parseCue("music starts, plays alone ~5 s", 1).gap).toBe(5);
    expect(parseCue("music starts, louder", 1)).toMatchObject({ kind: "start", alone: false, level: "louder" });
    expect(parseCue("music builds", 1).kind).toBe("builds");
    expect(parseCue("space ~4 s, music rings out", 1)).toMatchObject({ kind: "space", gap: 4, deprecated: expect.any(String) });
    expect(parseCue("space ~1 s", 1)).toEqual({ kind: "space", text: "space ~1 s", line: 1, gap: 1 });
    expect(parseCue("music starts", 1).deprecated).toBeUndefined();
    expect(parseCue("music starts, plays alone", 1).deprecated).toMatch(/\[space ~N s\]/);
    expect(parseCue("music louder", 1).kind).toBe("louder");
    expect(parseCue("music quieter", 1).kind).toBe("quieter");
    expect(parseCue("loop repeats, last time", 1).kind).toBe("loop");
    expect(parseCue("music ending starts", 1).kind).toBe("ending");
    expect(parseCue("music stops", 1).kind).toBe("stops");
  });

  it("an unknown bracket is a description: no words, nothing compiled, a warning naming the line", () => {
    const s = parseScore("> a b\n[speech ends; music runs ~8 s past] (the outro)\n> c [music swells] d");
    expect(s.words.map((w) => w.norm)).toEqual(["a", "b", "c", "d"]);
    expect(s.cues.map((c) => [c.kind, c.wordIndex])).toEqual([["note", 2], ["note", 3]]);
    expect(s.warnings).toHaveLength(2);
    expect(s.warnings[0]).toMatch(/^line 2: \[speech ends; music runs ~8 s past\] is not a known cue/);
    const texts = W(60);
    const md = scoreOf(texts, { 5: ["speech ends"], 10: ["music starts"], 55: ["music stops"] });
    const out = compileScore(parseScore(md), synthWords(texts));
    expect(out.spec.beds).toHaveLength(1);
    expect(out.warnings.filter((w) => /not a known cue/.test(w))).toHaveLength(1);
  });

  it("refuses a space with no length and an unclosed bracket, naming the line", () => {
    expect(() => parseScore("[space]")).toThrow(/line 1: .*wants a length/);
    expect(() => parseScore("> a [music louder b")).toThrow(/line 1: "\[" without "\]"/);
  });
});

// ─── Match ─────────────────────────────────────────────────────────────────────

describe("matchScoreWords", () => {
  const comp = synthWords(["Hello,", "this", "is", "CoRecursive", "—", "and", "I'm", "Adam."]);

  it("matches by position, normalized (case, punctuation); punctuation-only words drop on both sides", () => {
    const s = parseScore("> adam: hello THIS is corecursive - and i'm adam");
    expect(() => matchScoreWords(s, matchableWords(comp))).not.toThrow();
  });

  it("a score that stops early is fine", () => {
    expect(() => matchScoreWords(parseScore("> hello this"), matchableWords(comp))).not.toThrow();
  });

  it("names the first mismatch: word number, line, both words, the composition time", () => {
    const s = parseScore("> adam: Hello, this is\n> adam: Code Recursive and I'm Adam.");
    expect(() => matchScoreWords(s, matchableWords(comp))).toThrow(/score word 4 "Code" \(line 2\) is not the composition's word 4 "CoRecursive" at 0:03\.00/);
  });

  it("refuses a score longer than the composition", () => {
    const s = parseScore("> hello this is corecursive and i'm adam gordon");
    expect(() => matchScoreWords(s, matchableWords(comp))).toThrow(/first extra is "gordon"/);
  });
});

// ─── Layout arithmetic ─────────────────────────────────────────────────────────

const kitAssets = new Map<string, BedAsset>([
  ["opener", { mediaRefId: "o", duration: 12.5, label: "opener" }],
  ["loop", { mediaRefId: "l", duration: 10, label: "loop" }],
  ["ending", { mediaRefId: "e", duration: 9.6, label: "ending" }],
]);

describe("endingLayout — the loop count", () => {
  it("ending cue 43 s into the bed (39 s after the start word, gap 4): opener + 30.5 s of loop, hand-over at loop 3.0 s, ending at 42.75", () => {
    const lay = endingLayout(KIT, 43, "b");
    expect(lay.clips.map((c) => [c.asset, c.offset, c.duration, c.repeat])).toEqual([
      ["opener", undefined, undefined, undefined],
      ["loop", 2.5, 7.5, undefined],
      ["loop", undefined, undefined, 2],
      ["loop", undefined, 3, undefined],
      ["ending", undefined, undefined, undefined],
    ]);
    // 12.5 + 7.5 + 2×10 + 3 = 43, less one 50 ms crossfade per join before the ending (5 joins).
    expect(lay.loopSeconds).toBe(30.5);
    expect(lay.endingAt).toBeCloseTo(42.75, 6);
    expect(Math.abs(lay.endingAt - 43)).toBeLessThanOrEqual(KIT.tolerance);
    expect(lay.length).toBeCloseTo(42.75 + 9.6, 6);
    // The other side of the grid: 8.0 s into the last pass.
    const lay2 = endingLayout(KIT, 47.5, "b");
    expect(lay2.loopSeconds).toBe(35.5);
    expect(lay2.clips.at(-2)).toMatchObject({ asset: "loop", duration: 8 });
  });

  it("every candidate hands over at loop position 3.0 or 8.0 s (≡ the kit's endingJoin 8.0 mod the 5 s riff)", () => {
    for (let target = 10; target < 120; target += 0.7) {
      const lay = endingLayout(KIT, target, "b");
      expect((2.5 + lay.loopSeconds - 8 + 50) % 5).toBeCloseTo(0, 6);
      const { layers } = layoutClips(lay.clips, kitAssets);
      expect(layers[layers.length - 1].at).toBeCloseTo(lay.endingAt, 6);
      if (target > 14) expect(Math.abs(lay.endingAt - target)).toBeLessThanOrEqual(2.5 + 0.4); // 5 s grid: never more than half a riff off
    }
  });

  it("every join crossfades: the earlier layer fades out and the later fades in over 50 ms; the bed's outer edges don't fade", () => {
    for (const target of [3, 20, 44, 71]) {
      const { layers } = layoutClips(endingLayout(KIT, target, "b").clips, kitAssets);
      expect(layers.length).toBeGreaterThanOrEqual(3);
      layers.forEach((l, i) => {
        expect(l.fadeIn).toBe(i === 0 ? 0 : 0.05);
        expect(l.fadeOut).toBe(i === layers.length - 1 ? 0 : 0.05);
        // Each join is exactly a 50 ms overlap, the span both fades cover.
        if (i > 0) expect(layers[i - 1].at + layers[i - 1].duration - l.at).toBeCloseTo(0.05, 6);
      });
    }
    const stop = layoutClips(stopLayout(KIT, 41, "b").clips, kitAssets).layers;
    expect(stop.map((l) => [l.fadeIn, l.fadeOut])).toEqual([[0, 0.05], [0.05, 0.05], [0.05, 0.05], [0.05, 0.05], [0.05, 0.6]]);
  });

  it("the shortest sting: opener + 0.5 s of loop (2.5 → 3.0) + ending; a kit's endingJoin moves the grid", () => {
    const lay = endingLayout(KIT, 3, "b");
    expect(lay.loopSeconds).toBe(0.5);
    expect(lay.clips.map((c) => c.asset)).toEqual(["opener", "loop", "ending"]);
    expect(lay.clips[1]).toMatchObject({ offset: 2.5, duration: 0.5, fadeIn: 0.05, fadeOut: 0.05 });
    expect(shortestLoop({ ...KIT, endingJoin: 5 })).toBe(2.5);
    expect(shortestLoop({ ...KIT, endingJoin: 2.5 })).toBe(0); // opener straight into the ending
  });

  it("stopLayout cuts the loop at the stop with a fade, full passes grouped", () => {
    const { clips, length } = stopLayout(KIT, 41, "b");
    expect(length).toBeCloseTo(41, 6);
    expect(clips.map((c) => [c.asset, c.offset, c.duration, c.repeat, c.fadeOut])).toEqual([
      ["opener", undefined, undefined, undefined, 0.05],
      ["loop", 2.5, undefined, undefined, 0.05], // the rest of the file: no duration written
      ["loop", undefined, undefined, 2, 0.05],
      ["loop", undefined, 1.2, undefined, 0.6], // 41 − (12.5 + 7.5 + 2×10 − 4×0.05); the stop fade
    ]);
    expect(stopLayout(KIT, 6, "b").clips).toEqual([{ asset: "opener", duration: 6, gain: 1, fadeOut: 1, name: "b opener" }]);
  });
});

describe("automation", () => {
  it("holds, then ramps so the new value is reached at the word; same-time changes: the last wins", () => {
    expect(automation(2, [{ t: 4, value: 1 }], 1)).toEqual([{ offset: 0, value: 2 }, { offset: 3, value: 2 }, { offset: 4, value: 1 }]);
    expect(automation(2, [{ t: 0, value: 1 }], 1)).toEqual([{ offset: 0, value: 1 }]);
    expect(automation(2, [{ t: 4, value: 1 }, { t: 4.5, value: 2 }], 1)).toEqual([
      { offset: 0, value: 2 },
      { offset: 3, value: 2 },
      { offset: 4, value: 1 },
      { offset: 4.5, value: 2 },
    ]);
  });
});

// ─── Compile (synthetic words, 1 s apart) ──────────────────────────────────────

describe("compileScore", () => {
  const texts = W(80);

  it("[music starts][space] lead, [music stops][space] ring-out: the ending resolves on the stop word; keyframes start hot, then duck", () => {
    const md = scoreOf(texts, {
      10: ["music starts", "space ~4 s"],
      25: ["music louder"],
      54: ["music stops", "space ~4 s"],
    });
    const { spec, warnings, notes } = compileScore(parseScore(md), synthWords(texts));
    expect(warnings).toEqual([]);
    // The resolve point is w54 before its ring-out space: 44 + 4 = 48 s into the bed, so the
    // ending should start at 48 − 5 = 43: opener + 30.5 s of loop, ending 42.75, resolve 47.75.
    expect(notes[0]).toMatch(/the music resolves at "w54" \(line \d+\), 48\.00 s into the bed .*\(hand-over at loop 3\.0 s\); ending at 42\.75 s, resolve at 47\.75 s \(-0\.25 s\)/);
    expect(notes[1]).toMatch(/ring-out 47\.75–52\.35 s, ring-out space 48\.00–52\.00 s/);
    expect(spec.assets).toEqual(KIT.assets);
    expect(spec.beds).toHaveLength(2);
    const [bed, ring] = spec.beds;
    expect(bed).toMatchObject({ at: "word:w10#1", gapBefore: 4, anchor: "bed" });
    expect(bed.clips.map((c) => c.name)).toEqual(["bed1 opener", "bed1 loop in", "bed1 loop", "bed1 loop last", "bed1 ending"]);
    expect(bed.clips.every((c) => c.gain === 1)).toBe(true); // levels live in the keyframes
    expect(bed.clips.slice(0, -1).every((c) => c.crossfade === 0.05)).toBe(true);
    // Lead until the first word after the gap (4 s), quieter, then louder at w25 (15 + 4 = 19 s).
    expect(bed.keyframes).toEqual([
      { offset: 0, value: 1 },
      { offset: 3, value: 1 },
      { offset: 4, value: 0.3 },
      { offset: 18, value: 0.3 },
      { offset: 19, value: 0.5 },
    ]);
    expect(ring).toEqual({ at: "word:w54#1", gapBefore: 4, clips: [] });
    expect(() => parseBedsPlan(JSON.parse(JSON.stringify(spec)))).not.toThrow();
  });

  it("[music stops][space] after the last word: resolves at the composition's end, opens no gap, notes the run past", () => {
    const md = scoreOf(texts, { 40: ["music starts", "space ~4 s"] }) + "\n\n[music stops]\n\n[space ~6 s]\n";
    const { spec, notes, warnings } = compileScore(parseScore(md), synthWords(texts), KIT, { compEnd: 80 });
    expect(warnings).toEqual([]);
    expect(spec.beds).toHaveLength(1); // no gap-only bed
    expect(notes.join("\n")).toMatch(/\[space ~6 s\] is after the last word — no gap opened; music runs ~6 s past the last word/);
    // Resolve at the end, 80 − 40 + 4 = 44 s into the bed; ending at 37.80 (resolve 42.80, −1.20), ends 47.40.
    expect(notes.join("\n")).toMatch(/resolves at the end of the composition \(line \d+\), 44\.00 s into the bed .* resolve at 42\.80 s \(-1\.20 s\)/);
    expect(notes.join("\n")).toMatch(/the ending rings 3\.40 s past the resolve at the end \(the score asks ~6 s, line \d+\); nothing is stretched/);
  });

  it("warns when a bed runs longer than the kit's maxSegment (default 50 s) before its ending", () => {
    const md = scoreOf(texts, { 10: ["music starts", "space ~4 s"], 74: ["music stops"] });
    const { warnings } = compileScore(parseScore(md), synthWords(texts));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^bed1: 62\.\d s of music from its start to the ending \(kit maxSegment 50 s\) — the loop gets repetitive/);
    expect(compileScore(parseScore(md), synthWords(texts), { ...KIT, maxSegment: 70 }).warnings).toEqual([]);
  });

  it("a [space] inside the bed pushes the stop word back, so the loop count accounts for it", () => {
    const md = scoreOf(texts, { 10: ["music starts", "space ~4 s"], 30: ["space ~5 s"], 55: ["music stops"] });
    const { spec, notes } = compileScore(parseScore(md), synthWords(texts));
    expect(notes[0]).toMatch(/resolves at "w55" \(line \d+\), 54\.00 s into the bed/);
    expect(spec.beds.map((b) => b.at)).toEqual(["word:w10#1", "word:w30#1"]);
    expect(spec.beds[1]).toEqual({ at: "word:w30#1", gapBefore: 5, clips: [] });
  });

  it("a [space] on the bed's start word folds into its gapBefore; plain [music starts] has no gap and starts quiet", () => {
    const md = scoreOf(texts, { 10: ["space ~1 s", "music starts", "space ~4 s"], 30: ["music stops"], 60: ["music starts"], 75: ["music stops"] });
    const { spec } = compileScore(parseScore(md), synthWords(texts));
    expect(spec.beds).toHaveLength(2);
    expect(spec.beds[0]).toMatchObject({ at: "word:w10#1", gapBefore: 5 });
    expect(spec.beds[1].gapBefore).toBeUndefined();
    expect(spec.beds[1].keyframes).toEqual([{ offset: 0, value: 0.3 }]);
  });

  it("[music starts, louder] holds the louder level under the speech until a quieter cue", () => {
    const md = scoreOf(texts, { 10: ["music starts, louder"], 30: ["music quieter"], 55: ["music stops"] });
    expect(compileScore(parseScore(md), synthWords(texts)).spec.beds[0].keyframes).toEqual([
      { offset: 0, value: 0.5 },
      { offset: 19, value: 0.5 },
      { offset: 20, value: 0.3 },
    ]);
  });

  it("the first volume cue being [music quieter] keeps the lead level until it (the ep120 shape)", () => {
    const md = scoreOf(texts, { 10: ["music starts", "space ~5 s"], 30: ["music quieter"], 55: ["music stops"] });
    const { spec } = compileScore(parseScore(md), synthWords(texts));
    expect(spec.beds[0].keyframes).toEqual([
      { offset: 0, value: 1 },
      { offset: 24, value: 1 },
      { offset: 25, value: 0.3 },
    ]);
  });

  it("word specs count occurrences the way planBeds' findWord does", () => {
    const t = ["so", "a", "so", "b", "So,", "c", ...W(60)];
    const md = scoreOf(t, { 4: ["music starts"], 45: ["music stops"] });
    expect(compileScore(parseScore(md), synthWords(t)).spec.beds[0].at).toBe("word:so#3");
  });

  it("warns when the resolve can't land within the tolerance, and refuses a bed with no stop", () => {
    // Resolves can fall at 17.90, 22.90, 27.85 … s; a stop 20 s in is 2.10 s from the nearest.
    const md = scoreOf(texts, { 10: ["music starts"], 30: ["music stops"] });
    expect(compileScore(parseScore(md), synthWords(texts)).warnings).toEqual([expect.stringMatching(/^bed1: the music resolves 2\.10 s before its \[music stops\] at "w30" \(line \d+\); the loop can hand over/)]);
    expect(() => compileScore(parseScore(scoreOf(texts, { 10: ["music starts"] })), synthWords(texts))).toThrow(/no \[music stops\] before the next \[music starts\]/);
    expect(() => compileScore(parseScore(scoreOf(texts, { 5: ["music louder"], 10: ["music starts"] })), synthWords(texts))).toThrow(/comes before any \[music starts\]/);
  });

  it("a bed too short for any ending is a hard stop at the word: a note when bare, a warning when a ring-out space follows", () => {
    // The shortest ending resolves 17.90 s in; a stop 10 s in can't take one.
    const bare = compileScore(parseScore(scoreOf(texts, { 10: ["music starts"], 20: ["music stops"] })), synthWords(texts));
    expect(bare.warnings).toEqual([]);
    expect(bare.notes[0]).toMatch(/10\.00 s from the start to the stop at "w20" \(line \d+\) is shorter than the shortest ending resolve \(17\.90 s\) — hard stop with a 1 s fade/);
    expect(bare.spec.beds[0].clips.map((c) => c.asset)).toEqual(["opener"]);
    expect(bare.spec.beds[0].clips[0]).toMatchObject({ duration: 10, fadeOut: 1 });
    const spaced = compileScore(parseScore(scoreOf(texts, { 10: ["music starts"], 20: ["music stops", "space ~3 s"] })), synthWords(texts));
    expect(spaced.warnings[0]).toMatch(/^bed1: 10\.00 s from the start to the stop .* hard stop/);
  });

  it("old forms (plays alone, music ending starts, rings out) still compile, each with a warning", () => {
    const md = scoreOf(texts, { 10: ["music starts, plays alone ~4 s"], 49: ["music ending starts"], 56: ["space ~4 s, music rings out"], 58: ["music stops"] });
    const { spec, warnings, notes } = compileScore(parseScore(md), synthWords(texts));
    expect(warnings).toEqual([
      expect.stringMatching(/^line \d+: \[music starts, plays alone ~4 s\] is an old form — write \[music starts\] then \[space ~N s\]/),
      expect.stringMatching(/^line \d+: \[music ending starts\] is an old form — mark where the music resolves with \[music stops\]/),
      expect.stringMatching(/^line \d+: \[space ~4 s, music rings out\] is an old form — a \[space ~N s\] right after \[music stops\] is the ring-out/),
    ]);
    expect(notes[0]).toMatch(/ending cue "w49" \(line \d+\) is 43\.00 s into the bed .* ending at 42\.75 s \(-0\.25 s\)/);
    expect(spec.beds.map((b) => [b.at, b.gapBefore])).toEqual([["word:w10#1", 4], ["word:w56#1", 4]]);
  });

  it("a gap at a clip's late first word opens at the clip's start; the bed's clock starts there", () => {
    const words = synthWords(texts);
    const late = words[10];
    // w10 starts 0.4 s into its clip: caret 0 is the clip's start (9.6 s), not the word's.
    late.clipStartPoint = { ...late.point!, location: 0, time: 9.6, clipStart: true };
    delete late.point;
    const md = scoreOf(texts, { 10: ["music starts", "space ~4 s"], 55: ["music stops", "space ~4 s"] });
    const { spec, notes } = compileScore(parseScore(md), words);
    expect(spec.beds[0]).toMatchObject({ at: "word:w10#1", gapBefore: 4 });
    expect(notes.join("\n")).toMatch(/"w10" starts 0\.400 s into its clip — the gap opens at the clip's start \(0:09\.60\)/);
    expect(notes.join("\n")).toMatch(/resolves at "w55" \(line \d+\), 49\.40 s into the bed/); // 55 − 9.6 + 4
    // The same word as a gap-only [space] target.
    const md2 = scoreOf(texts, { 5: ["music starts"], 10: ["space ~2 s"], 45: ["music stops"] });
    expect(compileScore(parseScore(md2), words).spec.beds[1]).toEqual({ at: "word:w10#1", gapBefore: 2, clips: [] });
  });

  it("refuses a cue on a word with no anchorable caret", () => {
    const words = synthWords(texts);
    delete words[10].point;
    expect(() => compileScore(parseScore(scoreOf(texts, { 10: ["music starts", "space ~4 s"], 55: ["music stops"] })), words)).toThrow(/line \d+: \[music starts\] sits before "w10" \(0:10\.00\), a mid-clip word with no anchorable caret/);
    // Without a gap nothing is split: the bed starts at the word's time instead.
    expect(compileScore(parseScore(scoreOf(texts, { 10: ["music starts"], 55: ["music stops"] })), words).spec.beds[0].at).toBe(10);
  });
});

// ─── End to end on fixture 120 ─────────────────────────────────────────────────

describe("compiled score through planBeds/applyBedsPlan (fixture 120)", () => {
  const COMP = "test-comp";
  let base: ResolvedProject;

  beforeAll(async () => {
    const zip = await JSZip.loadAsync(readFileSync(join(__dirname, "fixtures/120/120-sequence.debackup")));
    const p = resolveProject(JSON.parse(await zip.file("document.json")!.async("string")));
    base = applyEdits(p, computeCreateCompositionEdits(p, { compositionName: COMP }).edits);
  });

  /** `base` with the three kit files registered under fixed ids. */
  function withKit(): { project: ResolvedProject; assets: Map<string, BedAsset> } {
    const slim = JSON.parse(readFileSync(join(__dirname, "fixtures/music-layer/app-made-layer.slim.json"), "utf-8"));
    let project = base;
    const assets = new Map<string, BedAsset>();
    for (const [name, duration] of [["opener", 12.5], ["loop", 10], ["ending", 9.6]] as const) {
      let n = 0;
      const e = musicMediaRefEdit({ displayName: `${name}.wav`, duration, channelCount: 1, assetGuid: `g-${name}`, energies: slim.mediaRefs[0].audio.energies, mintId: () => `${name.padEnd(8, "0").slice(0, 8)}-0000-4000-8000-${String(++n).padStart(12, "0")}` });
      project = applyEdits(project, [e]);
      assets.set(name, { mediaRefId: e.mediaRef.id, duration, label: `${name}.wav` });
    }
    return { project, assets };
  }

  it("a gap at the clip's late first word (\"Yeah\", 3.39 s in) opens at the clip's start: [gap][clip], lead-in kept, gate-clean", () => {
    const { project, assets } = withKit();
    const rc = findComp(project, COMP);
    const all = compWords(project, rc);
    expect(all[0].point).toBeUndefined(); // the case: caret 0 is not the word's
    expect(all[0].clipStartPoint).toMatchObject({ location: 0, clipStart: true });
    const lead = all[0].time - all[0].clipStartPoint!.time;
    expect(lead).toBeGreaterThan(0.005);
    const words = matchableWords(all);
    const texts = words.map((w) => w.word.formatted);
    const compile = (end: number) => compileScore(parseScore(scoreOf(texts, { 0: ["music starts", "space ~3 s"], [end]: ["music stops"] })), all);
    let end = words.findIndex((w) => w.time > 45 && w.point);
    while (compile(end).warnings.some((w) => /resolves/.test(w))) end++;
    const { spec, notes } = compile(end);
    expect(spec.beds[0]).toMatchObject({ at: "word:yeah#1", gapBefore: 3 });
    expect(notes.join("\n")).toMatch(/"Yeah" starts 3\.\d+ s into its clip — the gap opens at the clip's start \(0:00\.00\)/);

    const plan = planBeds(project, COMP, parseBedsPlan(JSON.parse(JSON.stringify(spec))), assets);
    const result = applyBedsPlan(project, plan);
    const rc2 = findComp(result.project, COMP);
    const r = result.applied[0].split!.edits[0] as Extract<Edit, { type: "replaceTau" }>;
    expect(r.newTaus.map((t) => (t.mediaRefId ? "clip" : "gap"))).toEqual(["gap", "clip"]);
    expect(r.newTaus[1].offset).toBe(rc.taus[0].audioSegment!.offset); // the lead-in stays with the clip
    expect(rc2.duration).toBeCloseTo(rc.duration + 3, 6);
    const after = matchableWords(compWords(result.project, rc2));
    expect(after.map((w) => w.word.bare)).toEqual(words.map((w) => w.word.bare));
    after.forEach((w, i) => expect(w.time).toBeCloseTo(words[i].time + 3, 6));
    // The bed starts at the composition's start; the ending lands where the compiler said.
    const pins = rc2.composition.timeline.pins!.components as PinComponent[];
    const points = compAnchorPoints(result.project, rc2);
    const at = (name: string) => {
      const e = result.applied[0].pins.edits.find((x) => x.name === name)!;
      const c = pins.find((p) => p.sceneId === musicLayerSceneId(e))!;
      return anchorToCompTime(result.project, rc2, { ...c.tauAnchor, offsetFromBaseTime: c.offsetFromBaseTime }, points);
    };
    expect(at("bed1 opener")).toBeCloseTo(0, 6);
    // The music resolves on the stop word (no ring-out space here).
    expect(at("bed1 ending")).toBeCloseTo(endingLayout(KIT, after[end].time - KIT.ringAt, "bed1").endingAt, 5);
    expect(Math.abs(at("bed1 ending") + KIT.ringAt - after[end].time)).toBeLessThanOrEqual(KIT.tolerance);
    expect(lintForSave(result.project.doc, project.doc)).toEqual([]);
    expect(validateDocumentDeep(result.project.doc).errors).toEqual([]);
  });

  it("the ending lands where the compiler said, within the tolerance of its word in the final composition, gate-clean", () => {
    const { project, assets } = withKit();
    const rc = findComp(project, COMP);
    const words = matchableWords(compWords(project, rc));
    // Cue words: anchorable, not at a clip's caret 0.
    const ok = (from: number) => words.findIndex((w, i) => w.time > from && w.point && w.point.location > 0 && i > 0);
    const s = ok(40), space = ok(words[s].time + 20), louder = ok(words[s].time + 25);
    const texts = words.map((w) => w.word.formatted);
    const compile = (end: number) =>
      compileScore(
        parseScore(scoreOf(texts, { [s]: ["music starts", "space ~4 s"], [space]: ["space ~2 s"], [louder]: ["music louder"], [end]: ["music stops", "space ~4 s"] })),
        compWords(project, rc),
      );
    // The loop hands over to the ending only every 5 s, so not every word is reachable within
    // 1.25 s: take the first word after +45 s that is (the compiler warns about the others).
    let end = ok(words[s].time + 45);
    while (compile(end).warnings.some((w) => /resolves/.test(w))) end++;
    const { spec } = compile(end);
    const plan = planBeds(project, COMP, parseBedsPlan(JSON.parse(JSON.stringify(spec))), assets);
    expect(plan.beds.map((b) => b.gap)).toEqual([4, 2, 4]);
    const result = applyBedsPlan(project, plan);

    const rc2 = findComp(result.project, COMP);
    expect(rc2.duration).toBeCloseTo(rc.duration + 10, 6);
    const after = matchableWords(compWords(result.project, rc2));
    expect(after.map((w) => w.word.bare)).toEqual(words.map((w) => w.word.bare)); // no word lost or gained
    const bedStart = after[s].time - 4;
    expect(bedStart).toBeCloseTo(words[s].time, 6);

    // Where the ending layer landed, read back from its pin.
    const bed = result.applied.find((a) => a.bed.index === 0)!;
    const endingEdit = bed.pins.edits.find((e) => e.name === "bed1 ending")!;
    const pin = (rc2.composition.timeline.pins!.components as PinComponent[]).find((c) => c.sceneId === musicLayerSceneId(endingEdit))!;
    const endingAt = anchorToCompTime(result.project, rc2, { ...pin.tauAnchor, offsetFromBaseTime: pin.offsetFromBaseTime }, compAnchorPoints(result.project, rc2));
    // The resolve point is the start of the ring-out silence, 4 s before the stop word now sits.
    const resolveAt = after[end].time - 4;
    const predicted = endingLayout(KIT, resolveAt - bedStart - KIT.ringAt, "bed1").endingAt;
    expect(endingAt - bedStart).toBeCloseTo(predicted, 5);
    expect(Math.abs(endingAt + KIT.ringAt - resolveAt)).toBeLessThanOrEqual(KIT.tolerance);

    expect(lintForSave(result.project.doc, project.doc)).toEqual([]);
    expect(validateDocumentDeep(result.project.doc).errors).toEqual([]);
  });
});
