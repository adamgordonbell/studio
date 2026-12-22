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
 *
 * A document broken on purpose is made inside `expectAppRejects` (test/app-check.ts), which turns
 * the check round for that call alone.
 */
import { afterAll, afterEach, expect, vi } from "vitest";
import { appCheck } from "../app-check.js";
import { appProblems, type AppProblem } from "../../lib/app-validate.js";
import type { DescriptDocument, ResolvedProject } from "../../lib/types.js";

const made = vi.hoisted((): { before: DescriptDocument; after: DescriptDocument; rejecting?: string }[] => []);

vi.mock("../../lib/store/apply-edits.js", async (original) => {
  const real = await original<typeof import("../../lib/store/apply-edits.js")>();
  /** an unfinished document → the finished one its run of calls began from */
  const began = new WeakMap<DescriptDocument, DescriptDocument>();
  const applyEdits = (...args: Parameters<typeof real.applyEdits>): ResolvedProject => {
    const before = began.get(args[0].doc) ?? args[0].doc;
    const result = real.applyEdits(...args);
    if (args[2]?.rebuildLater || args[2]?.anchorsLater) began.set(result.doc, before);
    else made.push({ before, after: result.doc, rejecting: appCheck.rejecting });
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
  const added = new Set<string>();
  const accepted: string[] = [];
  for (const { before, after, rejecting } of made.splice(0)) {
    const had = new Set(problems(before).map((p) => p.key));
    const fresh = problems(after).filter((p) => !had.has(p.key));
    if (!rejecting) for (const p of fresh) added.add(p.message);
    else if (fresh.length === 0) accepted.push(rejecting);
    await new Promise((r) => setImmediate(r)); // test/tick.ts
  }
  expect(accepted, "the app would accept these documents, so they need no expectAppRejects").toEqual([]);
  expect([...added], "the app would reject a document this test's edits made").toEqual([]);
});

/** APP_CHECK_MS=1 prints what the check cost each file. */
afterAll(() => {
  if (process.env.APP_CHECK_MS) console.log(`app-check: ${checked} documents, ${spent.toFixed(0)} ms`);
});
