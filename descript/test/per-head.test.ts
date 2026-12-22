/** What is worked out from the open document answers for that document alone (lib/fst/per-head.ts). */
import { describe, expect, it } from "vitest";
import { PerHead } from "../lib/fst/per-head.js";

/** A head, and a job on it that ends when told. */
function setup() {
  const at = { doc: { name: "a" } };
  const runs: { doc: string; end: (value?: string) => void; fail: () => void }[] = [];
  const v = new PerHead<{ name: string }, string, string>(
    () => at.doc,
    () => at.doc.name,
    ({ doc }) => new Promise((done, failed) => runs.push({ doc: doc.name, end: (value = `of ${doc.name}`) => done(value), fail: () => failed(new Error("no audio")) })),
  );
  const turn = () => new Promise((r) => setImmediate(r));
  return { at, runs, v, turn, edit: (name: string) => (at.doc = { name }) };
}

describe("PerHead", () => {
  it("is made once for a head, whoever asks", async () => {
    const { v, runs, turn } = setup();
    const both = Promise.all([v.latest(), v.latest()]);
    await turn();
    runs[0].end();
    expect(await both).toEqual(["of a", "of a"]);
    expect([await v.latest(), v.cached, runs.length]).toEqual(["of a", "of a", 1]);
  });

  it("an edit while it is made: the answer is the new head's, and the old one is not kept", async () => {
    const { v, runs, turn, edit } = setup();
    const asked = v.latest();
    await turn();
    edit("b");
    expect(v.cached).toBeNull();
    runs[0].end();
    await turn();
    expect([runs[1].doc, v.cached]).toEqual(["b", null]);
    runs[1].end();
    expect([await asked, v.cached]).toEqual(["of b", "of b"]);
  });

  it("asked about one document, answers for that one even if the head has left it", async () => {
    const { v, at, runs, turn, edit } = setup();
    const of = v.of({ doc: at.doc, project: "a" });
    await turn();
    edit("b");
    runs[0].end();
    expect([await of, v.cached]).toEqual(["of a", null]);
  });

  it("two documents are not worked on at once", async () => {
    const { v, at, runs, turn, edit } = setup();
    const first = v.of({ doc: at.doc, project: "a" });
    const second = v.of({ doc: edit("b"), project: "b" });
    await turn();
    expect(runs.map((r) => r.doc)).toEqual(["a"]);
    runs[0].fail();
    await expect(first).rejects.toThrow("no audio");
    await turn();
    runs[1].end();
    expect(await second).toBe("of b");
  });

  it("a run that fails is tried again when next asked", async () => {
    const { v, runs, turn } = setup();
    const failed = v.latest();
    await turn();
    runs[0].fail();
    await expect(failed).rejects.toThrow("no audio");
    const again = v.latest();
    await turn();
    runs[1].end();
    expect(await again).toBe("of a");
  });
});
