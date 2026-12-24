/**
 * A line of one or two words that are on the tape many times, with no `{@t}`: it is the one that runs
 * on from the line before it, or into the line after it, else the closest to either. The build puts it
 * there, `descript apply` brings it in from there, and `descript pull` has nothing to pin. With none
 * within a minute, it is the nearest however far, and every command says that it is a guess.
 * On a part of episode 125, where Gwyn says "right" at 10 places and "you know" at 11.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { resolveProject } from "../lib/doc-helpers.js";
import { pinRepeats } from "../lib/episode/pin-repeats.js";
import { readTape } from "../lib/episode/tape.js";
import { build, episode125, heard, pull, speech, tausOf, tryApply, type Episode } from "./episode-walk-harness.js";

const CAN = "> Gwyn: Well, I can do that"; // then "right" at 4268.3
const CULT = "> Gwyn: So this Cult of Done thing, I just went online,"; // right after it
const OKAY = "> Gwyn: Keep it up. And I said, Okay."; // 1205; the "right" after it is 17 s on, at 1222.8
const WORK = "> Gwyn: And when it arrived, I just showed up at work."; // 4280; no "right" for two minutes
const SCREW = "> Gwyn: Like, screw this guy,"; // then "you know" at 1030.1
const MONDAY = "> Gwyn: Monday, I do the same thing."; // right after it
const SHOT = "> Gwyn: You get one shot."; // 7836; nothing of either before it for an hour
const WEEK = "> Gwyn: So each week he starts telling me,"; // 891; "right" 16, 45 and 57 s on

interface Case { name: string; before: string; line: string; after: string; at: number; guess?: true }
const CASES: Case[] = [
  { name: "one word between two lines it was said between", before: CAN, line: "> Gwyn: Right?", after: CULT, at: 4268.3 },
  { name: "one word that runs on from the line before only", before: CAN, line: "> Gwyn: Right?", after: SHOT, at: 4268.3 },
  { name: "one word that runs into the line after only", before: OKAY, line: "> Gwyn: Right?", after: CULT, at: 4268.3 },
  { name: "one word that neither line is near", before: WORK, line: "> Gwyn: Right?", after: SHOT, at: 7847.8, guess: true },
  { name: "one word said three times in the minute after the line before: the closest", before: WEEK, line: "> Gwyn: Right?", after: SHOT, at: 907.4 },
  { name: "two words between two lines they were said between", before: SCREW, line: "> Gwyn: you know?", after: MONDAY, at: 1030.1 },
  { name: "two words that run on from the line before only", before: SCREW, line: "> Gwyn: you know?", after: SHOT, at: 1030.1 },
  { name: "two words that run into the line after only", before: OKAY, line: "> Gwyn: you know?", after: MONDAY, at: 1030.1 },
  { name: "two words that neither line is near", before: WORK, line: "> Gwyn: you know?", after: SHOT, at: 4429.6, guess: true },
];

const draftOf = (...lines: string[]) => lines.join("\n\n") + "\n";
/** The composition says the draft and nothing else, and plays the line from `at`. */
function expectPlays(ep: Episode, draft: string, at: number): void {
  expect(heard(ep.doc)).toEqual(speech(draft));
  const clips = tausOf(ep.doc).flatMap((t) => (t.audioSegment ? [t.audioSegment] : []));
  expect(clips.some((a) => a.offset < at + 0.1 && a.offset + a.duration > at + 0.1), `${at} plays: ${clips.map((a) => a.offset.toFixed(1)).join(", ")}`).toBe(true);
}

let episode: Episode;
beforeAll(async () => { episode = await episode125(); });

describe.each(CASES)("$name", ({ before, line, after, at, guess }) => {
  const draft = draftOf(before, line, after);
  const start = (d: string) => build({ ...episode, draft: d });

  it("build, pins and pull", async () => {
    const built = await start(draft);
    expectPlays(built, draft, at);
    const p = await pull(built);
    expect([p.pins, p.draft]).toEqual([[], draft]);
    expect(p.guessed).toMatchObject(guess ? [{ line: 3, at: expect.closeTo(at, 0), others: expect.arrayContaining([expect.any(Number)]) }] : []);
    if (guess) {
      // built with a `{@t}`, which is then taken off
      const pinned = await start(draftOf(before, `${line} {@907.4}`, after));
      expect((await pull({ ...pinned, draft })).pins.map((x) => x.line)).toEqual([3]);
    }
    const { pins, stale } = await pinRepeats(readTape(resolveProject(structuredClone(built.doc)), built.sources), draft);
    expect([pins, stale], "`descript pins` has nothing to add").toEqual([[], []]);
  });

  it("apply", async () => {
    const without = await start(draftOf(before, after));
    const done = await tryApply({ ...without, draft });
    if ("refused" in done) throw new Error(done.refused.join("\n"));
    expectPlays(done.after, draft, at);
    expect(done.plan.guessed.map((g) => g.line)).toEqual(guess ? [3] : []);
  });
});
