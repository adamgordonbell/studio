/**
 * The join a pull makes between two pieces of a line: a space when the tape runs straight on from one to the
 * other, ` ... ` when a word of it is left out, whoever says it. A join the draft has is left as written.
 * On episode 125, with a paragraph break put into what Gwyn says, and a word of hers given to Adam.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { resolveProject } from "../lib/doc-helpers.js";
import { sourceMarkdown } from "../lib/episode/sequence-markdown.js";
import type { DescriptDocument } from "../lib/types.js";
import { build, episode125, expectInStep, heard, pull, saidAt, speech, type Episode } from "./episode-walk-harness.js";

const FIRST = "There was no problem with Workday."; // a paragraph break after it
const NEXT = "There was a problem with me."; // then "Uh,", which is Adam's here
const LAST = "and the problem with me was,";
const draftOf = (...lines: string[]) => lines.map((l) => `> Gwyn: ${l}`).join("\n\n") + "\n";

let episode: Episode;
beforeAll(async () => {
  const e = await episode125(), seq = resolveProject(structuredClone(e.doc)).sequences[0];
  const adam = e.doc.voices?.find((v) => v.name === "Adam")?.id, uh = saidAt(seq, `Uh, ${LAST}`, 0)[0];
  const doc = JSON.parse(JSON.stringify(e.doc), (_, x: unknown) => {
    if (typeof x === "string") return x.replace(`${FIRST} ${NEXT}`, `${FIRST}\n${NEXT}`);
    const w = x as { word?: string; startTime?: number; speaker?: object } | null;
    return w && typeof w === "object" && w.word !== undefined && w.startTime === uh ? { ...w, speaker: { ...w.speaker, speakerId: adam } } : x;
  }) as DescriptDocument;
  const source = { sequence: "Adam and Gwyn" };
  episode = { ...e, doc, sources: [{ ...source, transcript: sourceMarkdown(structuredClone(doc), source) }], draft: "" };
});

/** A composition that plays `plays`, pulled into `draft`; the draft after, which is in step and stays as it is. */
async function pulled(plays: string[], draft: string): Promise<string> {
  const ep = { ...(await build({ ...episode, draft: draftOf(...plays) })), draft };
  expect(heard(ep.doc)).toEqual(speech(draftOf(...plays)));
  const p = await pull(ep), after = { ...ep, draft: p.draft };
  await expectInStep(after);
  for (const l of p.changes.flatMap((c) => c.after)) expect(p.draft).toContain(l);
  return p.draft;
}

describe("the join a pull makes", () => {
  it("the fixture: a paragraph break after one sentence, a word of Adam's after the next", () => {
    expect(episode.sources[0].transcript).toContain(`${FIRST}\n\n> Gwyn: ${NEXT}\n\n> Adam: Uh,\n\n> Gwyn: ${LAST}`);
  });
  it("the next words on the tape, past a paragraph break: a space", async () => {
    expect(await pulled([FIRST, NEXT], draftOf(FIRST))).toBe(draftOf(`${FIRST} ${NEXT}`));
  });
  it("the same into an empty draft", async () => {
    expect(await pulled([FIRST, NEXT], "")).toBe(draftOf(`${FIRST} ${NEXT}`));
  });
  it("words of hers are left out between them: ' ... '", async () => {
    expect(await pulled([FIRST, "a problem with me."], draftOf(FIRST))).toBe(draftOf(`${FIRST} ... a problem with me.`));
  });
  it("only a word of his is left out: ' ... ', and without it a build would play the word", async () => {
    expect(await pulled([NEXT, LAST], draftOf(NEXT))).toBe(draftOf(`${NEXT} ... ${LAST}`));
    expect(heard((await build({ ...episode, draft: draftOf(`${NEXT} ${LAST}`) })).doc)).toEqual(speech(draftOf(`${NEXT} Uh, ${LAST}`)));
  });
  it("a join the draft has stays, though nothing is left out there; one made beside it is its own", async () => {
    const own = "There was no ... problem with Workday.";
    expect(await pulled([FIRST, NEXT], draftOf(own))).toBe(draftOf(`${own} ${NEXT}`));
    expect(await pulled([`${FIRST} ${NEXT}`], draftOf(`${FIRST} ... There was a problem`))).toBe(draftOf(`${FIRST} ... ${NEXT}`));
  });
  it("a line joined with a space keeps it when a pull changes the line again", async () => {
    expect(await pulled([FIRST, "There was a problem"], draftOf(`${FIRST} ${NEXT}`))).toBe(draftOf(`${FIRST} There was a problem`));
  });
});
