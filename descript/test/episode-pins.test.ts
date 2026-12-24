/**
 * A line means one place on the tape, whichever recording it is cut from: the interview's side of it
 * (the narration's is in episode-sources and episode-apply-narration). Gwyn says each of these twice.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { compositionRow, pullNotes } from "../cli/check-rows.js";
import { draftModel } from "../lib/build/draft-model.js";
import { pieceOf } from "../lib/clip-piece.js";
import { asRef } from "../lib/clock-types.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { alignDraft } from "../lib/episode/comp-to-draft.js";
import { inStep } from "../lib/episode/comp-plays.js";
import { tapePlayed } from "../lib/episode/plays.js";
import { draftReader } from "../lib/episode/sources.js";
import { placeDraft } from "../lib/episode/sync-text.js";
import { readTape } from "../lib/episode/tape.js";
import { didOf } from "../lib/fst/did.js";
import { wordKeys } from "../lib/word-key.js";
import { apply, build, clipSaying, episode125, labelledSources, expectInStep, expectOthersSame, planOf, editClips, editMarkers, pull, retime, saidAt, tausOf, type Episode } from "./episode-walk-harness.js";

const NEAR = { words: "the very first time I talked to him", at: [1209.5, 1212.85] }; // twice in four seconds
const FAR = { words: "and I was like,", at: [1226.13, 4265.64] };
const KEVIN = "> Gwyn: Uh, his name was Kevin"; // plays 841
const EACH_WEEK = "> Gwyn: So each week he starts"; // plays 888

/** The draft with a line put in after the block that starts with `after`. */
const withLine = (ep: Episode, after: string, line: string): Episode => {
  const blocks = ep.draft.split("\n\n");
  const i = blocks.findIndex((b) => b.startsWith(after));
  if (i < 0) throw new Error(`no line: ${after}`);
  blocks.splice(i + 1, 0, line);
  return { ...ep, draft: blocks.join("\n\n") };
};
const playedFrom = (ep: Episode, words: string): number => clipSaying(ep.doc, words).audioSegment?.offset ?? NaN;
const dragged = (ep: Episode, words: string, to: number, sequence = 0): Episode => {
  const doc = structuredClone(ep.doc);
  retime(doc, resolveProject(structuredClone(doc)).sequences[sequence], words, to);
  return { ...ep, doc };
};
const followed = async (ep: Episode): Promise<Episode> => ({ ...ep, draft: (await pull(ep)).draft });

/** Where each pinned line's first word plays in the composition, tape seconds. */
function pinnedAt(ep: Episode): [string, number][] {
  const project = resolveProject(structuredClone(ep.doc));
  const tape = readTape(project, ep.sources);
  const placed = placeDraft(tape, ep.draft, draftReader(ep.sources));
  const { said } = alignDraft(tape, placed, tapePlayed(project, tausOf(ep.doc), tape));
  return [...placed.perLine.values()].filter((l) => l.model.anchor).map((l) => {
    const tok = said.find((d) => d.piece === l.pieces[0])?.tok ?? -1;
    return [l.pieces[0].text, tape.toks[tok]?.t0 ?? NaN];
  });
}
/** Where each time the composition plays `words` starts on the tape. */
function playsAt(ep: Episode, words: string): string[] {
  const project = resolveProject(structuredClone(ep.doc));
  const tape = readTape(project, ep.sources), played = tapePlayed(project, tausOf(ep.doc), tape), want = wordKeys(words);
  return played.flatMap((_, i) => (want.every((n, k) => played[i + k] !== undefined && tape.toks[played[i + k]].norm === n) ? [tape.toks[played[i]].t0.toFixed(2)] : []));
}
/** A build of the draft plays every pinned line from where the composition does. */
const expectPinsBuild = async (ep: Episode): Promise<void> => expect(pinnedAt(await build(ep))).toEqual(pinnedAt(ep));

describe("an interview line whose words are said twice", () => {
  let start: Episode;
  beforeAll(async () => { start = await build(await episode125()); });

  /** An interview clip saying `words`, put in after `after` and in step, played from `at`. */
  const playing = async (words: string, at: number, after = KEVIN) => {
    const { after: ep } = await apply(withLine(start, after, `> Gwyn: ${words} {@${at}}`));
    expect(playedFrom(ep, words)).toBeCloseTo(at, 0);
    await expectInStep(ep);
    return ep;
  };

  it.each([NEAR, FAR])("$words: a clip dragged from one place to the other fails check; the pull changes its pin and nothing else, and a build plays it there", async ({ words, at: [one, other] }) => {
    const ep = await playing(words, one);
    const moved = dragged(ep, words, other);
    const p = await pull(moved);
    expect(p.pins).toEqual([{ line: p.changes[0].line, at: expect.closeTo(other, 1), after: p.changes[0].after }]);
    expect(p.changes).toHaveLength(1);
    const row = compositionRow({ at: { episode: "e", projectId: "p", comp: "draft6", draft: "draft6.md" }, draft: "draft6.md", inProject: ["draft6"], missing: [], fix: "", pull: p });
    expect([row.verdict, row.lines.join("\n")]).toEqual(["fail", expect.stringContaining(`{@${other}}`)]);
    expect(p.draft.replace(/ \{@[\d.]+\}/g, "")).toBe(ep.draft.replace(/ \{@[\d.]+\}/g, ""));
    const after = { ...moved, draft: p.draft };
    await expectInStep(after);
    await expectPinsBuild(after);
  });

  it("a clip that came in with no pin gets one; a line said once never does", async () => {
    const ep = await playing(FAR.words, FAR.at[1]);
    const bare = { ...ep, draft: ep.draft.replace(` {@${FAR.at[1]}}`, "") };
    const p = await pull(bare);
    expect(inStep(p)).toBe(false);
    expect(p.draft).toBe(ep.draft);
    const quotes = draftModel(p.draft).lines.filter((l) => l.kind === "quote");
    expect(quotes.filter((l) => l.anchor)).toHaveLength(1);
    expect(quotes.length).toBeGreaterThan(15);
  });

  it("a pin that is right stays as it was written, however loose", async () => {
    const ep = await playing(FAR.words, FAR.at[1]);
    await expectInStep({ ...ep, draft: ep.draft.replace(`{@${FAR.at[1]}}`, "{@1:11:00}") });
  });

  it("the place the line means by itself needs no pin: of two takes in a row, the last", async () => {
    const [first, second] = NEAR.at;
    const before = "> Gwyn: he said to me"; // plays up to 1200
    const ep = await playing(NEAR.words, second, '> Gwyn: He said, "Because I');
    expect(ep.draft).toContain(before);
    const bare = { ...ep, draft: ep.draft.replace(` {@${second}}`, "") };
    await expectInStep(bare);
    expect((await followed(dragged(bare, NEAR.words, first))).draft).toContain(`${NEAR.words} {@1209.51}`);
  });

  it("a pin changed in the draft: apply moves that clip there and touches no other", async () => {
    const [one, other] = FAR.at;
    const ep = await playing(FAR.words, one);
    const edited = { ...ep, draft: ep.draft.replace(`{@${one}}`, `{@${other}}`) };
    expect(inStep(await pull(edited))).toBe(false);
    const { after, plan } = await apply(edited);
    expect(plan.asPush.retakes).toMatchObject([{ words: FAR.words.split(" "), at: expect.closeTo(other, 1) }]);
    expect(plan.asPush.restores).toEqual([]);
    expect(playedFrom(after, FAR.words)).toBeCloseTo(other, 0);
    expectOthersSame(ep.doc, after.doc, new Set([clipSaying(ep.doc, FAR.words).id]));
    await expectInStep(after);
    await expectPinsBuild(after);
  });

  it("a new line with no pin goes in at the place closest to the lines around it, and a pull has nothing to pin", async () => {
    const ep = withLine(start, "> Gwyn: he said to me", `> Gwyn: ${FAR.words}`); // 1200: 26 s before the one, 51 minutes before the other
    const { after, plan } = await apply(ep);
    expect(plan.asPush.restores).toHaveLength(1); // asked about: it may be a cut made by ear
    expect(playedFrom(after, FAR.words)).toBeCloseTo(FAR.at[0], 0);
    await expectInStep(after); // the pull is the draft as it is
  });

  it("a new line with no pin that is within a minute of neither place goes to the nearest, and both are named", async () => {
    const { asPush, guessed } = await planOf(withLine(start, EACH_WEEK, `> Gwyn: ${FAR.words}`));
    expect([asPush.unplaced, guessed]).toMatchObject([[], [{ text: FAR.words, at: expect.closeTo(FAR.at[0], 0), others: [expect.closeTo(FAR.at[1], 0)] }]]);
  });

  it("a new line with a pin goes in there, and is listed as not played, like any other line", async () => {
    const { asPush } = await planOf(withLine(start, EACH_WEEK, `> Gwyn: ${FAR.words} {@${FAR.at[1]}}`));
    expect(asPush).toMatchObject({ added: [{ words: FAR.words.split(" ") }], unplaced: [], restores: [{ sp: "Gwyn", words: FAR.words.split(" ") }] });
    expect(asPush.markdown).toContain(`> Gwyn: ${FAR.words} {@4265.6`);
  });

  it("a new line whose pin is near neither place goes to the one nearest it, and both are named", async () => {
    const { asPush, guessed } = await planOf(withLine(start, EACH_WEEK, `> Gwyn: ${FAR.words} {@3000}`));
    expect([asPush.unplaced, guessed]).toMatchObject([[], [{ text: FAR.words, at: expect.closeTo(FAR.at[1], 0), others: [expect.closeTo(FAR.at[0], 0)] }]]);
  });

  it.each([["on to the later", 0, 1], ["back to the earlier", 1, 0]])("a line whose clip was cut in two, %s of the places its end is said: two lines under its label, the second pinned", async (_, one, other) => {
    const words = "I woke up, I worked all day"; // at 1022 and, right after, at 1024
    const seq = resolveProject(structuredClone(start.doc)).sequences[0];
    const at = [1022, 1024.2];
    const ep = await playing(words, at[one]);
    const [head, headEnd] = saidAt(seq, "I woke up", at[one]);
    const [tail, tailEnd] = saidAt(seq, "I worked all day", at[other] + 0.6);
    const cut = editClips(ep, () => {
      const { id, audioSegment: a } = clipSaying(ep.doc, words);
      if (!a) throw new Error("no audio");
      return [{ type: "replaceTau", tauId: id, newTaus: [[head, headEnd], [tail, tailEnd]].map(([s, e]) => pieceOf(a, asRef(s - 0.02), e - s + 0.04)) }];
    });
    const after = await followed(cut);
    expect(after.draft).toMatch(/\n\n> Gwyn: I woke up,(?: \{@[\d.]+\})?\n\n> Gwyn: I worked all day \{@[\d.]+\}\n\n/);
    await expectInStep(after);
    await expectPinsBuild(after);
  });

  /** What the edits of an apply say of each clip they are about; a new clip's place is not one. */
  const told = async (ep: Episode) => {
    const { after, result } = await apply(ep);
    await expectInStep(after);
    const writes = result.steps.map(({ pre, edits }, i) => ({ pre, edits, after: result.steps[i + 1]?.pre ?? result.project }));
    const was = tausOf(ep.doc).map((t) => t.id);
    expectOthersSame(ep.doc, after.doc, new Set(result.removed));
    expect(result.moves).toBe(0);
    return { after, was, result, clips: writes.flatMap((w) => didOf(w).heard.flatMap((h) => h.clips ?? [])).map((c) => c.what), at: tausOf(after.doc).findIndex((t) => t.id === result.created[0]) };
  };
  it.each([[FAR.at[0], FAR.at[1]], [FAR.at[1], FAR.at[0]]])("a line near the end pinned from %d to %d: the edits are of the clip that goes and the one that comes, and no other", async (from, to) => {
    const ep = await playing(FAR.words, from, "I still think computers");
    const gone = clipSaying(ep.doc, FAR.words).id;
    const { was, result, clips, at } = await told({ ...ep, draft: ep.draft.replace(`{@${from}}`, `{@${to}}`) });
    expect([result.removed, clips, at]).toEqual([[gone], ["gone", "new"], was.indexOf(gone)]);
  });
  it.each([`> Gwyn: ${FAR.words} {@${FAR.at[0]}}`, "But yeah, I'm starting this new job at Temporal and I'm excited"])("a new line in front of all others is put in there, and no clip is moved: %s", async (line) => {
    const { after, clips, at } = await told(withLine(start, "# Intro", line));
    expect([clips, at]).toEqual([["new"], 0]);
    expect(after.draft).toContain(`# Intro\n\n${line}`);
  });

  // "I woke up, I worked all day" is said at 1022 and at 1024. A pin names where a line starts.
  describe.each([["earlier", 1022, "{@17:01.9}"], ["later", 1024.2, "{@1024.30}"]])("a marker inside the pinned line that plays the %s", (_, at, pin) => {
    const words = "I woke up, I worked all day";
    const marked = async () => {
      const played = await playing(words, at);
      const ep = { ...played, draft: played.draft.replace(`${words} {@${at}}`, `${words} ${pin}`) };
      await expectInStep(ep);
      const clip = clipSaying(ep.doc, words);
      return { ep, clip, after: editMarkers(ep, (ms) => [...ms, { text: "Half way", tauId: clip.id, location: clip.text.string.indexOf("I worked") }]) };
    };
    it("the pin stays with the first half as it is written; the second says its own place, and a build plays both there", async () => {
      const { ep, after } = await marked();
      const p = await followed(after);
      const halves = /> Gwyn: I woke up, (\{@\S+\})\n\n## Half way\n\n> Gwyn: I worked all day(?: \{@([\d.]+)\})?\n/.exec(p.draft);
      expect(halves?.[1]).toBe(pin);
      if (halves?.[2]) expect(Number(halves[2])).toBeCloseTo(at + 0.6, 0);
      expect(p.draft.replace(halves?.[0] ?? "", "")).toBe(ep.draft.replace(`> Gwyn: ${words} ${pin}\n`, ""));
      await expectInStep(p);
      const rebuilt = await build(p);
      for (const half of ["I woke up", "I worked all day"]) expect(playsAt(rebuilt, half)).toEqual(playsAt(p, half));
      await expectPinsBuild(p);
    });
    it("and when the clip was dragged as well, each half is pinned to where it plays now", async () => {
      const { after, clip } = await marked();
      const other = at === 1022 ? 1024.2 : 1022;
      const moved = dragged(after, words, other);
      expect(clipSaying(moved.doc, words).id).toBe(clip.id);
      const p = await followed(moved);
      expect(p.draft).toMatch(new RegExp(`I woke up, \\{@${Math.floor(other)}\\.\\d+\\}\\n\\n## Half way`));
      await expectInStep(p);
      await expectPinsBuild(p);
    });
  });

  it("the same in an episode with no narration named", async () => {
    const [one, other] = FAR.at;
    const ep = await playing(FAR.words, one);
    const only = { ...dragged(ep, FAR.words, other), sources: labelledSources(ep.sources) };
    const p = await pull(only);
    expect(p.draft).toBe(ep.draft.replace(`{@${one}}`, `{@${other}}`));
    expect(inStep(await pull({ ...only, draft: p.draft }))).toBe(true);
    expect(pullNotes(p, { episode: "e", projectId: "p", comp: "draft6", draft: "draft6.md" }).join("\n")).not.toMatch(/no \{@t\}/);
  });
});

it("a narration clip that is in the composition twice, its words said twice on the tape: one pull writes both pins", async () => {
  const ep = await build(await episode125());
  const words = "Gwyn gets it moved into a room, and they all do in-person updates"; // at 2397 and, right after, at 2402
  const { doc } = dragged(ep, words, 2402.7, 1);
  const clip = clipSaying(doc, words), a = clip.audioSegment;
  if (!a) throw new Error("no audio");
  const twice = editClips({ ...ep, doc }, () => [tausOf(doc)[0], tausOf(doc)[1]].map((t) => ({ type: "insertTaus", afterTauId: t.id, newTaus: [{ ...pieceOf(a, a.offset, a.duration), mediaRefId: a.mediaRefId }] })));
  const once = await followed(twice);
  const again = await pull(once);
  expect([again.draft === once.draft, inStep(again)]).toEqual([true, true]);
  await expectPinsBuild(once);
});
