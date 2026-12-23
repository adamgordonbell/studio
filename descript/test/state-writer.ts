/** One of two processes that write the same state files at once: `state-writer.ts <who> <times>` (test/state-write.test.ts). */
import { asRef } from "../lib/clock-types.js";
import { addIgnore } from "../lib/fst/ignores.js";
import { addMergeAcks } from "../lib/fst/merge-acks.js";
import { addResolved } from "../lib/fst/resolved.js";

const [who, times] = process.argv.slice(2);
for (let i = 0; i < Number(times); i++) {
  addIgnore("p", { rule: "tau-filler", speaker: who, s0: asRef(i), s1: asRef(i + 0.4) });
  addMergeAcks("p", [`${who}-${i}`]);
  addResolved("p", [{ manual: true, id: `${who}-${i}`, op: "trim", at: "2026-01-01T00:00:00.000Z" }]);
}
