import { defineConfig, configDefaults } from "vitest/config";

// LLM / network-dependent suites: live Anthropic calls or embedding retrieval.
// Non-deterministic and not hermetic, so excluded from the standard `npm test`.
// Run them explicitly with `npm run test:evals` (needs ANTHROPIC_API_KEY).
const EVAL_TESTS = [
  "test/build-composition/match-quote.test.ts",
  "test/build-composition/match-cascade.test.ts",
  "test/build-composition/unit.test.ts",
];

// Whole-document fuzz oracles + the commit benchmark: tens of seconds each alone, minutes when
// they share the CPU with the rest of the suite (and the benchmark asserts timings). They run
// on their own, one file at a time: `npm run test:heavy`. Run it after touching the edit engine
// (lib/fst/edits, applyEdits, the share path, resolve reuse). docs/fst-offline-plan.md.
const HEAVY_TESTS = [
  "test/fst-commit-bench.test.ts",
  "test/fst-commit-equivalence.test.ts",
  "test/fst-fast-rebuild-oracle.test.ts",
  "test/fst-resolve-reuse-equivalence.test.ts",
];

export default defineConfig({
  test: {
    include: process.env.RUN_HEAVY ? HEAVY_TESTS : ["test/**/*.test.ts"],
    // The default 5s was a coin flip for the whole-document tests (ep122 resolves, revert round
    // trips, share-path equivalence): alone they take 1-4s, but with every file running at once
    // they queue for CPU and a different few timed out each run (5 failures one run, 15 the next).
    // 30s ends the noise; a test that is genuinely slow still fails. docs/fst-offline-plan.md.
    testTimeout: 30_000,
    // a turn of the event loop between tests, so vitest's progress RPC is answered
    // (test/setup/yield-between-tests.ts)
    setupFiles: ["test/setup/yield-between-tests.ts"],
    // One worker per physical core, not per logical one: the whole-document tests are CPU-bound,
    // and with a worker on every logical core one synchronous step could stretch past the RPC's
    // 60 s (test/tick.ts). Half the workers finished the suite sooner, too (4:11 against 4:46).
    maxWorkers: "50%",
    exclude: [
      ...configDefaults.exclude,
      ...(process.env.RUN_EVALS ? [] : EVAL_TESTS),
      ...(process.env.RUN_HEAVY ? [] : HEAVY_TESTS),
    ],
    ...(process.env.RUN_HEAVY ? { fileParallelism: false, testTimeout: 600_000 } : {}),
  },
});
