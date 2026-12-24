/** fst-optimistic-undo-redact.test.ts — the shipped undo of a redact applies identically on both paths.
 *  The case and what it proves: fst-optimistic-cases.ts. */
import { optimisticUndoSuite } from "./fst-optimistic-cases.js";
import { EPISODES } from "./ui-edit-slice.js";

// Not run on the whole episode: the undos of a trim and a cut are (fst-optimistic-undo-trim, -undo-cut).
optimisticUndoSuite("redact", EPISODES.slice(0, 1));
