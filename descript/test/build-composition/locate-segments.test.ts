/**
 * locateSegments end to end on small made-up recordings, offline: the free tiers are the real
 * ones, and the LLM tier is a table of canned answers, on only in a test that fills it. Speakers
 * are routed by `--speakers` overrides, except where a test routes them by their words: an
 * embedding is then a count of each word.
 */
import type { RefT } from "../../lib/clock-types.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/** Draft text → the passages the LLM tier returns for it. A line not listed is "not in the audio". */
const llm = new Map<string, string[]>();
const findPassages: FindPassages = async (text) =>
  llm.has(text) ? { passages: llm.get(text)! } : { passages: null, reason: "llm-none" };

vi.mock("../../lib/embed-utils.js", async (importActual) => ({
  ...(await importActual<typeof import("../../lib/embed-utils.js")>()),
  embedTexts: async (texts: string[]) => {
    const bags = texts.map((t) => t.toLowerCase().match(/[a-z']+/g) ?? []);
    const vocabulary = [...new Set(bags.flat())];
    return bags.map((bag) => vocabulary.map((v) => bag.filter((w) => w === v).length));
  },
}));

import { locateSegments } from "../../lib/build/build-composition.js";
import type { EpisodeSequences } from "../../lib/build/speaker-route.js";
import { routeWords } from "../../lib/build/route-words.js";
import { type BuildReportEntry } from "../../lib/build/line-outcome.js";
import { buildSegments } from "../../lib/build/draft-model.js";
import type { FindPassages } from "../../lib/build/by-meaning.js";
import { buildComposition } from "../../lib/build/build-composition-edits.js";
import { matchOf, routeOf } from "../../lib/build/line-outcome.js";
import { unplacedLines, whyUnplaced } from "../../lib/build/unplaced.js";
import { findTakes } from "../../lib/build/draft-lines.js";
import { passagesOf, type AlignmentWord, type ResolvedComposition, type ResolvedProject, type ResolvedSequence, type ResolvedTrack, type ResolvedVoiceMap } from "../../lib/types.js";

const WORD_S = 0.4;
/** `text` said by `speaker` from `start`, one word every 0.4 s. */
const say = (speaker: string, start: number, text: string): AlignmentWord<RefT>[] =>
  text.split(" ").map((word, i) => ({
    word,
    startTime: start + i * WORD_S,
    endTime: start + (i + 1) * WORD_S,
    speaker: { speakerId: `id-${speaker}` },
  })) as AlignmentWord<RefT>[];

const recording = (...runs: AlignmentWord<RefT>[][]) => runs.flat().sort((a, b) => a.startTime - b.startTime);

const VOICES = { voices: ["sam", "pat", "nat"].map((n) => ({ id: `id-${n}`, name: n })), byId: new Map() } as unknown as ResolvedVoiceMap;

const sequence = (alignment: AlignmentWord<RefT>[], id = "seq-1", tracks: ResolvedTrack[] = []) =>
  ({ mediaRef: { id }, transcript: { name: id }, alignment, tracks, formattedWords: [] }) as unknown as ResolvedSequence;

/** A track that plays its whole recording from 0. */
const track = (alignment: AlignmentWord<RefT>[]) =>
  ({ alignment, scene: { timeline: { superTau: { taus: [{ audioSegment: { mediaRefId: "t", offset: 0, duration: 1000 } }] } } } }) as unknown as ResolvedTrack;

async function locate(
  draft: string,
  alignment: AlignmentWord<RefT>[],
  opts: { tracks?: ResolvedTrack[] } = {},
) {
  const segments = buildSegments(draft);
  const located = await locateSegments(
    segments, [sequence(alignment, "seq-1", opts.tracks)], [], [], VOICES,
    new Map([["sam", "sam"], ["pat", "pat"], ["narrator", "nat"]]), { findPassages: llm.size ? findPassages : undefined },
  );
  const lines = segments
    .filter((s) => s.type === "speech")
    .map((s) => {
      const match = matchOf(located.outcomes.get(s));
      return match ? passagesOf(match).map((p) => [round(p.startTime), round(p.endTime)]) : null;
    });
  // the clips the build would write, in order: a text-only one is its text, an audio one its start
  const project = { voiceMap: VOICES, doc: { sequenceScenes: [] } } as unknown as ResolvedProject;
  const { edit } = buildComposition(segments, located, project, "comp");
  const clips = edit.specs.map((c) => c.text?.trim() ?? round(c.offset!));
  return { lines, clips, report: located.stats.report!, stats: located.stats, guesses: located.guesses };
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
      ["exact", "kept"],
      ["exact", "dropped-nested"],
      ["exact", "kept"],
    ]);
  });
});

describe("locateSegments: a line with no audio", () => {
  it("is a text clip in its place and in the list of unplaced lines, whatever the reason", async () => {
    llm.set("this one the model misquotes", ["words nobody ever said"]);
    const { clips, report, stats } = await locate(
      [
        "> Sam: we started with one small server",
        "> Sam: this one was never said",
        "> Sam: this one the model misquotes",
        "> Kim: nobody recorded me",
        "> Sam: then we bought a second one",
      ].join("\n\n"),
      recording(say("sam", 10, "we started with one small server"), say("sam", 14, "then we bought a second one")),
    );
    expect(clips).toEqual([
      9.88,
      "[Sam] this one was never said",
      "[Sam] this one the model misquotes",
      "[Kim] nobody recorded me",
      13.88,
    ]);
    expect(report.map((r) => r.unplaced?.kind)).toEqual([undefined, "llm-none", "unlocatable", "no-mapping", undefined]);
    expect(unplacedLines(report)).toEqual([
      "3 line(s) not placed: each is in the composition as text with no audio",
      `  Sam: "this one was never said" — not said in the recording (LLM)`,
      `  Sam: "this one the model misquotes" — the LLM's passage is not in the recording`,
      `  Kim: "nobody recorded me" — no recording for this speaker (--speakers)`,
    ]);
    expect(stats.missed).toBe(2);
  });

  it("is not listed when every line is placed", async () => {
    const { report } = await locate("> Sam: we started with one small server", say("sam", 10, "we started with one small server"));
    expect(unplacedLines(report)).toEqual([]);
  });
});

describe("locateSegments: the LLM tier", () => {
  const PARAPHRASE = "Our first server fell over, so we rewrote it";
  const TAPE = "the first server fell down and we rewrote everything";
  const run = async (find?: FindPassages) => {
    const segments = buildSegments(`> Sam: ${PARAPHRASE}\n\n> Sam: that is the whole point`);
    const { stats } = await locateSegments(
      segments, [sequence(recording(say("sam", 10, TAPE), say("sam", 14, "that is the whole point")))], [], [], VOICES, new Map([["sam", "sam"]]),
      { findPassages: find },
    );
    return stats.report!.map((r) => r.path ?? r.unplaced!.kind);
  };

  it("is off unless a build passes one: the line it would place is unplaced, and nothing is fetched", async () => {
    const fetched = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network"));
    expect(await run()).toEqual(["not-found", "exact"]);
    expect(fetched).not.toHaveBeenCalled();
    fetched.mockRestore();
  });

  it("is given the line and the speaker's words, and places what it names", async () => {
    const asked = vi.fn<FindPassages>(async (text) => (text === PARAPHRASE ? { passages: [TAPE] } : { passages: null, reason: "llm-none" }));
    expect(await run(asked)).toEqual(["llm", "exact"]);
    expect(asked).toHaveBeenCalledWith(PARAPHRASE, { transcript: `${TAPE} that is the whole point`, gapBreaks: new Set() });
  });
});

describe("locateSegments: words are exact, punctuation is flexible", () => {
  it("does not find a word inside a longer one", async () => {
    // both free steps: the first line has no line before it, the second is looked for after one
    const { lines } = await locate(
      "> Sam: experiment\n\n> Sam: we ran it for a week\n\n> Sam: D",
      recording(say("sam", 10, "our experiments failed"), say("sam", 20, "we ran it for a week"), say("sam", 24, "decompress it"), say("sam", 30, "plan D")),
    );
    expect(lines).toEqual([null, [[20, 22.4]], [[30.4, 30.8]]]);
  });

  it("counts whole words when it asks if a line is said once", async () => {
    // "experiments" is not a second "experiment"
    const { lines } = await locate("> Sam: the experiment", recording(say("sam", 10, "the experiments failed"), say("sam", 20, "the experiment worked")));
    expect(lines).toEqual([[[20, 20.8]]]);
  });

  it("reads past punctuation, a token of nothing but punctuation included", async () => {
    const { lines } = await locate("> Sam: So, we bought (a second) one!", say("sam", 10, "so — we bought a second one."));
    expect(lines).toEqual([[[10, 12.8]]]);
  });
});

describe("locateSegments: tape that is not word for word the draft, with no LLM", () => {
  const placed = async (draft: string, ...runs: AlignmentWord<RefT>[][]) => {
    const { lines, report } = await locate(draft, recording(...runs));
    return report.map((r, i) => [r.path ?? "unplaced", lines[i]?.[0] ?? null]);
  };
  const LAYER = "> Sam: so it's this double layer thing";

  it("places a line the tape says with a word the draft left out", async () => {
    expect(await placed(LAYER, say("sam", 10, "so it's like this double layer thing"))).toEqual([["extra-words", [10, 12.8]]]);
  });

  it("starts at the last start of a stutter", async () => {
    expect(await placed(LAYER, say("sam", 10, "so so it's like this double layer thing"))).toEqual([["extra-words", [10.4, 13.2]]]);
  });

  it("allows one extra word in five, and none in a line under four words", async () => {
    expect(await placed(LAYER, say("sam", 10, "so it's like you know this double layer thing"))).toEqual([["unplaced", null]]);
    expect(await placed("> Sam: double layer thing", say("sam", 10, "double um layer thing"))).toEqual([["unplaced", null]]);
  });

  it("takes the one place near the line before, though the words are said again later", async () => {
    const before = "we started with one small server";
    const twice = [say("sam", 14, "so it's like this double layer thing"), say("sam", 300, "so it's um this double layer thing")];
    expect(await placed(`> Sam: ${before}\n\n${LAYER}`, say("sam", 10, before), ...twice)).toEqual([
      ["exact", [10, 12.4]],
      ["extra-words", [14, 16.8]],
    ]);
  });

  it("takes the first of two places when no line around says, and a warning names both", async () => {
    const { lines, report, guesses } = await locate(
      LAYER,
      recording(say("sam", 10, "so it's like this double layer thing"), say("sam", 300, "so it's um this double layer thing")),
    );
    expect(lines).toEqual([[[10, 12.8]]]);
    expect([unplacedLines(report), guesses[1]]).toEqual([
      [], `  Sam: "so it's this double layer thing" is played from 0:10.00, one of 2 places that say it, with no line around it and no {@t} near enough to tell which (also at 5:00.00). A {@t} chooses another`,
    ]);
  });

  it("leaves two places to the LLM tier, which reads for meaning", async () => {
    llm.set("so it's this double layer thing", ["so it's um this double layer thing"]);
    expect(await placed(LAYER, say("sam", 10, "so it's like this double layer thing"), say("sam", 300, "so it's um this double layer thing"))).toEqual([
      ["llm", [300, 302.8]],
    ]);
  });

  it("places a misheard word in a long line far from the line before: the one such place, or the nearer of two", async () => {
    const draft = "> Sam: we started\n\n> Sam: Computers and the internet played a big part in why John changed direction";
    const heard = "computers and the internet played a big part in why John changed directions";
    const start = say("sam", 10, "we started");
    expect((await placed(draft, start, say("sam", 300, heard)))[1]).toEqual(["fuzzy", [300, 305.2]]);
    expect((await placed(draft, start, say("sam", 300, heard), say("sam", 500, heard)))[1]).toEqual(["fuzzy", [300, 305.2]]);
  });

  it("places words the transcriber joined or split", async () => {
    expect(await placed("> Sam: let's play tic-tac-toe", say("sam", 10, "okay let's play tictactoe now"))).toEqual([["glued-words", [10.4, 11.6]]]);
    expect(await placed("> Sam: they did standup and chat", say("sam", 10, "they did stand up and chat"))).toEqual([["glued-words", [10, 12.4]]]);
  });

  it("takes the one place that has the line's words and no others over two with an extra one", async () => {
    const loose = [say("sam", 10, "they did um standup and chat"), say("sam", 300, "they did like standup and chat")];
    expect(await placed("> Sam: they did standup and chat", ...loose, say("sam", 200, "they did stand up and chat"))).toEqual([["glued-words", [200, 202.4]]]);
  });

  it("places a short joined line only near the line before it", async () => {
    const draft = "> Sam: we started\n\n> Sam: Like AI?";
    const start = say("sam", 100, "we started");
    expect((await placed(draft, start, say("sam", 110, "like a I")))[1]).toEqual(["glued-words", [110, 111.2]]);
    expect((await placed(draft, start, say("sam", 10, "like a I")))[1]).toEqual(["unplaced", null]);
  });
});

describe.each([["an interview line", "> Sam: ", "sam"], ["a narration line", "", "nat"]])("locateSegments: a pin on %s", (_, label, voice) => {
  const at = async (line: string, tape: AlignmentWord<RefT>[]) => (await locate(`${label}${line}`, tape)).lines.map((l) => l?.[0][0]);

  it("goes to the take nearest it, though the tape is not word for word the line and another take scores the same or better", async () => {
    const tape = recording(
      say(voice, 10, "their next project after red dog was something fun"),
      say(voice, 14, "their next project after red dog was something fun"),
      say(voice, 40, "the next project after red dog was something fun"),
    );
    const line = "the next project after red dog was something fun";
    for (const t of [10, 14, 40]) expect(await at(`${line} {@${t + 0.3}}`, tape), `{@${t}}`).toEqual([t]);
  });

  it("chooses between takes with an extra word, and between takes with other word breaks", async () => {
    const extra = recording(say(voice, 10, "it is like this double layer thing"), say(voice, 20, "it is like this double layer thing"));
    const joined = recording(say(voice, 10, "she wants to change stand up"), say(voice, 20, "she wants to change stand up"));
    for (const t of [10, 20]) {
      expect(await at(`it is this double layer thing {@${t}}`, extra)).toEqual([t]);
      expect(await at(`she wants to change standup {@${t}}`, joined)).toEqual([t]);
    }
  });

  it("names the first piece of a ` ... ` line, and the later pieces follow on from it", async () => {
    // the whole line is said three times over, the last piece twice in a row each time
    const tape = recording(...[10, 100, 200].flatMap((t) => [say(voice, t, "we started with one server"), say(voice, t + 5, "and it fell over"), say(voice, t + 8, "and it fell over")]));
    for (const t of [10, 100, 200]) expect(await at(`we started with one server ... and it fell over {@${t}}`, tape), `{@${t}}`).toEqual([t, t + 5]);
  });
});

describe("locateSegments: a line that joins separate stretches of tape", () => {
  const FIRST = "we started with one small server";
  const SECOND = "then we bought a second one";
  const NOT_FOUND = "its words are not in the recording as written (--llm-match looks for a paraphrase)";
  const why = (report: BuildReportEntry[]) => report.map((r) => r.unplaced && whyUnplaced(r.unplaced));

  it("is not placed, and the list says where each stretch is and where the ellipsis goes", async () => {
    const { lines, clips, report } = await locate(
      `> Sam: ${FIRST}, ${SECOND}`,
      recording(say("sam", 10, FIRST), say("sam", 13, "which was slow and loud"), say("sam", 40, SECOND)),
    );
    expect(lines).toEqual([null]);
    expect(clips).toEqual([`[Sam] ${FIRST}, ${SECOND}`]);
    expect(why(report)).toEqual(["joins 2 stretches — add `...` after 'with one small server,' (0:10.00-0:12.40 + 0:40.00-0:42.40)"]);
  });

  it("is placed, stretch by stretch, once the draft has the ellipsis there", async () => {
    const { lines } = await locate(
      `> Sam: ${FIRST}, ... ${SECOND}`,
      recording(say("sam", 10, FIRST), say("sam", 13, "which was slow and loud"), say("sam", 40, SECOND)),
    );
    expect(lines).toEqual([[[10, 12.4]], [[40, 42.4]]]);
  });

  it("names every join, and a stretch said twice where it comes after the one before", async () => {
    const { report } = await locate(
      `> Sam: ${FIRST} ${SECOND} and it was loud`,
      recording(say("sam", 5, SECOND), say("sam", 10, FIRST), say("sam", 13, "which was slow"), say("sam", 40, SECOND), say("sam", 90, "and it was loud")),
    );
    expect(why(report)).toEqual([
      "joins 3 stretches — add `...` after 'with one small server' and after 'bought a second one' (0:10.00-0:12.40 + 0:40.00-0:42.40 + 1:30.00-1:31.60)",
    ]);
  });

  it("is not said of a line with a misheard word, whose words are by chance somewhere else", async () => {
    const { report } = await locate(
      `> Sam: ${FIRST} on the wikipedia small corpus`,
      recording(say("sam", 10, `${FIRST} under wikipedia small corpus`), say("sam", 900, "it runs on the wikipedia servers")),
    );
    expect(why(report)).toEqual([NOT_FOUND]);
  });

  it("is only said of a line whose every word is in a stretch of three or more", async () => {
    const { report } = await locate(
      `> Sam: ${FIRST} and everyone cheered\n\n> Sam: ${FIRST} right`,
      recording(say("sam", 10, FIRST), say("sam", 13, "which was slow"), say("sam", 40, "right and everyone left")),
    );
    expect(why(report)).toEqual([NOT_FOUND, NOT_FOUND]);
  });
});

describe("locateSegments: a line of its speaker's words in a row, that the tape breaks off inside", () => {
  const FIRST = "we started with one small server", SECOND = "then we bought a second one";

  it.each([
    ["the other speaker's turn", recording(say("sam", 10, FIRST), say("pat", 13, "and how did that go for you in the end"), say("sam", 40, SECOND))],
    ["a long silence", recording(say("sam", 10, FIRST), say("sam", 40, SECOND))],
  ])("%s: is placed, a passage each side, and nothing between them plays", async (_, tape) => {
    const { lines } = await locate(`> Sam: ${FIRST}, ${SECOND}`, tape);
    expect(lines).toEqual([[[10, 12.4], [40, 42.4]]]);
  });

  it("is placed where it is said in one go, when it is", async () => {
    const { lines } = await locate(`> Sam: ${FIRST}, ${SECOND}`, recording(say("sam", 10, FIRST), say("sam", 40, SECOND), say("sam", 90, `${FIRST} ${SECOND}`)));
    expect(lines).toEqual([[[90, 94.8]]]);
  });
});

describe("locateSegments: after a match of several passages", () => {
  // the LLM tier places the first line on two stretches, 10–12 and 30–32
  const FIRST = "Our first server fell over, so we rewrote it";
  const twoPassages = () => {
    llm.set(FIRST, ["the first server fell over", "so we rewrote everything again"]);
    return recording(say("sam", 10, "the first server fell over"), say("sam", 30, "so we rewrote everything again"));
  };

  it("the next line is looked for after the last passage", async () => {
    const { lines } = await locate(
      `> Sam: ${FIRST}\n\n> Sam: that is the whole point`,
      recording(twoPassages(), say("sam", 14, "that is the whole point"), say("sam", 34, "that is the whole point")),
    );
    expect(lines).toEqual([[[10, 12], [30, 32]], [[34, 36]]]);
  });

  it("the next ellipsis piece stays after the last passage", async () => {
    const { lines } = await locate(
      `> Sam: ${FIRST} ... that is the whole point`,
      recording(twoPassages(), say("sam", 14, "that is the whole point"), say("sam", 34, "that is the whole point")),
    );
    expect(lines).toEqual([[[10, 12], [30, 32]], [[34, 36]]]);
  });

  it("a line said in two places is the one after the last passage, across a heading", async () => {
    const { lines } = await locate(
      `> Sam: ${FIRST}\n\n## Next\n\n> Sam: yeah`,
      recording(twoPassages(), say("sam", 14, "yeah"), say("sam", 34, "yeah")),
    );
    expect(lines[1]).toEqual([[34, 34.4]]);
  });

  it("the gap bridge measures the gap from the last passage", async () => {
    // Pat's "mm exactly" is on his track but was dropped from the sequence, in the gap 32–33
    const words = recording(twoPassages(), say("sam", 33, "that is the whole point"), say("pat", 80, "something else"));
    const { lines, report } = await locate(
      `> Sam: ${FIRST}\n\n> Pat: mm exactly\n\n> Sam: that is the whole point`,
      words,
      { tracks: [track(say("pat", 32.1, "mm exactly"))] },
    );
    expect(report[1].path).toBe("gap-bridge");
    expect(lines).toEqual([[[10, 12], [30, 32]], [[32, 33]], [[33, 35]]]);
  });
});

/** A line of several passages is never dropped or cut short for an overlap (the owner's call): it stays
 *  whole and is flagged. */
describe("locateSegments: overlaps of a match of several passages", () => {
  const PAT = "Right, and we paid for it later";

  it("a line whose first passage is inside another speaker's turn keeps all it has, flagged", async () => {
    llm.set(PAT, ["right yes", "we paid for that later"]);
    const { lines, report, stats } = await locate(
      `> Sam: we started with one small server\n\n> Pat: ${PAT}`,
      recording(say("sam", 10, "we started with one small server"), say("pat", 11, "right yes"), say("pat", 20, "we paid for that later")),
    );
    expect(lines).toEqual([[[10, 12.4]], [[11, 11.8], [20, 22]]]); // it was dropped, 20–22 with it
    expect([report[1].disposition, stats.overlapReconcile.flaggedPassages]).toEqual(["flagged-nested", 1]);
  });

  it("a line whose later passage plays in another line is flagged, and neither is trimmed", async () => {
    llm.set(PAT, ["right yes", "we paid for that later"]);
    const { lines, report, stats } = await locate(
      `> Pat: ${PAT}\n\n> Sam: we started with one small server and a very long invoice`,
      recording(say("pat", 5, "right yes"), say("sam", 20, "we started with one small server and a very long invoice"), say("pat", 21, "we paid for that later")),
    );
    expect(lines).toEqual([[[5, 5.8], [21, 23]], [[20, 24.4]]]);
    expect(report.map((r) => r.disposition)).toEqual(["flagged-nested", "kept"]); // it was not said
    expect(stats.overlapReconcile).toEqual({ droppedNested: 0, trimmedPartial: 0, flaggedSameSpeaker: 0, flaggedPassages: 1 });
    expect(log.mock.calls.flat().join("\n")).toContain('[FLAG Pat/Sam] passage 2 of');
  });
});

describe("locateSegments: the overlap reconcile", () => {
  it("reads two spellings of a speaker's name as one speaker", async () => {
    // the same speaker's words asked for twice are flagged; only another speaker's are dropped
    const said = say("sam", 10, "we started with one small server");
    for (const again of ["Sam", "sam", "SAM"]) {
      const { lines, stats } = await locate(`> Sam: we started with one small server\n\n> ${again}: one small server`, said);
      expect(lines, again).toEqual([[[10, 12.4]], [[11.2, 12.4]]]);
      expect(stats.overlapReconcile, again).toEqual({ droppedNested: 0, trimmedPartial: 0, flaggedSameSpeaker: 1, flaggedPassages: 0 });
    }
  });
});

describe("locateSegments: two draft speakers on one voice, in two recordings", () => {
  // Sam's interview is seq-1; his narration, the same voice, was recorded on its own as seq-2
  const LINE = "And that is where the story really starts";
  const interview = recording(
    say("sam", 10, "we started the company with one small server under my desk"),
    say("sam", 20, "and that is where the story really starts"),
  );
  const narration = recording(
    say("sam", 40, "this episode follows an engineer who kept every invoice he ever paid"),
    say("sam", 50, "and that is where the story really starts"),
  );
  const draft = [
    "> Sam: We started the company with one small server under my desk",
    "This episode follows an engineer who kept every invoice he ever paid",
    LINE,
  ].join("\n\n");

  it("matches each speaker in his own recording, as pin and swap do", async () => {
    const segments = buildSegments(draft);
    const located = await locateSegments(segments, [sequence(interview, "seq-1"), sequence(narration, "seq-2")], [], [], VOICES);
    const route = located.speakerMapping.get("narrator")![0];
    expect([located.speakerMapping.get("sam")![0].mediaRefId, route.mediaRefId]).toEqual(["seq-1", "seq-2"]);
    expect(route.speakerId).toBe(located.speakerMapping.get("sam")![0].speakerId);

    const placed = located.outcomes.get(segments[2]);
    expect([routeOf(placed)?.mediaRefId, matchOf(placed)?.startTime]).toEqual(["seq-2", 50]); // was seq-1's time, 20, on seq-2
    const words = routeWords([...located.speakerMapping.values()].flat());
    expect(findTakes(LINE, words.of(route), words.occupied(route)).map((t) => t.start)).toEqual([50]);
  });
});

it("stops on a quoted speaker whose lines are like nobody's on the tape, and not on such a narrator", async () => {
  const tape = [sequence(say("sam", 10, "we started the company with one small server under my desk"))];
  const run = (draft: string) => locateSegments(buildSegments(draft), tape, [], [], VOICES);
  await expect(run("> Kim: Purple elephants dance quietly beneath distant moons")).rejects.toThrow('--speakers "kim:<voice>"');
  const { stats } = await run("> Sam: We started the company with one small server under my desk\n\nPurple elephants dance quietly beneath distant moons");
  expect(stats).toMatchObject({ matched: 1, narrationMissed: 1 });
});

describe("locateSegments: one speaker, in two recordings", () => {
  const TALK = [say("sam", 10, "we started with one small server"), say("pat", 14, "how small was it"), say("sam", 17, "right you are"), say("sam", 40, "then we bought a second one")];
  const READ = [say("sam", 5, "this story starts in a basement"), say("sam", 17, "right you are"), say("sam", 18.5, "and it ends in court")];
  const places = async (draft: string, episode?: EpisodeSequences, speakers = [["sam", "sam"], ["pat", "pat"], ["narrator", "sam"]] as const) => {
    const segments = buildSegments(draft);
    const { outcomes } = await locateSegments(segments, [sequence(recording(...TALK), "talk"), sequence(recording(...READ), "read")], [], [], VOICES, new Map(speakers), { episode });
    return segments.filter((s) => s.type === "speech").map((s) => { const o = outcomes.get(s); return o?.kind === "placed" ? `${o.route.mediaRefId} ${round(o.match.startTime)}` : o?.kind; });
  };
  const lines = (...ls: string[]) => ls.map((l) => `> ${l}`).join("\n\n");

  it("words said in one of them are there, whichever the line before is in", async () => {
    expect(await places(lines("Sam: this story starts in a basement", "Sam: we started with one small server", "Sam: and it ends in court", "Sam: then we bought a second one"))).toEqual(["read 5", "talk 10", "read 18.5", "talk 40"]);
  });
  it("words said in both are where the lines around them are", async () => {
    expect(await places(lines("Pat: how small was it", "Sam: right you are", "Sam: this story starts in a basement"))).toEqual(["talk 14", "talk 17", "read 5"]);
    expect(await places(lines("Pat: how small was it", "Sam: this story starts in a basement", "Sam: right you are", "Sam: and it ends in court"))).toEqual(["talk 14", "read 5", "read 17", "read 18.5"]);
  });
  it("a {@t} is the place nearest that time in either; the same time in both is said", async () => {
    expect(await places(lines("Sam: we started with one small server", "Sam: and it ends {@21}", "Sam: right you are {@17}"))).toEqual(["talk 10", "read 18.5", "read 17"]);
    expect(log.mock.calls.flat().join("\n")).toContain('[TIE]     Sam: "right you are"');
  });
  it("the pieces of a line are in one recording: the one that says the most of them", async () => {
    expect(await places(lines("Sam: right you are ... and it ends in court"))).toEqual(["read 17", "read 18.5"]);
    expect(await places(lines("Sam: right you are ... then we bought a second one"))).toEqual(["talk 17", "talk 40"]);
  });
  it("an episode that names an unlabelled sequence: bare lines are looked for in it alone, labelled ones in the rest", async () => {
    const episode = { refs: new Set(["talk", "read"]), unlabelled: "read" };
    expect(await places("right you are\n\n> Sam: right you are\n\n> Sam: this story starts in a basement", episode)).toEqual(["read 17", "talk 17", "unplaced"]);
  });
  it("a bare line runs over words of the unlabelled sequence that are under another voice; a labelled one does not", async () => {
    const tape = sequence(recording(say("sam", 5, "this story starts"), say("pat", 6.2, "in a damp"), say("sam", 7.4, "basement")), "read");
    const placed = async (draft: string, unlabelled: string) => {
      const segments = buildSegments(draft);
      const { outcomes } = await locateSegments(segments, [tape], [], [], VOICES, new Map([["narrator", "sam"], ["sam", "sam"]]), { episode: { refs: new Set(["read"]), unlabelled } });
      return outcomes.get(segments[0])?.kind;
    };
    expect(await placed("this story starts in a damp basement", "read")).toBe("placed");
    expect(await placed("> Sam: this story starts in a damp basement", "read")).toBe("unplaced");
  });
  it("two voices of the same name are one person", async () => {
    const twins = { ...VOICES, voices: [...VOICES.voices, { id: "id-sam2", name: "sam" }] } as ResolvedVoiceMap;
    const segments = buildSegments(lines("Sam: we started with one small server", "Sam: this story starts in a basement"));
    const { outcomes } = await locateSegments(segments, [sequence(recording(...TALK), "talk"), sequence(say("sam2", 5, "this story starts in a basement"), "read")], [], [], twins, new Map([["sam", "sam"]]));
    expect(segments.map((s) => routeOf(outcomes.get(s))?.mediaRefId)).toEqual(["talk", "read"]);
  });
});

it("says so when a voice named in --speakers talks in two sequences", async () => {
  const words = say("sam", 10, "we started with one small server");
  await locateSegments(buildSegments("> Sam: we started with one small server"), [sequence(words, "seq-1"), sequence(words.slice(0, 2), "seq-2")], [], [], VOICES, new Map([["sam", "sam"]]));
  expect(vi.mocked(console.log).mock.calls.flat().join("\n")).toContain('"sam" talks in 2 sequences: seq-2 (2 words), seq-1 (6 words). Each line of "sam" is looked for in all of them');
});

describe("locateSegments: two speakers, each in his own recording", () => {
  // both recordings start at 0, so the same time in the two is two different moments
  const locateApart = async (draft: string, sam: AlignmentWord<RefT>[], pat: AlignmentWord<RefT>[]) => {
    const segments = buildSegments(draft);
    const { outcomes, stats } = await locateSegments(
      segments, [sequence(sam, "seq-1"), sequence(pat, "seq-2")], [], [], VOICES, new Map([["sam", "sam"], ["pat", "pat"]]),
    );
    const lines = segments
      .filter((s) => s.type === "speech")
      .map((s) => outcomes.get(s))
      .map((o) => o?.kind === "placed" ? [o.route.mediaRefId, round(o.match.startTime), round(o.match.endTime)] : null);
    return { lines, stats };
  };
  const SAM = "we started with one small server";

  it("keeps lines whose times overlap whole", async () => {
    const { lines, stats } = await locateApart(
      `> Sam: ${SAM}\n\n> Pat: right\n\n> Pat: and we paid for it with a loan`,
      say("sam", 10, SAM),
      recording(say("pat", 11, "right"), say("pat", 12, "and we paid for it with a loan")),
    );
    expect(lines).toEqual([["seq-1", 10, 12.4], ["seq-2", 11, 11.4], ["seq-2", 12, 15.2]]);
    expect(stats.overlapReconcile).toEqual({ droppedNested: 0, trimmedPartial: 0, flaggedSameSpeaker: 0, flaggedPassages: 0 });
  });

  it("does not look for a line after a time from the other recording", async () => {
    // "right exactly" is said twice; 13 is only "after Sam's line" on the wrong clock. Nothing says: the first
    const { lines } = await locateApart(
      `> Sam: ${SAM}\n\n> Pat: right exactly`,
      say("sam", 10, SAM),
      recording(say("pat", 2, "right exactly"), say("pat", 13, "right exactly")),
    );
    expect(lines).toEqual([["seq-1", 10, 12.4], ["seq-2", 2, 2.8]]);
  });

  it("does not bound an ellipsis line's takes by a line of the other recording", async () => {
    const { lines } = await locateApart(
      `> Pat: we drew the board first ... But ... this is every state\n\n> Sam: ${SAM}`,
      say("sam", 108, SAM),
      recording(
        say("pat", 95, "we drew the board first"), say("pat", 100, "But no"),
        say("pat", 104, "this is every state"), say("pat", 110, "But this is every state"),
      ),
    );
    expect(lines).toEqual([["seq-2", 95, 97], ["seq-2", 110, 110.4], ["seq-2", 110.4, 112], ["seq-1", 108, 110.4]]);
  });
});

it("locateSegments: two speakers on one recording: the first line of one, said before the other's, is still found", async () => {
  const early = "we built the whole thing twice", late = "that was a very long year for us";
  const { lines } = await locate(`> Sam: ${late}\n\n> Pat: ${early}`, recording(say("pat", 10, early), say("sam", 500, late), say("pat", 510, "we built the thing")));
  expect(lines.map((l) => l?.[0][0])).toEqual([500, 10]);
});

describe("locateSegments: a composition with a struck clip", () => {
  const clip = (offset: number, duration: number, isBlocked = false) => ({ isBlocked, text: { string: "" }, audioSegment: { mediaRefId: "seq-1", offset, duration } });
  // the last draft's composition plays 10-20 of the tape, with one clip of it struck
  const lastDraft = { composition: { name: "draft1" }, sourceRefs: new Set(["seq-1"]), taus: [clip(10, 5), clip(15, 5, true)] } as unknown as ResolvedComposition;

  it("says so of a line that is on the tape, outside what the compositions play", async () => {
    const segments = buildSegments("> Sam: we started with one small server\n\n> Sam: then a bank called us on a friday\n\n> Sam: nobody ever said this at all");
    const tape = recording(say("sam", 10, "we started with one small server"), say("sam", 40, "then a bank called us on a friday"));
    const { stats } = await locateSegments(segments, [sequence(tape)], [], [lastDraft], VOICES, new Map([["sam", "sam"]]));
    expect(stats.report!.map((r) => r.unplaced?.kind)).toEqual([undefined, "filtered-out", "not-found"]);
    expect(whyUnplaced(stats.report![1].unplaced!)).toBe(
      `it is on the tape at 0:40.00, which was not searched: "draft1" has a struck clip of this recording, so only what the project's compositions play is`,
    );
  });

  it("says so for each of two draft speakers on one voice, and leaves the project's words alone", async () => {
    // "sam" is only quoted in short lines, so he goes by the voice name to the narrator's route
    const segments = buildSegments("We started with one small server under my desk\n\n> Sam: then a bank called us");
    const tape = recording(say("sam", 10, "we started with one small server under my desk"), say("sam", 40, "then a bank called us"));
    const { stats } = await locateSegments(segments, [sequence(tape)], [], [lastDraft], VOICES);
    expect(stats.report!.map((r) => r.unplaced?.kind)).toEqual([undefined, "filtered-out"]);
    expect(tape).toHaveLength(14);
  });
});

describe("locateSegments: words the sequence gave to the other speaker", () => {
  const SAM = say("sam", 10, "we started with one small server");
  const pat = (gap: number, ...elsewhere: AlignmentWord<RefT>[][]) => locate(
    "> Sam: we started with one small server\n\n> Pat: right\n\n> Sam: then we bought a second one",
    recording(SAM, say("sam", 12.4 + gap, "then we bought a second one"), ...elsewhere),
    { tracks: [track(recording(say("pat", 12.5, "right"), ...elsewhere))] },
  );

  it("a line said there is the gap it is in, though it is word for word somewhere else", async () => {
    const { lines, report } = await pat(1, say("pat", 500, "right"));
    expect(lines).toEqual([[[10, 12.4]], [[12.4, 13.4]], [[13.4, 15.8]]]);
    expect(report[1].path).toBe("gap-bridge");
  });

  it("and is left out, with where it was said, when the gap is too long to be its own", async () => {
    const { lines, report } = await pat(9, say("pat", 500, "right"));
    expect([lines[1], unplacedLines(report)]).toEqual([null, [
      "1 line(s) not placed: each is in the composition as text with no audio",
      `  Pat: "right" — said at 0:12.50 under the other speaker, whose words the sequence has there`,
    ]]);
  });
});
