import os from "node:os";
import path from "node:path";
import { defineConfig, configDefaults } from "vitest/config";
import { sayNotRun } from "./scripts/test-skipped";
import { recordTimes } from "./scripts/test-times-record";
import { EVAL_TESTS, EXACT_TESTS, FUZZ_TESTS, HEAVY_TESTS, SLICED_TESTS } from "./scripts/test-tiers";
import { patchesGlobals, testFilesUnder } from "./test/setup/patches-globals";
import { watchAppliedEdits } from "./test/setup/watch-applied-edits";

// The two projects of the default and the exact tier (test/setup/patches-globals.ts says which file goes where, by
// reading it). "shared": a worker keeps its loaded modules, and the documents of test/shared-docs.ts,
// from file to file. "alone": a file that replaces a module or a global gets a process of its own
// (a thread cannot `process.chdir`).
// Two pools, because vitest isolates a whole pool or none of it; they run side by side, so together
// they take one worker per physical core.
const CORES = Math.max(2, os.availableParallelism() >> 1);
const ALONE_WORKERS = Math.max(1, CORES >> 2);
const TEST_DIR = path.join(__dirname, "test");
const FUZZ = !!process.env.RUN_FUZZ;
const EXACT = !!process.env.RUN_EXACT || FUZZ;
const split = !process.env.RUN_HEAVY;
const TIER_FILES = FUZZ ? FUZZ_TESTS : EXACT ? [...EXACT_TESTS, ...SLICED_TESTS] : testFilesUnder(TEST_DIR).map((f) => path.relative(__dirname, f));
const alone = split ? TIER_FILES.filter((f) => patchesGlobals(path.join(__dirname, f))) : [];
const SETUP = ["test/setup/no-real-editor.ts", "test/setup/yield-between-tests.ts", "test/setup/shared-docs-unchanged.ts"];
const RUN = process.env.RUN_HEAVY ? HEAVY_TESTS : EXACT ? TIER_FILES : ["test/**/*.test.ts"];
const NOT_RUN = [
  ...configDefaults.exclude,
  ...(process.env.RUN_EVALS ? [] : EVAL_TESTS),
  ...(process.env.RUN_HEAVY ? [] : HEAVY_TESTS),
  ...(process.env.RUN_EXACT ? [] : EXACT_TESTS),
  ...(FUZZ ? [] : FUZZ_TESTS),
];

const OTHER_TIERS = [
  ...(process.env.RUN_EXACT ? [] : [`exact tier (${EXACT_TESTS.length} files, and ${SLICED_TESTS.length} on whole episodes: npm run test:exact)`]),
  ...(FUZZ ? [] : [`random walks (${FUZZ_TESTS.length}: npm run test:fuzz)`]),
  ...(process.env.RUN_HEAVY ? [] : [`heavy tier (${HEAVY_TESTS.length}: npm run test:heavy)`]),
];

export default defineConfig({
  // every run adds its durations to .test-times/ (`npm run test:slow` reads them)
  // and ends with what it did not prove
  plugins: [sayNotRun(OTHER_TIERS), ...(process.env.RUN_EVALS ? [] : [...(EXACT ? [watchAppliedEdits(__dirname)] : []), ...(FUZZ ? [] : [recordTimes(process.env.RUN_HEAVY ? "heavy" : process.env.RUN_EXACT ? "exact" : "default")])])],
  test: {
    // a project adds its own lists to these, so with projects `include` is theirs alone
    include: split ? [] : RUN,
    // The default 5s was a coin flip for the whole-document tests (ep122 resolves, revert round
    // trips, share-path equivalence): alone they take 1-4s, but with every file running at once
    // they queue for CPU and a different few timed out each run (5 failures one run, 15 the next).
    // 30s ends the noise; a test that is genuinely slow still fails. docs/fst-offline-plan.md.
    testTimeout: 30_000,
    // a command under test never finds the editor someone has open: its default is a port nothing listens on
    // and reads the labels of this checkout, not the ones the user has
    env: { FST_URL: "http://127.0.0.1:9", FST_PORT: "9", STUDIO_LABELS_DIR: path.join(__dirname, ".labels") },
    // a turn of the event loop between tests, so vitest's progress RPC is answered
    // (test/setup/yield-between-tests.ts)
    // and in the exact tier, a check that the app would accept what every edit made
    // (test/setup/app-accepts-edits.ts)
    setupFiles: [...SETUP, ...(EXACT ? ["test/setup/app-accepts-edits.ts"] : [])],
    // One worker per physical core, not per logical one: the whole-document tests are CPU-bound,
    // and with a worker on every logical core one synchronous step could stretch past the RPC's
    // 60 s (test/tick.ts). Half the workers finished the suite sooner, too (4:11 against 4:46).
    maxWorkers: "50%",
    exclude: NOT_RUN,
    ...(split
      ? {
          // no minimum below the maximum: tinypool then ends an idle worker twice and the run dies
          poolOptions: {
            threads: { isolate: false, maxThreads: CORES - ALONE_WORKERS },
            forks: { isolate: true, maxForks: ALONE_WORKERS },
          },
          projects: [
            { extends: true, test: { name: "shared", pool: "threads", include: RUN, exclude: alone, setupFiles: ["test/setup/globals-as-found.ts"] } },
            { extends: true, test: { name: "alone", pool: "forks", include: alone } },
          ],
        }
      : {}),
    // the sliced files' beforeAll hooks build on the whole episode here: ~4 s alone, over the default 10 s under load
    ...(EXACT ? { hookTimeout: 60_000 } : {}),
    ...(process.env.RUN_HEAVY ? { fileParallelism: false, testTimeout: 600_000, hookTimeout: 120_000 } : {}),
  },
});
