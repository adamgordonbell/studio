/**
 * locateSegments end to end on small made-up recordings, offline: the free tiers are the real
 * ones, and `matchQuoteV2` (the LLM tier and its pre-warm) is a table of canned answers. Speakers
 * are routed by `--speakers` overrides, so nothing is embedded.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/** Draft text → the passages the LLM tier returns for it. A line not listed is "not in the audio". */
const llm = vi.hoisted(() => new Map<string, string[]>());
vi.mock("../../lib/build/match-quote.js", async (importActual) => ({
  ...(await importActual<typeof import("../../lib/build/match-quote.js")>()),
  matchQuoteV2: async (text: string) =>
    llm.has(text) ? { passages: llm.get(text)!, path: "llm" } : { passages: null, reason: "llm-none" },
}));

import { buildSegments, locateSegments } from "../../lib/build/build-composition.js";
import { passagesOf, type AlignmentWord, type ResolvedSequence, type ResolvedVoiceMap } from "../../lib/types.js";

const WORD_S = 0.4;
/** `text` said by `speaker` from `start`, one word every 0.4 s. */
const say = (speaker: string, start: number, text: string): AlignmentWord[] =>
  text.split(" ").map((word, i) => ({
    word,
    startTime: start + i * WORD_S,
    endTime: start + (i + 1) * WORD_S,
    speaker: { speakerId: `id-${speaker}` },
  })) as AlignmentWord[];

const recording = (...runs: AlignmentWord[][]) => runs.flat().sort((a, b) => a.startTime - b.startTime);

const VOICES = { voices: ["sam", "pat"].map((n) => ({ id: `id-${n}`, name: n })), byId: new Map() } as unknown as ResolvedVoiceMap;

const sequence = (alignment: AlignmentWord[], id = "seq-1") =>
  ({ mediaRef: { id }, transcript: { name: id }, alignment, tracks: [], formattedWords: [] }) as unknown as ResolvedSequence;

async function locate(
  draft: string,
  alignment: AlignmentWord[],
  opts: { cascadeDebug?: boolean } = {},
) {
  const segments = buildSegments(draft);
  const located = await locateSegments(
    segments, [sequence(alignment)], [], [], VOICES,
    new Map([["sam", "sam"], ["pat", "pat"]]), { cascadeDebug: opts.cascadeDebug },
  );
  const lines = segments
    .filter((s) => s.type === "speech")
    .map((s) => {
      const match = located.segmentMatches.get(s)?.match;
      return match ? passagesOf(match).map((p) => [round(p.startTime), round(p.endTime)]) : null;
    });
  return { lines, report: located.stats.report!, stats: located.stats };
}
const round = (t: number) => Math.round(t * 100) / 100;

let log: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  llm.clear();
  log = vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => log.mockRestore());

describe("locateSegments", () => {
  it("places each line after the one before it, and drops an interjection inside another speaker's turn", async () => {
    const { lines, report } = await locate(
      "> Sam: we started with one small server\n\n> Pat: right\n\n> Sam: then we bought a second one",
      recording(
        say("sam", 10, "we started with one small server"),
        say("pat", 11, "right"),
        say("sam", 14, "then we bought a second one"),
      ),
    );
    expect(lines).toEqual([[[10, 12.4]], null, [[14, 16.4]]]);
    expect(report.map((r) => [r.path, r.disposition])).toEqual([
      ["unique-substring", "kept"],
      ["unique-substring", "dropped-nested"],
      ["next-line", "kept"],
    ]);
  });
});
