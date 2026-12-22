/**
 * What importing a project refuses before it posts anything (`checkImport`, lib/transport/projects.ts).
 * A clone with two extra words in one composition clip once passed as "Validation OK", and the app
 * then called the document corrupt. No network here: only the check is run, not the import.
 */
import { describe, it, expect, vi } from "vitest";
import { backupDoc } from "./fixture-docs.js";
import { CASES, caseDoc, copyDoc } from "./app-validate-cases.js";
import { WHOLE } from "./ui-edit-slice.js";
import { checkImport } from "../lib/transport/projects.js";
import { generateCommits } from "../lib/transport/split-doc-for-commits.js";
import type { DescriptDocument } from "../lib/types.js";

vi.mock("../lib/transport/transport.js", () => ({})); // nothing to call out with

const base = caseDoc();
/** The import check on the cases' document with one case's change. */
async function check(name: string) {
  const doc = copyDoc(await base);
  CASES.find((c) => c.name === name)!.change(doc);
  return checkImport(generateCommits(doc));
}

describe("checkImport", () => {
  // the larger episodes in the exactness tier; app-validate.test.ts has our validator accept them here
  it.each([...(WHOLE ? ["112/112.debackup", "116/116.debackup"] : []), "120/120-simple.debackup", "120/120-full.debackup"])("accepts %s", async (rel) => {
    expect(checkImport(generateCommits(await backupDoc(rel))).errors).toEqual([]);
  });

  it.each(["punctuation, case and line breaks only"])("accepts a document with changed %s", async (name) => {
    expect((await check(name)).errors).toEqual([]);
  });

  it.each([
    "an extra word in a composition clip",
    "a missing word",
    "a wrong word",
    "an extra word in a struck clip",
    "an extra word in a transcript",
    "an extra word in a pinned layer",
  ])("refuses %s", async (name) => {
    expect((await check(name)).errors).toEqual(expect.arrayContaining([expect.stringMatching(/^Document has corrupt text\/audio alignment data: .* tau /)]));
  });

  it("lists a few of many bad clips and counts the rest", async () => {
    const doc: DescriptDocument = copyDoc(await base);
    for (const t of doc.compositions.find((c) => c.name === "draft1")!.timeline.superTau.taus) t.text = { ...t.text, string: "nothing like it" };
    const { errors } = checkImport(generateCommits(doc));
    expect(errors.length).toBeLessThan(15);
    expect(errors.at(-1)).toMatch(/^and \d+ more clips whose text/);
  });

  it("warns of anything else the app would reject", async () => {
    const { errors, warnings } = await check("a marker id used twice");
    expect(errors).toEqual([]);
    expect(warnings).toContainEqual(expect.stringMatching(/^the app would reject this: Multiple marker objects/));
  });
});
