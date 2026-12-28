/** episode-tape.test.ts — the tape's words are the text's, as `sync` writes them, where the timed words beside them are written otherwise. */
import { expect, it } from "vitest";
import { sourceMarkdown } from "../lib/episode/sequence-markdown.js";
import { oneSource } from "../lib/episode/sources.js";
import { readTape } from "../lib/episode/tape.js";
import { resolveProject } from "../lib/doc-helpers.js";
import type { DescriptDocument } from "../lib/types.js";
import { FIXTURES } from "./edit-table-fixtures.js";

it("a word that lost its hyphen in the timings is the two words the transcript has", () => {
  // the text says bravo-charlie where the timings have one word, bravocharlie
  const doc = FIXTURES.plain(), project = resolveProject(doc), [seq] = project.sequences, w = seq.formattedWords[1];
  Object.assign(w, { bare: "wellknown", formatted: "well-known" });
  const [before, after] = [seq.formattedWords[0].formatted, seq.formattedWords[2].formatted], transcript = sourceMarkdown(structuredClone(doc) as DescriptDocument, oneSource("")[0]).replace(/bravo/i, "well-known");
  const tape = readTape(project, [{ ...oneSource(transcript)[0] }]);
  expect(tape.toks.slice(0, 4).map((t) => t.norm)).toEqual([before, "well", "known", after].map((x) => x.toLowerCase().replace(/\W/g, "")));
  expect(tape.toks[1].t0).toBe(w.startTime);
});
