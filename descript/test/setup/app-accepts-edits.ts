/**
 * app-accepts-edits.ts — in the exact tier, every test also asserts that the Descript app would
 * accept what its edits made (vitest setupFiles, RUN_EXACT only).
 *
 * `applyEdits` is watched. After each test, every document it returned goes through the port of
 * the app's validator (lib/app-validate.ts), and none may have a problem that the document it was
 * given did not have: the ui-edit fixture has compositions with no cards, which the app rejects to
 * begin with. A call that puts part of the work off (`rebuildLater`, `anchorsLater`) returns a
 * document that is not finished: it is not checked, and the call that finishes the work is held to
 * the document the first of them was given. The check is 75 to 150 ms a document.
 */
import { afterAll, afterEach, expect, vi } from "vitest";
import { appCheck } from "../app-check.js";
import { appProblems, type AppProblem } from "../../lib/app-validate.js";
import type { DescriptDocument, ResolvedProject } from "../../lib/types.js";

const made = vi.hoisted((): { before: DescriptDocument; after: DescriptDocument }[] => []);

vi.mock("../../lib/store/apply-edits.js", async (original) => {
  const real = await original<typeof import("../../lib/store/apply-edits.js")>();
  /** an unfinished document → the finished one its run of calls began from */
  const began = new WeakMap<DescriptDocument, DescriptDocument>();
  const applyEdits = (...args: Parameters<typeof real.applyEdits>): ResolvedProject => {
    const before = began.get(args[0].doc) ?? args[0].doc;
    const result = real.applyEdits(...args);
    if (args[2]?.rebuildLater || args[2]?.anchorsLater) began.set(result.doc, before);
    else made.push({ before, after: result.doc });
    return result;
  };
  return { ...real, applyEdits };
});

const known = new WeakMap<DescriptDocument, AppProblem[]>();
let spent = 0;
let checked = 0;
function problems(doc: DescriptDocument): AppProblem[] {
  let p = known.get(doc);
  if (!p) {
    const t0 = performance.now();
    known.set(doc, (p = appProblems(doc)));
    spent += performance.now() - t0;
    checked++;
  }
  return p;
}

afterEach(async () => {
  const why = appCheck.rejected;
  appCheck.rejected = undefined;
  const added = new Set<string>();
  for (const { before, after } of made.splice(0)) {
    const had = new Set(problems(before).map((p) => p.key));
    for (const p of problems(after)) if (!had.has(p.key)) added.add(p.message);
    await new Promise((r) => setImmediate(r)); // test/tick.ts
  }
  if (why) expect(added.size, `the app would accept this test's documents now, so it need not say: ${why}`).toBeGreaterThan(0);
  else expect([...added], "the app would reject a document this test's edits made").toEqual([]);
});

/** APP_CHECK_MS=1 prints what the check cost each file. */
afterAll(() => {
  if (process.env.APP_CHECK_MS) console.log(`app-check: ${checked} documents, ${spent.toFixed(0)} ms`);
});
