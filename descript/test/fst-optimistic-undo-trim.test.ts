/** fst-optimistic-undo-trim.test.ts — the shipped undo of a trim applies identically on both paths.
 *  The case and what it proves: fst-optimistic-cases.ts. */
import { optimisticUndoSuite } from "./fst-optimistic-cases.js";

optimisticUndoSuite("trim");
