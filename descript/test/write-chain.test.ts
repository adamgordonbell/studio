/** write-chain.test.ts — who may change the FST server's document, and when (lib/fst/write-chain.ts). */
import { describe, it, expect } from "vitest";
import { swapDocument, WriteChain } from "../lib/fst/write-chain.js";

/** A server cut down to its line of writes, its line of saves and one document on the backend. */
function server() {
  const chain = new WriteChain();
  let saves: Promise<unknown> = Promise.resolve();
  const backend: string[] = [];
  let doc: string[] = [];
  const gates: Record<string, () => void> = {};
  const gate = (name: string) => new Promise<void>((r) => (gates[name] = r));
  /** A write: applied to the open document in its turn, saved behind it when `<edit> saved` opens. */
  const write = async (edit: string) => {
    const turn = chain.enter();
    await turn.ready;
    doc.push(edit);
    const saved = gate(`${edit} saved`);
    saves = saves.then(() => saved).then(() => backend.push(edit));
    turn.leave();
  };
  const reload = () =>
    swapDocument(chain, () => saves, async () => {
      const fetched = [...backend];
      await gate("fetched");
      doc = fetched;
    });
  return { write, reload, open: (name: string) => gates[name](), doc: () => doc, backend, settle: () => new Promise((r) => setImmediate(r)) };
}

describe("replacing the document while writes arrive", () => {
  it("an edit that arrives while the reload waits for an earlier save is not lost from the page", async () => {
    const s = server();
    await s.write("a");
    const reloaded = s.reload(); // waits: a is not saved yet
    void s.write("b");
    s.open("a saved");
    await s.settle();
    s.open("fetched"); // the document as saved: a, not b
    await reloaded;
    await s.settle();
    s.open("b saved");
    await s.settle();
    expect(s.backend).toEqual(["a", "b"]);
    expect(s.doc()).toEqual(["a", "b"]);
  });

  it("nor is one that arrives while the document is being fetched", async () => {
    const s = server();
    const reloaded = s.reload();
    await s.settle();
    void s.write("b");
    await s.settle();
    s.open("fetched");
    await reloaded;
    await s.settle();
    expect(s.doc()).toEqual(["b"]);
  });

  it("a load that fails lets the writes behind it through, on the document that is still open", async () => {
    const chain = new WriteChain();
    await expect(swapDocument(chain, () => Promise.reject(new Error("save failed")), () => Promise.reject(new Error("no network")))).rejects.toThrow("no network");
    const turn = chain.enter();
    await turn.ready;
    turn.leave();
    await chain.tail;
  });
});
