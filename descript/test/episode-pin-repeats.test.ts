/**
 * `descript pins` without the network: which lines of a draft get a `{@t}`, and what becomes of one
 * that names no take. On a part of episode 125, whose tape says "the very first time I talked to him"
 * twice in four seconds, and "and I was like," at two places an hour apart.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { pinsReport } from "../cli/pin-repeats.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { pinRepeats } from "../lib/episode/pin-repeats.js";
import { readTape, type Tape } from "../lib/episode/tape.js";
import { episode125 } from "./episode-walk-harness.js";

const NEAR = "> Gwyn: the very first time I talked to him"; // 1209.5 and 1212.85
const FAR = "> Gwyn: and I was like,"; // 1226.13 and 4265.64
const BEFORE = "> Gwyn: he said to me"; // plays up to 1200

describe("a line said again right after itself", () => {
  let tape: Tape;
  beforeAll(async () => {
    const { doc, sources } = await episode125();
    tape = readTape(resolveProject(doc), sources);
  });
  const run = async (...lines: string[]) => {
    const done = await pinRepeats(tape, lines.join("\n\n") + "\n");
    expect((await pinRepeats(tape, done.draft)).draft, "a second run").toBe(done.draft);
    return { ...done, lines: done.draft.trimEnd().split("\n\n") };
  };

  it("gets the last take of the run, and is listed with every take; a line said again an hour later gets none", async () => {
    const { lines, pins, stale } = await run(BEFORE, NEAR, FAR);
    expect(lines).toEqual([BEFORE, `${NEAR} {@1212.85}`, FAR]);
    expect(stale).toEqual([]);
    expect(pinsReport({ pins, stale })).toEqual([`  line 3: {@1212.85} "the very first time I talked to him" (said at 20:09.51, 20:12.85)`]);
  });

  it("gets it when the line before runs into the first take and the next line is long after the last", async () => {
    const twice = "Gwendolyn gets her up to speed. She tells her about the poster, about cadence,"; // 2454.3 and 2461.5
    const help = "How can I help?"; // plays up to 2453.0
    expect((await run(help, twice, "> Gwyn: You get one shot.")).lines[1]).toBe(`${twice} {@2461.54}`);
  });

  it("gets it when it is the first line, too: both its places are one run", async () => {
    expect((await run(NEAR)).lines).toEqual([`${NEAR} {@1212.85}`]);
  });

  it("gets none when the draft says it twice as well, when it has one already, or when it has under three words", async () => {
    for (const lines of [[BEFORE, NEAR, NEAR], [BEFORE, `${NEAR} {@1209.5}`], [BEFORE, "> Gwyn: the very"]]) expect((await run(...lines)).lines).toEqual(lines);
  });

  it("a {@t} that names no take is chosen anew by the same rule, and said", async () => {
    const { lines, pins, stale } = await run(BEFORE, `${NEAR} {@600}`);
    expect([lines, pins]).toEqual([[BEFORE, `${NEAR} {@1212.85}`], []]);
    expect(stale).toEqual([{ line: 3, text: "the very first time I talked to him", was: 600, now: { pin: expect.closeTo(1212.85, 1) } }]);
  });

  it("one on a line that needs none is taken off; one on a line that fits two places far apart is left for a person", async () => {
    expect((await run(`${BEFORE} {@3000}`)).lines[0]).toBe(BEFORE);
    const { lines, stale } = await run(`${FAR} {@3000}`);
    expect(lines).toEqual([`${FAR} {@3000}`]);
    expect(pinsReport({ pins: [], stale })).toEqual([expect.stringMatching(/line 1: \{@3000\} is near no take .*left as it is, choose one: fits more than one place \(20:26\.\d+, 71:05\.\d+\)/)]);
  });
});
