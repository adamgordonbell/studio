/**
 * slow-tests.ts — the test files allowed past a rule of the test budget
 * (scripts/test-budget.ts), each with why.
 */

/** Over the time budget: why, and what would make it cheap. A file comes off when it is within the
 *  budget; `npm run test:budget` says which. */
export const SLOW: Record<string, string> = {
  // whole commands
  "test/live-edit-commands.test.ts": "38 runs of whole commands, one per dry run and composition rule. Cheap: check the gate and the composition choice once per distinct wiring, the rest on the functions they call",
  "test/settle.test.ts": "the command over a real git repository with a remote, a copy a case and a dozen runs of git in each. Cheap: ask what is staged and committed of lib/episode/settle-git.ts alone, once each",
  "test/transcript-commands-gate.test.ts": "four commands through the real store and save gate, four cases each. Cheap: one refused save per command here, --force and the dry run on the shared save function",
  "test/pinned-layers-owned.test.ts": "loads whole commands again for each case (vi.resetModules). Cheap: load only the command's own file, as live-edit-commands does",
  "test/media-into-project.test.ts": "one whole create-project run into a project. Cheap: a small built document in place of the fixture",
  "test/tile-kept.test.ts": "tiles a ten-second recording ten times in python. Cheap: a shorter clip",
  // whole episodes: these belong in the exactness tier, or on the slice
  "test/build-composition/golden-build.test.ts": "one whole-episode build against a stored result, the shortest of three (the others are in the exactness tier). Cheap: a made draft of a few lines",
  "test/build-composition/verbatim.test.ts": "places a whole episode's draft. Cheap: a few lines of it here, the episode in the exactness tier",
  "test/clean-into-descript/real-episodes.test.ts": "real transcripts of several episodes. Cheap: one episode here, the rest in the exactness tier",
  "test/episode-walk.test.ts": "an episode's whole life in 14 steps, every reader asked after each. Cheap: one project resolved per step and handed to all the readers, which each resolve it again now",
  "test/episode-apply-narration.test.ts": "the same questions, around one apply. Cheap: as episode-walk",
  "test/episode-pins.test.ts": "the same questions, around a clip played from another place. Cheap: as episode-walk",
  "test/episode-walk-random.test.ts": "the same questions, after two random edits for each of four seeds, one of each start. Cheap: as episode-walk, or fewer seeds",
  "test/step-record.test.ts": "pull and apply run whole on an episode, one after another, for each way the two can have been edited. Cheap: as episode-walk",
  "test/episode-shapes.test.ts": "one build, pull, apply and sync of a short draft, for each of four shapes of episode, every reader asked. Cheap: as episode-walk",
  "test/episode-odd-edits.test.ts": "the smallest case of each edit the random walk broke a law with, one apply or pull of an episode each. Cheap: as episode-walk",
  "test/restore-keeps-text.test.ts": "a silence and its restore on the whole 120 episode. Cheap: the slice",
  "test/rollup-version.test.ts": "one roll-up of the whole ui-edit episode, app-written text. Cheap: move that test to the exactness tier",
  "test/reset-words-ignored.test.ts": "one word reset on a whole episode. Cheap: a small built document with one changed stretch",
  "test/app-breaks.test.ts": "roll-ups of whole app-written episodes. Cheap: one here, the rest in the exactness tier",
  "test/chapters.test.ts": "writes real MP3 files with ffmpeg. Cheap: a shorter file",
  // the editor's server in process
  "test/fst-server-api.test.ts": "sliced; 21 edits and their lints over the whole server and real audio, a reset before each. Cheap: a claim that needs no findings goes to fst-write-pipeline.test.ts, on a small built document",
  "test/fst-sequence-twins.test.ts": "sliced; two sequences' lints per test. Cheap: built energy, as sequence-scope",
  // many cases on one document
  "test/app-validate.test.ts": "53 breaks on episode 116 cut to a fifth, and two whole episodes read. Cheap: the silence it accepts, on the small document",
  "test/clip-piece.test.ts": "61 cuts of one clip, each a whole edit on the slice. Cheap: a small built document",
  "test/clip-piece-fields.test.ts": "the same, for a clip carrying every field. Cheap: a small built document",
  "test/checked-clips.test.ts": "sliced; a planted clip per kind, each document checked whole three ways. Cheap: a small built document",
  "test/edit-table.test.ts": "696 cases of about 10 ms each, the kind to write",
  // sliced already
  "test/sequence-scope.test.ts": "crosstalk and bleeds on real audio over twin sequences. Cheap: built energy in place of the fixture's audio",
  "test/add-sequence.test.ts": "sliced; three lint runs of whole projects. Cheap: compare one lint before with one after, once",
  "test/delete-sequence.test.ts": "sliced; lints two projects whole. Cheap: as add-sequence",
  "test/struck-clip-text.test.ts": "sliced; a rebuild, reset and undo per operation. Cheap: a small built document",
  "test/clean-keeps-silenced-words.test.ts": "sliced; six transcript write-backs. Cheap: a small built document",
  "test/return-gate.test.ts": "sliced; a full comparison with the roll-up per case. Cheap: a small built document",
  "test/timing-check.test.ts": "sliced; a silence and a check per case. Cheap: a small built document",
};

/** The same for the exactness tier (`npm run test:budget -- exact`). */
export const SLOW_EXACT: Record<string, string> = {
  "test/lint-reuse.test.ts": "a full lint and a reusing one after each of 18 steps on the slice and 5 on the whole episode: comparing the two is the test",
  "test/reset-sequence-words.test.ts": "counts pinned on two whole episodes, each undone both ways",
  "test/track-breaks-116.test.ts": "the longest episode, cleaned and with clip-final breaks: nothing smaller has the shape",
};

/** Run every time, because their inputs cannot be known (scripts/test-inputs.ts). A test that reads
 *  our source goes through test/our-files.ts instead. */
export const ALWAYS_RUN: Record<string, string> = {
  "test/test-inputs.test.ts": "works out the inputs of this repository's own tests, so any file counts",
  "test/settle.test.ts": "runs git, in repositories of its own in the temp folder",
  "test/cli-sh.test.ts": "starts cli.sh, which may start any command",
  "test/tile-kept.test.ts": "runs python from python/.venv, whose packages are not hashed",
  "test/tile-word-order.test.ts": "runs python from python/.venv, whose packages are not hashed",
};
