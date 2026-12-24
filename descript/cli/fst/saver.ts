/**
 * saver.ts — saving the edits that wait: held to the save gate, then sent as one commit.
 *
 * In: where the backend stands, and the documents to save, oldest first. Out: where it stands then, how
 * many of them it holds, and why the next one may not be saved. Owns nothing: the caller keeps where the
 * backend stands. Must not know the open project, the log or the pages.
 */
import type { FstBackend } from "../fst-backend.js";
import { LocalBackend } from "../fst-backend.js";
import { CheckUnavailable, type SaveCheck } from "../fst-save-check.js";
import { noCheckText } from "./health.js";
import { deltaPlaces, refusalText, sortBatch } from "../../lib/fst/save-batch.js";
import { unblockLines } from "../../lib/mend.js";
import { resolveProject } from "../../lib/resolve-project.js";
import { problemLine } from "../../lib/save-gate.js";
import type { OpLabel } from "../../lib/fst/write-request.js";
import { diff } from "../../lib/transport/fst-differ.js";
import { isStaleBaseError } from "../../lib/transport/projects.js";
import type { DescriptDocument } from "../../lib/types.js";

/** What the backend holds, and the head it holds it at. */
export interface Cursor {
  doc: DescriptDocument;
  headRef: string;
  serverIndex: number;
}

export interface ToSave {
  op: OpLabel;
  seq: number;
  doc: DescriptDocument;
  /** it mends what the project had, or takes such a mend back: what was there before does not stop it */
  oldFindingsOk?: boolean;
}

/** What a reader is told of an edit that is not there any more: in one line, and in full. */
export interface Said {
  error: string;
  why?: string;
}

export interface Saved {
  cursor: Cursor;
  /** how many of the batch the backend now holds */
  saved: number;
  /** the save gate refuses `edit`, one of the batch. `text`: what to say when `undone` edits go with it */
  refused?: { edit: ToSave; text: (undone: number) => Said };
}

/** Nothing of the batch was saved. */
export class SaveFailed extends Error {
  constructor(
    readonly said: Said,
    /** somebody else has moved the head */
    readonly staleBase = false,
  ) {
    super(said.error);
  }
}

export interface Saver {
  /** The document an edit is about to save, as it is saved (a test can have it broken). */
  prepare(doc: DescriptDocument): DescriptDocument;
  /** Save as many of `batch` as may be: the last holds every edit before it. Throws `SaveFailed`. */
  save(projectId: string, from: Cursor, batch: readonly ToSave[]): Promise<Saved>;
}

export function saver(backend: FstBackend, check: Pick<SaveCheck, "check">): Saver {
  const send = async (projectId: string, from: Cursor, doc: DescriptDocument, ops: OpLabel[], checked: { from: DescriptDocument; delta: ReturnType<typeof diff> }): Promise<Cursor> => {
    // the check's own delta, unless the document it was made from was not saved
    const delta = checked.from === from.doc ? checked.delta : diff(from.doc, doc);
    if (delta === undefined) return { ...from, doc }; // an edit and its undo that waited together
    const { newHeadRef, newServerIndex } = await backend.persist({
      projectId,
      originalDoc: from.doc,
      editedDoc: doc,
      delta,
      headRef: from.headRef,
      serverIndex: from.serverIndex,
      // The project's own log then says what it was: a rebuild keeps an FST spread and would lose an FST
      // cut (lib/episode/stage.ts).
      note: { ops: ops.map((op) => `fst:${op}`) },
    });
    return { doc, headRef: newHeadRef, serverIndex: newServerIndex };
  };

  return {
    prepare: (doc) => (backend instanceof LocalBackend ? backend.outgoing(doc) : doc),
    save: async (projectId, from, batch) => {
      const last = batch[batch.length - 1];
      try {
        const t0 = Date.now();
        const { good, bad } = await sortBatch([...batch], (s) => check.check(s.doc, s.oldFindingsOk ? { oldFindingsOk: true } : undefined));
        const t1 = Date.now();
        let cursor = from;
        if (good) {
          const ops = batch.slice(0, good.at + 1).map((s) => s.op);
          cursor = await send(projectId, from, batch[good.at].doc, ops, good.verdict);
          console.log(`   ⏱ ${ops.join(" + ")}: check ${t1 - t0}ms · persist ${Date.now() - t1}ms (background)`);
        }
        const saved = good ? good.at + 1 : 0;
        if (!bad) return { cursor, saved };
        const edit = batch[bad.at];
        const { op, seq, doc } = edit;
        const { problems } = bad.verdict;
        console.error(
          `[save-refused] ${op} (seq ${seq}): the save gate refuses the document; not sent\n   problems:\n${problems.map((p) => `     ${problemLine(p)}`).join("\n")}\n   changed since the last save:\n${deltaPlaces(diff(cursor.doc, doc)).map((x) => `     ${x}`).join("\n")}`,
        );
        return { cursor, saved, refused: { edit, text: (undone) => refusalText(problems, doc, undone, problems.some((p) => p.old) ? unblockLines(resolveProject(structuredClone(cursor.doc)), projectId, { inEditor: true }) : []) } };
      } catch (err) {
        console.error(`[persist] ${last.op}:`, err);
        if (err instanceof CheckUnavailable) throw new SaveFailed({ error: "⚠ edit undone: the save check is not running", why: noCheckText(err.message) });
        throw new SaveFailed({ error: `save to Descript failed (${String((err as Error).message)}) — timeline reverted to the last saved state` }, isStaleBaseError(err));
      }
    },
  };
}
