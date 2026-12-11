/**
 * Verbatim drafts: placing a line when the draft is made of the recording's own words.
 *
 * The take-picking workflow (transcript → pick takes → draft) produces drafts whose lines are
 * verbatim transcript, so the paraphrase problem the `matchQuote` evals cover is gone and the only
 * question left is WHICH occurrence a line comes from. Fixtures (verbatim/, regenerate with
 * make_fixture.py / make_identical.py) are cut from a published two-speaker interview
 * (alignment-116.json) and carry exact ground truth for every line:
 *
 *   draft.md / draft-anchored.md  277 lines — the first 30 minutes, one line per utterance, four
 *                                 of them moved out of order
 *   identical-draft.md            244 lines — phrases said verbatim 2+ times anywhere in the
 *                                 recording; each line names one occurrence with a `{@t}` anchor,
 *                                 about half of them not the first
 *
 * An interview has no retake clusters (the generator finds none in this window), so the
 * "which take" pressure comes from the identical set; a solo recording with real retakes would
 * add the last-take-of-a-cluster case back.
 *
 * Driven through the production parser (`parseDraft`, which lifts `{@t}` into `segment.anchor`)
 * and the production cascade (`TODAY_CASCADE`, LLM tier stubbed — no network), threading priorEnd
 * the way build-composition's Stage 2b does. The corpus goes through the same
 * `buildAlignmentBySpeaker` + `splitHyphenatedWords` as a build, so `oneSpeaker` is `--one-speaker`
 * itself: every line is queried as the guest, and the host's words are in the corpus only with
 * the flag on.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { parseDraft, splitHyphenatedWords } from "../../lib/build-composition";
import {
  locateOne,
  buildAlignmentBySpeaker,
  speakerFiltered,
  TODAY_CASCADE,
  type Step,
  type Strategy,
  type MatchContext,
} from "../../lib/build/match-cascade";
import { splitHyphens, type MatchPath } from "../../lib/build/match-quote";
import { asAudioTime, type AlignmentWord, type SpeakerId } from "../../lib/types";

const dir = path.join(__dirname, "verbatim");
const raw = JSON.parse(fs.readFileSync(path.join(__dirname, "alignment-116.json"), "utf-8"));
const SPEAKER = raw.speakerMapping.matt.speakerId as SpeakerId;

interface Line { text: string; start: number; end: number; tag: string; takes: [number, number][] }
const fixture = (f: string): Line[] => JSON.parse(fs.readFileSync(path.join(dir, f), "utf-8")).lines;

/** The recording's words with their diarized speakers, unsplit (fixture indexes refer to these). */
const recording: AlignmentWord[] = raw.combined.map((w: { word: string; startTime: number; endTime: number; speakerId?: string }) => ({
  word: w.word, startTime: asAudioTime(w.startTime), endTime: asAudioTime(w.endTime),
  speaker: w.speakerId ? { speakerId: w.speakerId as SpeakerId } : undefined,
}));

/** Matching corpus the way locateSegments builds it: speaker map (or whole alignment), then hyphen split. */
function corpus(oneSpeaker: boolean): AlignmentWord[] {
  const bySpeaker = buildAlignmentBySpeaker([{ speakerId: SPEAKER, alignment: recording }], { oneSpeaker });
  return splitHyphenatedWords(bySpeaker.get(SPEAKER)!);
}

const llmStub: Strategy = { name: "llm-stub", async match() { return { kind: "no-match", reason: "miss" }; } };
const noLlm: readonly Step[] = [...TODAY_CASCADE.slice(0, -1), { strategy: llmStub, scope: speakerFiltered, path: "llm" }];

type Outcome = "right" | "wrong-take" | "wrong" | "miss";

async function run(draftFile: string, lines: Line[], oneSpeaker: boolean) {
  const words = corpus(oneSpeaker);
  const alignmentBySpeaker = new Map([[SPEAKER, words]]);
  const segs = parseDraft(fs.readFileSync(path.join(dir, draftFile), "utf-8")).filter((s) => s.type === "speech");
  expect(segs.length).toBe(lines.length);
  let priorEnd: number | undefined;
  const outcomes: Outcome[] = [];
  const paths: Record<string, number> = {};
  for (const [i, seg] of segs.entries()) {
    const line = lines[i];
    const query = {
      text: splitHyphens(seg.text),
      speakerId: SPEAKER,
      preferredTime: priorEnd === undefined ? undefined : asAudioTime(priorEnd),
      anchor: seg.anchor === undefined ? undefined : asAudioTime(seg.anchor),
    };
    const ctx = { alignment: words, alignmentBySpeaker, priorEnd: query.preferredTime } as MatchContext;
    const r = await locateOne(query, ctx, noLlm);
    if (r.kind !== "matched") { outcomes.push("miss"); continue; }
    paths[r.path as MatchPath] = (paths[r.path as MatchPath] ?? 0) + 1;
    const m = r.match;
    priorEnd = m.endTime;
    if (Math.abs(m.startTime - line.start) < 0.6 && Math.abs(m.endTime - line.end) < 0.6) outcomes.push("right");
    else if (line.takes.some(([s, e]) => raw.combined[s].startTime !== line.start &&
      Math.min(m.endTime, raw.combined[e].endTime) - Math.max(m.startTime, raw.combined[s].startTime) > 0)) outcomes.push("wrong-take");
    else outcomes.push("wrong");
  }
  const count = (o: Outcome) => outcomes.filter((x) => x === o).length;
  return { right: count("right"), wrongTake: count("wrong-take"), wrong: count("wrong"), miss: count("miss"), paths };
}

describe("parseDraft: {@t} anchors", () => {
  it("lifts a trailing anchor into segment.anchor and strips it from the text", () => {
    const [a, b, c] = parseDraft("> Adam: first line {@754.3}\n\n> Adam: second {@12:34.5}\n\n> Adam: no anchor here").filter((s) => s.type === "speech");
    expect(a).toMatchObject({ text: "first line", anchor: 754.3 });
    expect(b).toMatchObject({ text: "second", anchor: 754.5 });
    expect(c.anchor).toBeUndefined();
    expect(c.text).toBe("no anchor here");
  });
  it("accepts h:mm:ss and gives only the first ellipsis piece the anchor", () => {
    const pieces = parseDraft("> Adam: one two three ... four five six {@1:02:03}").filter((s) => s.type === "speech");
    expect(pieces[0].anchor).toBe(3723);
    expect(pieces[1].anchor).toBeUndefined();
  });
});

describe("cascade (no LLM): verbatim draft", { timeout: 60_000 }, () => {
  it("a verbatim edit places every line where it was said with --one-speaker", async () => {
    const r = await run("draft.md", fixture("fixture.json"), true);
    expect(r).toMatchObject({ right: 277, wrongTake: 0, wrong: 0, miss: 0 });
  });

  it("without --one-speaker, lines holding another speaker's word don't place (documents why the flag exists)", async () => {
    const r = await run("draft.md", fixture("fixture.json"), false);
    expect(r.wrongTake + r.wrong).toBe(0);
    expect(r.miss).toBe(26); // 26 of the 27 lines that hold a host word
  });

  it("anchors on the verbatim edit change nothing that was already right", async () => {
    const r = await run("draft-anchored.md", fixture("fixture.json"), true);
    expect(r).toMatchObject({ right: 277, wrongTake: 0, wrong: 0, miss: 0 });
    expect(r.paths["time-anchor"]).toBe(277);
  });

  it("word-identical phrases: the {@t} anchor picks the named occurrence", async () => {
    const r = await run("identical-draft.md", fixture("identical.json"), true);
    expect(r).toMatchObject({ right: 244, wrongTake: 0, wrong: 0, miss: 0 });
  });
});
