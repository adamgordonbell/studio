/**
 * The join between the matcher and the emitter: a short draft of a made-up two-speaker recording,
 * through `locateSegments` and then `computeBuildCompositionEdits` with every edge input. The tests
 * of each side make up the other's half; here each one gets what the other really gives.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { computeBuildCompositionEdits } from "../../lib/build/build-composition-edits.js";
import { locateSegments } from "../../lib/build/build-composition.js";
import type { SpecProvenance } from "../../lib/build/clip-words.js";
import { buildSegments } from "../../lib/build/draft-model.js";
import type { AlignmentWord, ResolvedProject, ResolvedSequence, ResolvedTrack, ResolvedVoiceMap } from "../../lib/types.js";
import { edgeSources } from "./build-fixture.js";

const WORD_S = 0.4;
/** `text` said by `speaker` from `start`, one word every 0.4 s. */
const say = (speaker: string, start: number, text: string): AlignmentWord[] =>
  text.split(" ").map((word, i) => ({
    word,
    startTime: start + i * WORD_S,
    endTime: start + (i + 1) * WORD_S,
    speaker: { speakerId: `id-${speaker}` },
  })) as AlignmentWord[];

const VOICES = { voices: ["sam", "pat"].map((n) => ({ id: `id-${n}`, name: n })), byId: new Map() } as unknown as ResolvedVoiceMap;

/** The whole build of `draft`. `dropped`: words on a speaker's own track that the sequence left out. */
async function build(draft: string, said: AlignmentWord[][], dropped: AlignmentWord[] = []) {
  const words = said.flat().sort((a, b) => a.startTime - b.startTime);
  const tracks = ["id-sam", "id-pat"].map((id) => ({
    alignment: [...words, ...dropped].filter((w) => w.speaker?.speakerId === id).sort((a, b) => a.startTime - b.startTime),
    scene: { timeline: { superTau: { taus: [{ audioSegment: { mediaRefId: id, offset: 0, duration: 1000 } }] } } },
  })) as unknown as ResolvedTrack[];
  const sequence = { mediaRef: { id: "seq" }, transcript: { name: "seq" }, alignment: words, tracks, formattedWords: [] } as unknown as ResolvedSequence;
  const project = { voiceMap: VOICES, sequences: [sequence], tracks, compositions: [], doc: { sequenceScenes: [] } } as unknown as ResolvedProject;

  const segments = buildSegments(draft);
  const speakers = new Map([["sam", "sam"], ["pat", "pat"], ["narrator", "sam"]]);
  const located = await locateSegments(segments, project.sequences, tracks, [], VOICES, speakers);
  const { anchors, noise, snap, trackSnap } = edgeSources(project);
  const provenance: SpecProvenance = new Map();
  const [edit] = computeBuildCompositionEdits(segments, located, project, "comp", {
    edges: { snap, trackSnap, labelAnchors: anchors, labelNoise: noise },
    provenance,
  });
  if (edit.type !== "addComposition") throw new Error("expected addComposition");
  /** The words of either track with their middle in the clip. */
  const heard = (from: number, to: number) =>
    [...words, ...dropped]
      .filter((w) => (w.startTime + w.endTime) / 2 > from && (w.startTime + w.endTime) / 2 < to)
      .sort((a, b) => a.startTime - b.startTime)
      .map((w) => w.word)
      .join(" ");
  return {
    clips: edit.specs.map((c) => ({
      lines: provenance.get(c)!.map((s) => segments.indexOf(s)),
      plays: c.text?.trim() ?? heard(c.offset!, c.offset! + c.duration!),
      from: c.offset,
      to: c.offset === undefined ? undefined : c.offset + c.duration!,
    })),
    markers: edit.markers,
    report: located.stats.report!,
    assembly: located.stats.assembly!,
  };
}

let log: ReturnType<typeof vi.spyOn>;
beforeEach(() => { log = vi.spyOn(console, "log").mockImplementation(() => {}); });
afterEach(() => log.mockRestore());

const TAPE = [
  say("sam", 10, "we started with one small server under my desk"), // to 13.6
  say("pat", 13.8, "how small was it"), // to 15.4
  say("sam", 20, "smaller than a shoe box and twice as loud"), // to 23.6
  say("pat", 21, "wow"),
  say("sam", 30, "nobody wanted to buy it at first so we gave it away"), // to 34.8
  say("sam", 40, "then a bank called us on a friday"), // to 43.2
  say("pat", 43.3, "which bank"), // to 44.1
  say("sam", 60, "it was the biggest order we ever had"), // to 63.2
  say("sam", 80, "this is the story of a very small server"), // to 83.6
];
const DRAFT = `# The server

This is the story of a very small server

> Sam: We started with one small server under my desk

> Pat: How small was it?

> Sam: Smaller than a shoe box and twice as loud

> Pat: Wow

> Sam: Nobody wanted to buy it ... so we gave it away

> Pat: I was never recorded saying this

# The bank

> Sam: Then a bank called us on a Friday

# Which one

> Pat: Which bank?

> Sam: It was the biggest order we ever had
`;
describe("a draft through the matcher and the emitter", () => {
  it("plays every placed line once, in draft order, and writes the rest as text", async () => {
    const { clips, markers, report, assembly } = await build(DRAFT, TAPE);
    // [the draft's segments (headings count), what the clip plays]
    expect(clips.map((c) => [c.lines, c.plays])).toEqual([
      [[1], "this is the story of a very small server"],
      [[2, 3], "we started with one small server under my desk how small was it"], // said straight on: one clip
      [[4], "smaller than a wow shoe box and twice as loud"], // Pat's line 5 plays inside it
      [[6], "nobody wanted to buy it"],
      [[7], "so we gave it away"],
      [[8], "[Pat] I was never recorded saying this"],
      [[10], "then a bank called us on a friday"],
      [[12], "which bank"], // said straight on, but its heading keeps it a clip of its own
      [[13], "it was the biggest order we ever had"],
    ]);
    expect(markers).toEqual([
      { text: "The server", tauIndex: 0 },
      { text: "The bank", tauIndex: 6 },
      { text: "Which one", tauIndex: 7 },
    ]);
    const bank = clips[6];
    expect(bank.to).toBeCloseTo(clips[7].from!, 6); // the heading makes no cut
    expect(report.map((r) => r.disposition)).toEqual([
      "kept", "kept", "kept", "kept", "dropped-nested", "kept", "kept", "miss", "kept", "kept", "kept",
    ]);
    expect(assembly.findings.filter((f) => f.kind === "extra")).toEqual([]);
  });

  it("plays a line whose words the sequence dropped, in the gap it keeps for them", async () => {
    // the gap bridge's line has no word in the sequence: 1.2 s between its neighbours, all of it sound
    const { clips, report } = await build(
      "> Sam: That is how the whole thing works\n\n> Pat: Exactly right\n\n> Pat: And then it was done\n",
      [say("sam", 10, "that is how the whole thing works"), say("pat", 14, "and then it was done")],
      say("pat", 13, "exactly right"),
    );
    expect(report[1].path).toBe("gap-bridge");
    expect(clips.map((c) => c.plays).join(" / ")).toBe("that is how the whole thing works exactly right and then it was done");
  });
});
