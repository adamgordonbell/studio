/**
 * The check every FST save waits for (cli/fst-save-check.ts), and which of the edits that wait
 * together is saved (lib/fst/save-batch.ts). The route from an edit to the undo and its message:
 * test/fst-server-api.test.ts.
 */
import { afterEach, describe, expect, it } from "vitest";
import { appProblems } from "../lib/app-validate.js";
import { saveGate } from "../lib/save-gate.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { buildFstEdits, type FstEdit } from "../lib/fst/edits.js";
import { deltaPlaces, refusalText, sortBatch } from "../lib/fst/save-batch.js";
import { diff } from "../lib/transport/fst-differ.js";
import type { DescriptDocument } from "../lib/types.js";
import { asTrackName, trackByName } from "../lib/id-types.js";
import { asSeq } from "../lib/clock-types.js";
import { CheckUnavailable, SaveCheck, startWorker, type CheckReply, type CheckRequest, type CheckWorker, type StartWorker } from "../cli/fst-save-check.js";
import { checker } from "../cli/fst-save-checker.js";
import { tierEdit } from "./ui-edit-slice.js";

const project = tierEdit();
const opened = project.doc;

/** `doc` with words added to its nth clip with text: the app refuses it. */
function wrongText(doc: DescriptDocument, nth = 0): { doc: DescriptDocument; id: string } {
  const out = structuredClone(doc);
  const clip = out.compositions[0].timeline.superTau.taus.filter((t) => /\w/.test(t.text.string))[nth];
  clip.text.string += " other words";
  return { doc: out, id: clip.id };
}

/** The worker's code on this thread. `lost`: how many of the requests, from the first, kill it. */
function inline(lost = 0): { start: StartWorker; starts: () => number; seen: CheckRequest[] } {
  let starts = 0;
  const seen: CheckRequest[] = [];
  const start: StartWorker = (on) => {
    starts++;
    const answer = checker();
    const worker: CheckWorker = {
      post: (m) => {
        const sent = structuredClone(m);
        seen.push(sent);
        if ("id" in m && lost > 0) {
          lost--;
          setTimeout(() => on.gone("it died"), 0);
          return;
        }
        const r: CheckReply | undefined = answer(sent);
        if (r) setTimeout(() => on.reply(r), 0);
      },
      stop: () => {},
    };
    return Promise.resolve(worker);
  };
  return { start, starts: () => starts, seen };
}

const open: SaveCheck[] = [];
const checkOn = async (start?: StartWorker, doc = opened, timeoutMs?: number): Promise<SaveCheck> => {
  const c = new SaveCheck(start, undefined, timeoutMs);
  open.push(c);
  await c.open(doc);
  return c;
};
afterEach(() => open.splice(0).forEach((c) => c.drop("the test is over")));

describe("SaveCheck", () => {
  it("in a real thread: passes an edit, names the clip whose text is wrong, and passes the next good document", async () => {
    const c = await checkOn(startWorker);
    expect(c.down).toBeNull();
    const edit: FstEdit = { op: "redact", clock: "seq", track: trackByName(asTrackName("adam")), s0: asSeq(5665), s1: asSeq(5665.4) };
    const edited = applyEdits(project, buildFstEdits(project, edit), { share: true }).doc;
    const ok = await c.check(edited);
    expect(ok.problems).toEqual([]);
    expect(ok.from).toBe(opened);
    expect(ok.delta).toEqual(diff(opened, edited));
    const bad = wrongText(edited);
    expect((await c.check(bad.doc)).problems.map((p) => p.id)).toEqual([bad.id]);
    expect((await c.check(edited)).problems).toEqual([]);
  });

  it("counts only problems the document did not have when it was opened", async () => {
    expect(appProblems(opened), "the fixture has problems of its own").not.toEqual([]);
    const before = wrongText(opened, 0);
    const c = await checkOn(inline().start, before.doc);
    expect((await c.check(before.doc)).problems).toEqual([]);
    const second = wrongText(before.doc, 1);
    expect((await c.check(second.doc)).problems.map((p) => p.id)).toEqual([second.id]);
    // another project: its problems are the known ones now
    await c.open(second.doc);
    expect((await c.check(second.doc)).problems).toEqual([]);
  });

  it("a third use of an id used twice before is a problem the edit made", async () => {
    const copies = (n: number) => {
      const doc = structuredClone(opened);
      const { taus } = doc.compositions[0].timeline.superTau;
      const clip = taus.find((t) => /\w/.test(t.text.string))!;
      clip.text.string += " other words";
      taus.push(...Array.from({ length: n - 1 }, () => structuredClone(clip)));
      return { doc, id: clip.id };
    };
    const c = await checkOn(inline().start, copies(2).doc);
    const made = async (n: number) => (await c.check(copies(n).doc)).problems.filter((p) => !p.old).map((p) => p.id);
    expect(await made(2)).toEqual([]);
    expect(await made(3)).toContain(copies(3).id);
  });

  it("sends the document once and then only what changed", async () => {
    const w = inline();
    const c = await checkOn(w.start);
    await c.check(wrongText(opened).doc);
    await c.check(opened);
    expect(w.seen.filter((m) => "doc" in m)).toHaveLength(1);
    expect(JSON.stringify(w.seen.slice(1)).length).toBeLessThan(5_000);
  });

  it("starts a worker that died again, and still knows the opened document's problems", async () => {
    const w = inline(1);
    const c = await checkOn(w.start);
    expect([w.starts(), c.down]).toEqual([2, null]);
    const bad = wrongText(opened);
    expect((await c.check(bad.doc)).problems.map((p) => p.id)).toEqual([bad.id]);
  });

  it("gives no verdict when the worker dies twice, and works again when a later try does", async () => {
    const w = inline(4);
    const c = await checkOn(w.start);
    expect(c.down).toBe("it died");
    await expect(c.check(opened)).rejects.toThrow(CheckUnavailable);
    await c.probe();
    expect(c.down).toBeNull();
  });

  it("gives no verdict when the worker does not answer", async () => {
    const c = await checkOn(() => Promise.resolve({ post: () => {}, stop: () => {} }), opened, 20);
    await expect(c.check(opened)).rejects.toThrow(/no answer in/);
  });
});

describe("sortBatch", () => {
  const run = async (docs: string[], bad: string[]) => {
    const asked: string[] = [];
    const r = await sortBatch(docs, (d) => {
      asked.push(d);
      return Promise.resolve({ problems: bad.includes(d) ? ["x"] : [] });
    });
    return { asked: asked.join(""), good: r.good?.at, bad: r.bad?.at };
  };
  it("checks the latest document alone when it passes, a bad one before it included", async () => {
    expect(await run(["a", "b", "c"], [])).toEqual({ asked: "c", good: 2, bad: undefined });
    expect(await run(["a", "b", "c"], ["b"])).toEqual({ asked: "c", good: 2, bad: undefined });
  });
  it("keeps the edits before the one at fault", async () => {
    expect(await run(["a", "b", "c"], ["b", "c"])).toEqual({ asked: "cab", good: 0, bad: 1 });
    expect(await run(["a", "b"], ["b"])).toEqual({ asked: "ba", good: 0, bad: 1 });
    expect(await run(["a"], ["a"])).toEqual({ asked: "a", good: undefined, bad: 0 });
  });
});

describe("what a refusal says", () => {
  it("names the clip's time in the short line and the app's words in the full one; the log says what changed", () => {
    const bad = wrongText(opened);
    const problems = saveGate(opened, bad.doc);
    const said = refusalText(problems, bad.doc, 1);
    expect(said.error).toMatch(/^⚠ edit undone: Descript would refuse the project · clip at \d+:\d\d in ".*": its text is not its words$/);
    expect(said.why).toContain(problems[0].message);
    expect(refusalText(problems, bad.doc, 3).error).toMatch(/^⚠ 3 edits undone/);
    const places = deltaPlaces(diff(opened, bad.doc));
    expect(places).toHaveLength(1);
    expect(places[0]).toMatch(/^compositions\.0\.timeline\.superTau\.taus\.\d+\.text\.string: .*changed/);
  });
});
