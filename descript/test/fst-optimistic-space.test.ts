/** fst-optimistic-space.test.ts — space put at a join, and a clip split, on the optimistic path are the clone
 *  path to the byte. The case and what it proves: fst-optimistic-cases.ts. */
import { optimisticOpSuite } from "./fst-optimistic-cases.js";

optimisticOpSuite("space");
optimisticOpSuite("split");
