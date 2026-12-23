/**
 * seq-mappers.ts — sequence-clock → comp-time mappers, one per SEQUENCE.
 *
 * A composition can play from several sequences, each with its own clock, so a sequence time is mapped
 * through the clips of the sequence it is on (audio/sequence-of.ts). Every FST jump target that holds a
 * sequence time (global lint rows, resolved/ignored rows, History rows) gets its mapper here. A time whose
 * sequence is not known maps nowhere: the first sequence's clips would send it to unrelated tape.
 */

import type { ResolvedProject, Tau } from "../types.js";
import type { SeqRefId } from "../id-types.js";
import { sequencesOf, type Sequences, type TimeHint } from "../audio/sequence-of.js";
import { seqToCompMapper } from "../coordinate-clock.js";

type SeqMapper = ReturnType<typeof seqToCompMapper>;

export interface SeqMappers {
  sequences: Sequences;
  /** The mapper of a sequence; null maps nowhere. */
  in(sequence: SeqRefId | null): SeqMapper;
  /** The mapper of the sequence a time is on. */
  on(hint: TimeHint): SeqMapper;
}

export function seqMappers(project: ResolvedProject, taus: Tau[]): SeqMappers {
  const sequences = sequencesOf(project);
  const made = new Map<SeqRefId | null, SeqMapper>();
  const within = (seq: SeqRefId | null): SeqMapper => {
    let m = made.get(seq);
    if (!m) made.set(seq, (m = seqToCompMapper(taus, seq ?? undefined)));
    return m;
  };
  return { sequences, in: within, on: (hint) => within(sequences.of(hint)) };
}
