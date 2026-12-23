/**
 * txn.ts — one batch of edits whose later edits are planned on what the earlier ones made.
 *
 *   in      a resolved project (`begin`), then edits a few at a time (`run`)
 *   out     the clips as the edits so far leave them, to plan the next ones on (`sketch`); the
 *           batch as one list of edits (`edits`); the finished project (`commit`)
 *   owns    that a batch run in parts is the batch run whole; that each sequence is rebuilt once,
 *           at its end, whatever part asked for it
 *   not     what an edit does, or the once-per-batch work itself (apply-edits.ts)
 *
 * What a batch does once (keep the anchors, rebuild a sequence against its words from before the
 * batch, finish the document) depends on where it began, so a part of a batch cannot do it. Hence
 * `commit` applies the whole list to the project the batch began from, and nothing done to a sketch is
 * kept. So, for all lists of edits a and b:
 *
 *   begin(p).run(a).run(b).commit()  =  begin(p).run([...a, ...b]).commit()
 *   begin(p).run(edits).commit()     =  applyEdits(p, edits), when a rebuild is only ever at the end
 *
 * and the clips of `sketch` are the clips of `commit()`, ids and all, for the edits that mint no
 * random id (replaceTau, moveTaus, insertTaus, restoreTaus). A Txn is a value: `run` returns another, and one
 * whose edits cannot be done leaves the one it was run on as it was.
 */
import type { ResolvedProject } from "../types.js";
import { applyEdits, sketchEdits, type ApplyOpts } from "./apply-edits.js";
import type { Edit } from "./types.js";

type Rebuild = Extract<Edit, { type: "rebuildSequenceAlignment" }>;

export interface Txn {
  /** The project with the clips the edits so far leave, and nothing the end of a batch does: the
   *  sequences not rebuilt, markers and cards where they were. To plan on, never to save. Worked out
   *  when it is first read, so an edit that cannot be done throws there, or on `commit`. */
  readonly sketch: ResolvedProject;
  /** The batch: the edits in order, then one rebuild for each sequence that is owed one. */
  readonly edits: Edit[];
  run(edits: readonly Edit[]): Txn;
  commit(opts?: ApplyOpts): ResolvedProject;
}

export const begin = (project: ResolvedProject): Txn => txn(project, () => project, [], new Map());

function txn(from: ResolvedProject, draw: () => ResolvedProject, edits: readonly Edit[], owed: ReadonlyMap<string, Rebuild>): Txn {
  const batch = [...edits, ...owed.values()];
  let sketch: ResolvedProject | undefined;
  return {
    get sketch() {
      return (sketch ??= draw());
    },
    edits: batch,
    run(more) {
      const now = more.filter((e) => e.type !== "rebuildSequenceAlignment");
      const then = new Map(owed);
      for (const e of more) if (e.type === "rebuildSequenceAlignment") then.set(e.sequenceMediaRefId, bothRebuilds(then.get(e.sequenceMediaRefId), e));
      return txn(from, () => (now.length > 0 ? sketchEdits(this.sketch, now) : this.sketch), [...edits, ...now], then);
    },
    commit: (opts) => (batch.length > 0 ? applyEdits(from, batch, opts) : from),
  };
}

/** One rebuild for two: all that either re-merges, and the stored texts both ask to keep. For one word asked for twice
 *  `next`'s is kept: undone newest first, the later one is the older record, nearer the original.
 *  Surroundings are put back in order, so `next`'s last. */
function bothRebuilds(owed: Rebuild | undefined, next: Rebuild): Rebuild {
  if (!owed) return next;
  const { preserveCompText, ...both } = next;
  const trailing = new Map([...(owed.storedTrailing ?? []), ...(next.storedTrailing ?? [])].map((p) => [p.at, p]));
  const around = [...(owed.storedAround ?? []), ...(next.storedAround ?? [])];
  const spans = [...(owed.spans ?? []), ...(next.spans ?? [])];
  return {
    ...both,
    ...(preserveCompText && owed.preserveCompText ? { preserveCompText } : {}),
    ...(owed.full ? { full: true } : {}),
    ...(spans.length ? { spans } : {}),
    ...(trailing.size ? { storedTrailing: [...trailing.values()] } : {}),
    ...(around.length ? { storedAround: around } : {}),
  };
}
