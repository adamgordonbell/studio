/**
 * slow-tests.ts — the default-tier test files allowed past a rule of the test budget
 * (scripts/test-budget.ts), each with why.
 */

/** Over the time budget: why, and what would make it cheap. A file comes off when it is within the
 *  budget; `npm run test:budget` says which. */
export const SLOW: Record<string, string> = {
  // whole commands
  "test/live-edit-commands.test.ts": "38 runs of whole commands, one per dry run and composition rule. Cheap: check the gate and the composition choice once per distinct wiring, the rest on the functions they call",
  "test/transcript-commands-gate.test.ts": "four commands through the real store and save gate, four cases each. Cheap: one refused save per command here, --force and the dry run on the shared save function",
  "test/problems-command.test.ts": "starts the command as a program for every case. Cheap: call its main with a stand-in server, and start one program for the exit code",
  "test/problems-ignore.test.ts": "starts a program for each case. Cheap: the same as problems-command",
  "test/pinned-layers-owned.test.ts": "loads whole commands again for each case (vi.resetModules). Cheap: load only the command's own file, as live-edit-commands does",
  "test/media-into-project.test.ts": "one whole create-project run into a project. Cheap: a small built document in place of the fixture",
  // whole episodes: these belong in the exactness tier, or on the slice
  "test/build-composition/golden-build.test.ts": "three whole-episode builds against a stored result. Cheap: move to the exactness tier",
  "test/build-composition/cascade-no-llm.test.ts": "places a whole episode's quotes three times. Cheap: share one cascade run between the tests, and keep the second (determinism) for the exactness tier",
  "test/build-composition/verbatim.test.ts": "places a whole episode's draft. Cheap: a few lines of it here, the episode in the exactness tier",
  "test/reset-sequence-breaks.test.ts": "exact counts measured on the whole ui-edit episode. Cheap: the slice, with its own counts, and the whole episode in the exactness tier",
  "test/track-speaker-change-break.test.ts": "two of its three projects are whole episodes, 116 and 120. Cheap: those two in the exactness tier only",
  "test/fst-edit-roundtrip.test.ts": "every trim, extend and redact on the whole ui-edit episode, resolved again for each. Cheap: the slice",
  "test/clean-into-descript/real-episodes.test.ts": "real transcripts of several episodes. Cheap: one episode here, the rest in the exactness tier",
  "test/fst-save-check.test.ts": "sends the whole ui-edit document to a worker for each case. Cheap: a small built document; one case in a real thread",
  "test/fix-run-labels-preflight.test.ts": "fix runs over the whole ui-edit episode. Cheap: the slice",
  "test/composition-names.test.ts": "one row per place that takes a name, on the whole ui-edit episode. Cheap: a small built document",
  "test/restore-keeps-text.test.ts": "a silence and its restore on the whole 120 episode. Cheap: the slice",
  "test/rollup-version.test.ts": "one roll-up of the whole ui-edit episode, app-written text. Cheap: move that test to the exactness tier",
  "test/reset-words-ignored.test.ts": "one word reset on a whole episode. Cheap: a small built document with one changed stretch",
  "test/cli-history-grounding.test.ts": "later edits applied to the whole ui-edit episode. Cheap: the slice",
  "test/app-breaks.test.ts": "roll-ups of whole app-written episodes. Cheap: one here, the rest in the exactness tier",
  "test/chapters.test.ts": "writes real MP3 files with ffmpeg. Cheap: a shorter file",
  // the editor's server in process
  "test/fst-server-api.test.ts": "sliced; 21 edits and their lints over the whole server and real audio, a reset before each. Cheap: a claim that needs no findings goes to fst-write-pipeline.test.ts, on a small built document",
  "test/fst-sequence-twins.test.ts": "sliced; two sequences' lints per test. Cheap: built energy, as sequence-scope",
  // many cases on one document
  "test/app-validate.test.ts": "64 breaks, each on its own copy of the 9 MB episode 116. Cheap: a small built document with one of each thing that can break",
  "test/import-validation.test.ts": "the same 116 copies, split into commits. Cheap: the same small document; episode 112 (5 s) in the exactness tier",
  "test/clip-piece.test.ts": "61 cuts of one clip, each a whole edit on the slice. Cheap: a small built document",
  "test/clip-piece-fields.test.ts": "the same, for a clip carrying every field. Cheap: a small built document",
  "test/checked-clips.test.ts": "sliced; a planted clip per kind, each document checked whole three ways. Cheap: a small built document",
  "test/edit-table.test.ts": "696 cases of about 10 ms each, the kind to write",
  // sliced already
  "test/sequence-scope.test.ts": "crosstalk and bleeds on real audio over twin sequences. Cheap: built energy in place of the fixture's audio",
  "test/ui-edit-bleed.test.ts": "lints real audio for bleed over a whole episode. Cheap: built energy, as sequence-scope",
  "test/add-sequence.test.ts": "sliced; three lint runs of whole projects. Cheap: compare one lint before with one after, once",
  "test/delete-sequence.test.ts": "sliced; lints two projects whole. Cheap: as add-sequence",
  "test/struck-clip-text.test.ts": "sliced; a rebuild, reset and undo per operation. Cheap: a small built document",
  "test/clean-keeps-silenced-words.test.ts": "sliced; six transcript write-backs. Cheap: a small built document",
  "test/return-gate.test.ts": "sliced; a full comparison with the roll-up per case. Cheap: a small built document",
  "test/clip-split-effects.test.ts": "a volume curve through spreads on the whole ui-edit episode. Cheap: a small built document",
  "test/timing-check.test.ts": "sliced; a silence and a check per case. Cheap: a small built document",
  "test/lint-tau-contiguous-split.test.ts": "one merge and its undo on the whole ui-edit episode. Cheap: a small built document",
};

/** Run every time, because their inputs cannot be known (scripts/test-inputs.ts). A test that reads
 *  our source goes through test/our-files.ts instead. */
export const ALWAYS_RUN: Record<string, string> = {
  "test/test-inputs.test.ts": "works out the inputs of this repository's own tests, so any file counts",
  "test/cli-sh.test.ts": "starts cli.sh, which may start any command",
  "test/tile-word-order.test.ts": "runs python from python/.venv, whose packages are not hashed",
};
