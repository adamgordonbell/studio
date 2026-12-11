/** The id local state is filed under follows the id a document was opened by, through edits. */
import { describe, expect, it } from "vitest";
import { noteOpenedAs, inheritOpenedAs, localProjectId } from "../lib/project-local-id.js";
import type { DescriptDocument } from "../lib/types.js";

const doc = (projectId: string) => ({ projectId }) as unknown as DescriptDocument;

describe("localProjectId", () => {
  it("is the document's own id when nothing was recorded", () => {
    expect(localProjectId(doc("src"))).toBe("src");
  });
  it("is the id the document was opened by — a clone's document carries its source's id", () => {
    const d = doc("src");
    noteOpenedAs(d, "clone");
    expect(localProjectId(d)).toBe("clone");
  });
  it("carries to a document derived from it", () => {
    const a = doc("src");
    const b = doc("src");
    noteOpenedAs(a, "clone");
    inheritOpenedAs(a, b);
    expect(localProjectId(b)).toBe("clone");
    expect(localProjectId(doc("src"))).toBe("src");
  });
});
