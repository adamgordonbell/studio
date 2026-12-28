/** test-tiers.ts — which test files each tier of vitest.config.ts holds; the default tier has the rest. */

// LLM / network-dependent suites: the real LLM tier (lib/build/llm-match.ts).
// Non-deterministic and not hermetic, so excluded from the standard `npm test`.
// Run them explicitly with `npm run test:evals` (needs ANTHROPIC_API_KEY).
export const EVAL_TESTS = ["test/build-composition/match-quote.test.ts"];

// Whole-document fuzz oracles + the commit benchmark: tens of seconds each alone, minutes when
// they share the CPU with the rest of the suite (and the benchmark asserts timings). They run
// on their own, one file at a time: `npm run test:heavy`. Run it after touching the edit engine
// (lib/fst/edits, applyEdits, the share path, resolve reuse). docs/fst-offline-plan.md.
export const HEAVY_TESTS = [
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
export const EXACT_TESTS = [
  // every kind of write undone and redone: small projects, then an episode (test/undo-harness.ts)
  "test/undo-exact.test.ts",
  "test/undo-exact-episode.test.ts",
  // edits replayed on another document, both ways, by what is heard: run it after touching lib/fst/commands/
  "test/commands-replay-exact.test.ts",
  "test/commands-beside-exact.test.ts",
  // edits kept in the browser over a line that loses and doubles: run it after touching lib/fst/outbox.ts,
  // lib/fst/page-sync.ts, cli/fst/command-ledger.ts or cli/fst/write-pipeline.ts
  "test/outbox-exact.test.ts",
  "test/undo-past-later-exact.test.ts",
  "test/undo-beside-command-exact.test.ts", "test/undo-run-exact.test.ts", "test/edit-comp-way-exact.test.ts",
  // every case on the slice of ui-edit, a few on the whole episode (EPISODES, test/ui-edit-slice.ts)
  "test/silence-off-grid-undo.test.ts",
  "test/silence-preview.test.ts",
  "test/undo-self-check.test.ts",
  "test/revert-roundtrip.test.ts",
  "test/editor-undo-exact.test.ts",
  // one file per op (test/fst-optimistic-cases.ts)
  "test/fst-optimistic-remove-taus.test.ts",
  "test/fst-optimistic-space.test.ts",
  "test/fst-optimistic-undo-trim.test.ts",
  "test/fst-optimistic-undo-cut.test.ts",
  "test/fst-optimistic-undo-redact.test.ts",
  "test/track-breaks-ui-edit.test.ts",
  "test/track-breaks-120.test.ts",
  "test/track-breaks-116.test.ts",
  "test/reset-sequence-words.test.ts",
  "test/undo-continuers-exact.test.ts",
  "test/undo-silence-collateral.test.ts",
  "test/undo-comp-silence-exact.test.ts",
  "test/undo-comp-cut-exact.test.ts",
  "test/fst-restore-roundtrip.test.ts",
  "test/undo-strikes-exact.test.ts",
  "test/undo-self-check-partial.test.ts",
  "test/apply-edits-roundtrip.test.ts",
  "test/undo-comp-cut-overlap.test.ts",
  "test/episode-sources-episodes.test.ts", // whole narrated compositions, 112 and 116, as one stream of sources
  "test/fst-redact-alignment-identity.test.ts",
  "test/fst-commit-handlers-equivalence.test.ts",
  // a reusing relint against a full one after every step of an edit run (~60 s): run it after
  // touching a lint rule's inputs or its docReads declaration, too
  "test/lint-reuse.test.ts",
  "test/place-laws-episodes.test.ts",
  // every kind of offer and every repair, each followed by a full lint: run it after touching either
  "test/resolution-law-episodes.test.ts",
  "test/resolution-law-sweep.test.ts",
  // the whole walk of `descript live-walk`, about 40 commands, against a Descript in memory: run it after
  // touching a command the walk runs
  "test/live-walk-offline.test.ts",
  // the same for a pause put in with edit-comp: build, save, check, pull, apply, rebuild, revert, silence trim
  "test/comp-pause-commands.test.ts",
];

// Random walks: edits drawn at random from a seed, each followed by the command check names, against a
// Descript in memory. They explore orders of steps nobody wrote down, so they are no gate: `npm run test:fuzz`,
// with FUZZ_SEEDS and FUZZ_STEPS for more of them.
export const FUZZ_TESTS = ["test/live-walk-fuzz.test.ts"];

// Default-tier files whose claims do not depend on an episode's length: by default they run on a
// slice of ui-edit (test/ui-edit-slice.ts), and here, in the exact tier, on the whole of it.
export const SLICED_TESTS = [
  "test/clean-keeps-silenced-words.test.ts", // whole: ui-edit and episode 112
  "test/return-gate.test.ts", // whole: the reset on episode 116
  "test/replace-transcript-laws.test.ts", // whole: five episodes, three of them corrected, and many more corrections
  "test/clean-keeps-track-breaks.test.ts",
  "test/restore-alignment-words.test.ts",
  "test/track-speaker-change-break.test.ts", // whole: ui-edit, and episodes 116 and 120
  "test/reset-sequence-breaks.test.ts",
  "test/fst-edit-roundtrip.test.ts",
  "test/cli-history-grounding.test.ts",
  "test/clip-split-effects.test.ts",
  "test/app-validate.test.ts", // whole: the cases on all of 116, whose verdicts are the app's
  "test/import-validation.test.ts",
  "test/build-composition/golden-build.test.ts", // whole: the builds of 112 and 116
  "test/add-sequence.test.ts",
  "test/clip-piece-fields.test.ts",
  "test/clip-piece.test.ts",
  "test/clip-text-laws.test.ts", // whole: every clip of 112 and 120 too
  "test/delete-sequence.test.ts",
  "test/fix-run-report.test.ts",
  "test/fix-run.test.ts",
  "test/fst-removed-spans.test.ts",
  "test/insert-words-gate.test.ts",
  "test/rollup-laws.test.ts", // whole: the merge's own laws on ui-edit; the rest is made up
  "test/label-edits.test.ts",
  "test/label-files.test.ts",
  "test/live-edit-commands.test.ts",
  "test/local-edit-laws.test.ts", // whole: episode 112
  "test/sequence-scope.test.ts",
  "test/sequence-twins-check.test.ts",
  "test/struck-clip-text.test.ts",
  "test/timing-check.test.ts",
];
