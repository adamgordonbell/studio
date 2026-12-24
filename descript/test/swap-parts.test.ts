/** A change held as its parts (lib/store/swap-parts.ts): made and taken back to the byte, and refused where the
 *  document has moved on. */
import { describe, expect, it } from "vitest";
import { resolveProject } from "../lib/resolve-project.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { partsBetween, swapped } from "../lib/store/swap-parts.js";
import type { DescriptDocument } from "../lib/types.js";
import { clipsOf, compOf, FIXTURES } from "./edit-table-fixtures.js";
import { DAMAGE, whole } from "./gate-damage.js";

const bytes = (d: DescriptDocument) => JSON.stringify(d);
const swap = (doc: DescriptDocument, parts: ReturnType<typeof partsBetween>, share: boolean) =>
  applyEdits(resolveProject(structuredClone(doc)), [{ type: "swapParts", parts }], { share }).doc;

const PAIRS: Record<string, DescriptDocument> = {
  ...Object.fromEntries(Object.entries(DAMAGE).map(([name, d]) => [name, d.make()])),
  "a clip fewer, a key fewer and keys in another order": (() => {
    const d = whole();
    clipsOf(d).splice(1, 1);
    const { id, name, ...rest } = compOf(d);
    delete (rest as { storyboardCues?: unknown }).storyboardCues;
    d.compositions[0] = { name, ...rest, id } as never;
    return d;
  })(),
  "another document": FIXTURES.pinned(),
};

describe.each(Object.entries(PAIRS))("%s", (_, other) => {
  it.each([true, false])("is made and taken back to the byte (share: %s)", (share) => {
    const was = resolveProject(whole()).doc, now = resolveProject(structuredClone(other)).doc;
    const parts = JSON.parse(JSON.stringify(partsBetween(was, now))) as ReturnType<typeof partsBetween>;
    expect(bytes(swap(was, parts, share))).toBe(bytes(now));
    expect(bytes(swap(now, swapped(parts), share))).toBe(bytes(was));
    expect(swapped(swapped(parts))).toEqual(parts);
  });
});

it("is refused where the part has changed since", () => {
  const was = whole(), now = DAMAGE["a composition's clip that says another word"].make();
  const parts = partsBetween(was, now);
  clipsOf(was)[0].text.string = "Something else.\n";
  expect(() => swap(was, parts, true)).toThrow(/changed since: .*cut-1/);
  const gone = whole();
  clipsOf(gone).shift();
  expect(() => swap(gone, parts, true)).toThrow(/changed since/);
});
