/**
 * How much of a real draft is found with no LLM, and that no near-verbatim search answers wrongly.
 *
 * Episode 116 (a two-speaker interview, 127 quotes and 45 narration lines) and its captured words
 * (`alignment-116.json`). A search that quietly stops finding a kind of line shows in no build's log but
 * as one more line without audio. This holds how many lines are found, and how; where each is, is in
 * golden-build.test.ts.
 */
import type { RefT } from "../../lib/clock-types.js";
import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { matchText, parseDraft } from "../../lib/build/draft-model.js";
import type { Outcomes } from "../../lib/build/line-outcome.js";
import { compactRuns, exactPlaces, extraWordPlaces } from "../../lib/build/near-verbatim.js";
import { placeLines } from "../../lib/build/place-lines.js";
import { routeWords, type RouteWords } from "../../lib/build/route-words.js";
import { speakerKey, type ScriptSegment } from "../../lib/script.js";
import type { AlignmentWord, SpeakerId, SpeakerRoute } from "../../lib/types.js";

const align: { combined: { word: string; startTime: RefT; endTime: RefT; speakerId?: string }[]; speakerMapping: Record<string, { speakerId?: string; mediaRefId: string }> } =
  JSON.parse(fs.readFileSync(path.join(__dirname, "alignment-116.json"), "utf-8"));
const alignment = align.combined.map((w) => ({ ...w, speaker: w.speakerId ? { speakerId: w.speakerId } : undefined })) as AlignmentWord<RefT>[];
const routes = new Map(Object.entries(align.speakerMapping).map(([who, m]): [string, SpeakerRoute[]] => [who, [{ sequenceName: who, mediaRefId: m.mediaRefId, speakerId: m.speakerId as SpeakerId, alignment, chunks: [], confidence: 1 }]]));

describe("episode 116 with no LLM", () => {
  const speech = parseDraft(fs.readFileSync(path.join(__dirname, "../fixtures/116/draft4.md"), "utf-8")).filter((s) => s.type === "speech");
  const quotes = speech.filter((s) => s.speaker);
  let words: RouteWords, placed: Outcomes;
  beforeAll(async () => {
    words = routeWords([...routes.values()].flat());
    placed = await placeLines(speech, routes, words, { say: () => {} });
  });
  const pathOf = (s: ScriptSegment) => { const o = placed.get(s); return o?.kind === "placed" ? o.path : undefined; };

  // The narration was reworded before it was recorded: most of it is not on the tape as written.
  // A floor: a change that finds more raises it.
  it("places the recorded quotes", () => {
    const missed = quotes.filter((s) => !pathOf(s)).map((s) => s.text.slice(0, 90));
    expect(quotes.length - missed.length, `not found:\n${missed.join("\n")}`).toBeGreaterThanOrEqual(114);
  });

  it("finds some word for word, and some with a word misheard", () => {
    const by = new Set(quotes.map(pathOf));
    expect([by.has("exact"), by.has("fuzzy")]).toEqual([true, true]);
  });

  it("each near-verbatim search on its own finds a line where it is said word for word", () => {
    const agreed = { extra: 0, glued: 0 }, elsewhere: string[] = [];
    for (const s of speech) {
      const route = routes.get(speakerKey(s))![0], text = matchText(s), own = words.of(route), said = exactPlaces(text, own);
      if (said.length !== 1 || text.split(" ").length < 4) continue;
      for (const [name, search] of Object.entries({ extra: extraWordPlaces, glued: compactRuns }) as [keyof typeof agreed, typeof compactRuns][]) {
        const [first] = search(text, own);
        if (first && first.startTime === said[0].startTime && first.endTime === said[0].endTime) agreed[name]++;
        else if (first) elsewhere.push(`${name}: ${text}`);
      }
    }
    expect(elsewhere).toEqual([]);
    expect(Math.min(...Object.values(agreed))).toBeGreaterThan(25);
  });
});
