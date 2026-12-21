/**
 * Rule: seq-text-unpairable (assertion)
 *
 * A combined sequence's transcript text must pair against its own stored
 * alignment. When it doesn't, `resolveProject` cannot produce the sequence's
 * words from what the project holds and rolls them up from the tracks instead
 * (`ResolvedSequence.wordsAreDerived`) — so every downstream reader is looking
 * at a derivation while believing it reads stored state.
 *
 * This used to be a silent substitution, justified in 6cab323 as "drift in
 * legacy projects". Measured across 33 sequences of real project history it
 * fired on exactly one: `122_roundtrip-lab`, whose editor crash was
 * root-caused months later. There is no healthy case — it means text and
 * alignment have diverged, which is the same class of defect that let one episode's
 * missing words hide behind a clean-looking `dump --sequence`.
 *
 * `dump --sequence` now refuses outright on this condition; this rule is how
 * you find out about it before that happens, and on projects you aren't
 * dumping.
 *
 * No `fix()`. The remediation is `rebuildSequenceAlignment`, which rewrites the
 * alignment to match a track roll-up — that resolves the *symptom* by
 * discarding whichever side was right. Which side is correct depends on what
 * diverged and is not a decision auto-fix should make silently, so the repair
 * is deliberately manual.
 */

import { defineRule, type Issue } from "../types.js";

export const seqTextUnpairableRule = defineRule({
  name: "seq-text-unpairable",
  description:
    "A sequence's combined transcript text must pair with its stored alignment — otherwise its words are a track roll-up masquerading as stored state.",
  class: "assertion",
  docReads: "sequences", // reads no composition (lint/reuse.ts)

  needs: ["project"],
  check({ project }) {
    const issues: Issue<"seq-text-unpairable">[] = [];
    for (const seq of project.sequences) {
      if (!seq.wordsAreDerived) continue;
      const textLen = seq.transcript.timeline?.superTau?.taus?.[0]?.text?.string?.length ?? 0;
      issues.push({
        rule: "seq-text-unpairable",
        severity: "error",
        message:
          `combined transcript text (${textLen} chars) does not pair with the stored alignment ` +
          `(${(seq.alignment ?? []).length} words); sequence words are being rolled up from the tracks instead. ` +
          `dump --sequence will refuse until this is repaired.`,
        location: `sequence ${seq.mediaRef.id.slice(0, 8)}`,
        fixable: false,
      });
    }
    return issues;
  },
});
