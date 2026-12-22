import { defineConfig, configDefaults } from "vitest/config";

// LLM / network-dependent suites: the real LLM tier (lib/build/llm-match.ts).
// Non-deterministic and not hermetic, so excluded from the standard `npm test`.
// Run them explicitly with `npm run test:evals` (needs ANTHROPIC_API_KEY).
const EVAL_TESTS = ["test/build-composition/match-quote.test.ts"];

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

// Exactness proofs on whole real episodes: apply an op, undo it (or take the share path against
// the clone path), and compare the document to the bit. They are what lets fix-run call an op's
// undo "proven exact", so they stay; but they were ~75% of the default run (1,560 of 2,048
// file-seconds, measured 2026-12-21). They run in parallel like the default tier:
// `npm run test:exact`. Run them after touching the edit engine, undo/revert, the redact or
// silence builders, or the sequence rebuild — the same trigger as test:heavy.
const EXACT_TESTS = [
  "test/track-breaks-ui-edit.test.ts",
  "test/track-breaks-120.test.ts",
  "test/track-breaks-116.test.ts",
  // one file per op (test/fst-optimistic-cases.ts)
  "test/fst-optimistic-remove-taus.test.ts",
  "test/fst-optimistic-undo-trim.test.ts",
  "test/fst-optimistic-undo-cut.test.ts",
  "test/fst-optimistic-undo-redact.test.ts",
  "test/silence-off-grid-undo.test.ts",
  "test/revert-roundtrip.test.ts",
  "test/reset-sequence-words.test.ts",
  "test/undo-continuers-exact.test.ts",
  "test/editor-undo-exact.test.ts",
  "test/undo-self-check.test.ts",
  "test/silence-preview.test.ts",
  "test/redo-many-bands.test.ts",
  "test/undo-silence-collateral.test.ts",
  "test/undo-comp-silence-exact.test.ts",
  "test/undo-comp-cut-exact.test.ts",
  "test/fst-restore-roundtrip.test.ts",
  "test/undo-strikes-exact.test.ts",
  "test/undo-self-check-partial.test.ts",
  "test/apply-edits-roundtrip.test.ts",
  "test/revert-exact.test.ts",
  "test/undo-comp-cut-overlap.test.ts",
  "test/fst-redact-alignment-identity.test.ts",
  "test/fst-commit-handlers-equivalence.test.ts",
  "test/undo-keeps-stored-breaks.test.ts",
  // a reusing relint against a full one after every step of an edit run (~60 s): run it after
  // touching a lint rule's inputs or its docReads declaration, too
  "test/lint-reuse.test.ts",
];

// Default-tier files whose claims do not depend on an episode's length: by default they run on a
// slice of ui-edit (test/ui-edit-slice.ts), and here, in the exact tier, on the whole of it.
const SLICED_TESTS = [
  "test/add-sequence.test.ts",
  "test/clip-piece-fields.test.ts",
  "test/clip-piece.test.ts",
  "test/delete-sequence.test.ts",
  "test/fix-run-report.test.ts",
  "test/fix-run.test.ts",
  "test/fst-removed-spans.test.ts",
  "test/insert-words-gate.test.ts",
  "test/label-files.test.ts",
  "test/live-edit-commands.test.ts",
  "test/sequence-scope.test.ts",
  "test/sequence-twins-check.test.ts",
  "test/struck-clip-text.test.ts",
  "test/timing-check.test.ts",
];

export default defineConfig({
  test: {
    include: process.env.RUN_HEAVY ? HEAVY_TESTS : process.env.RUN_EXACT ? [...EXACT_TESTS, ...SLICED_TESTS] : ["test/**/*.test.ts"],
    // The default 5s was a coin flip for the whole-document tests (ep122 resolves, revert round
    // trips, share-path equivalence): alone they take 1-4s, but with every file running at once
    // they queue for CPU and a different few timed out each run (5 failures one run, 15 the next).
    // 30s ends the noise; a test that is genuinely slow still fails. docs/fst-offline-plan.md.
    testTimeout: 30_000,
    // a turn of the event loop between tests, so vitest's progress RPC is answered
    // (test/setup/yield-between-tests.ts)
    // and in the exact tier, a check that the app would accept what every edit made
    // (test/setup/app-accepts-edits.ts)
    setupFiles: ["test/setup/yield-between-tests.ts", ...(process.env.RUN_EXACT ? ["test/setup/app-accepts-edits.ts"] : [])],
    // One worker per physical core, not per logical one: the whole-document tests are CPU-bound,
    // and with a worker on every logical core one synchronous step could stretch past the RPC's
    // 60 s (test/tick.ts). Half the workers finished the suite sooner, too (4:11 against 4:46).
    maxWorkers: "50%",
    exclude: [
      ...configDefaults.exclude,
      ...(process.env.RUN_EVALS ? [] : EVAL_TESTS),
      ...(process.env.RUN_HEAVY ? [] : HEAVY_TESTS),
      ...(process.env.RUN_EXACT ? [] : EXACT_TESTS),
    ],
    // the sliced files' beforeAll hooks build on the whole episode here: ~4 s alone, over the default 10 s under load
    ...(process.env.RUN_EXACT ? { hookTimeout: 60_000 } : {}),
    ...(process.env.RUN_HEAVY ? { fileParallelism: false, testTimeout: 600_000, hookTimeout: 120_000 } : {}),
  },
});
