/**
 * The edits `descript live-walk` makes of a finished composition, tried on episode 125 in memory: what
 * apply prints of each is read by the walk's own readers, and gives what its stages assert.
 */
import { beforeAll, expect, it } from "vitest";
import { headingLines, planLine, unplacedLines } from "../cli/comp-roundtrip.js";
import { inStep } from "../lib/episode/comp-plays.js";
import {
  addInterviewLine, addParagraph, appliedPlan, changePin, editHeadings, firstToEnd, headingChanges, offeredTakes, pinTake, removeEnds,
  restoreEnds, saidAgain, type AppliedPlan,
} from "../lib/episode/live-walk.js";
import { apply, build, episode125, planOf, pull, type Episode } from "./episode-walk-harness.js";

let ep: Episode;
beforeAll(async () => { ep = await build(await episode125()); });

const applied = async (draft: string) => {
  const { after, plan, result } = await apply({ ...ep, draft });
  const out = [planLine(plan.plan, result), ...headingLines(result.headings)].join("\n");
  return { after, plan: appliedPlan(`${out}\n`), headings: headingChanges(`${out}\n`), step: await pull(after) };
};
/** Applied, and in step, with no clip moved. */
const goesIn = async (draft: string, plan: Partial<AppliedPlan>) => {
  const r = await applied(draft);
  expect(r.plan).toMatchObject({ moves: 0, ...plan });
  expect([inStep(r.step), r.step.draft === draft]).toEqual([true, true]);
  return r;
};
const refused = async (draft: string) => offeredTakes(`${unplacedLines((await planOf({ ...ep, draft })).asPush.unplaced).join("\n")}\n`);

it("the ends of the narration, out and in", async () => {
  const cut = removeEnds(ep.draft);
  const { after } = await goesIn(cut.draft, { removed: 2, created: 0 });
  const whole = ep;
  ep = after;
  await goesIn(restoreEnds(cut.draft, cut), { removed: 0, created: 2 });
  ep = whole;
});

it("three headings", async () => {
  const { draft, reworded, added, removed } = editHeadings(ep.draft);
  const { headings } = await goesIn(draft, { deleted: 0, created: 0 });
  expect(headings).toEqual([
    expect.stringContaining(`"${reworded.to}" (line `), expect.stringContaining(`"${added.text}" (line `), expect.stringContaining(`"${removed}" is in the composition only`),
  ]);
});

it("a paragraph the narration says twice: refused with its takes, and the last goes in", async () => {
  const found = saidAgain(ep.sources.narration?.transcript ?? "", ep.draft, { least: 6, most: 20 });
  const { draft, line } = addParagraph(ep.draft, found?.words ?? "");
  const { offers, others } = await refused(draft);
  expect([offers.map((o) => [o.line, o.takes.length]), others]).toEqual([[[line, found?.times]], []]);
  await goesIn(pinTake(draft, line, offers[0].takes.at(-1) ?? NaN), { created: 1 });
});

it("an interview line said twice, near neither line around it: refused with its places, and it goes to the one pinned, then to the other", async () => {
  const found = saidAgain(ep.sources.interviews[0].transcript, ep.draft, { least: 3, most: 8 });
  const { draft, line } = addInterviewLine(ep.draft, found?.speaker ?? "", found?.words ?? "");
  const { offers, others } = await refused(draft);
  expect([offers.map((o) => [o.line, o.takes.length]), others]).toEqual([[[line, found?.times]], []]);
  const [first, last] = [offers[0].takes[0], offers[0].takes.at(-1) ?? NaN];
  const was = ep;
  const pinned = pinTake(draft, line, first);
  ep = (await goesIn(pinned, { created: 1 })).after;
  await goesIn(changePin(pinned, line, last), { removed: 1, created: 1 });
  ep = was;
});

it("the first interview line at the end is in step, whatever it took to move it", async () => {
  const { step, plan } = await applied(firstToEnd(ep.draft).draft);
  expect(plan).toBeDefined();
  expect(inStep(step)).toBe(true);
});
