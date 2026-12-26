/**
 * shadow.ts — watches the edits made and has each made again as a command (lib/fst/commands/) on a copy, in a
 * worker thread, to find out whether commands do what the editor does. Off unless the server is started with
 * --shadow.
 *
 *   in      the document as opened, and each edit once it is made, recorded and answered
 *   out     a line for each edit in `.fst-shadow/<project>.jsonl`, and on the console for one that did not
 *           come out the same
 *   owns    the worker, what it was sent, and what waits for it. Not the documents: it reads them
 *   not     anything of the edit itself. Nothing here goes back to the page, the log or a save, and nothing
 *           throws: when the worker fails, the watching is off until a project is opened
 *
 * The server's thread pays for the change from one document to the next, which is small, for the two share
 * what the edit did not touch. The whole document is copied once, when a project is opened.
 */
import fs from "node:fs";
import path from "node:path";
import { bundledWorker, type Start, type WorkerPort } from "./bundled-worker.js";
import type { ShadowAsk, ShadowReply } from "./shadow-asks.js";
import type { RealEdit } from "../../lib/fst/commands/shadow.js";
import { fstStateDir } from "../../lib/fst/state-dir.js";
import type { OpLabel } from "../../lib/fst/write-request.js";
import { diff } from "../../lib/transport/fst-differ.js";
import type { DescriptDocument, SequenceScope } from "../../lib/types.js";

export interface EditSeen extends RealEdit {
  projectId: string;
  op: OpLabel;
  seq: number;
  scope?: SequenceScope;
  pre: DescriptDocument;
  after: DescriptDocument;
}

export interface Watcher {
  /** Another document was opened, or the same one again. */
  opened(doc: DescriptDocument): void;
  /** An edit was made. Returns at once. */
  saw(edit: EditSeen): void;
  /** Every edit so far has its line. */
  settled(): Promise<void>;
  close(): void;
}

/** Edits that may wait. One past them is left out, and the next starts the copy again. */
const MOST_WAITING = 20;

export const startShadow: Start<ShadowAsk, ShadowReply> = bundledWorker<ShadowAsk, ShadowReply>("cli/fst/shadow-worker.ts");

export function watcher(start: Start<ShadowAsk, ShadowReply> = startShadow): Watcher {
  let worker: Promise<WorkerPort<ShadowAsk>> | null = null;
  let off: string | null = null;
  /** the document the worker holds once it has read all it was sent */
  let held: DescriptDocument | null = null;
  let lastId = 0;
  /** the edits with no line yet */
  const asked = new Map<number, EditSeen>();
  let work: Promise<unknown> = Promise.resolve();
  /** what `later` has not run yet */
  let waiting = 0;
  const rest: (() => void)[] = [];

  const rested = (): void => {
    if (waiting > 0 || asked.size > 0) return;
    for (const done of rest.splice(0)) void work.then(done);
  };
  const stop = (why: string): void => {
    if (off === null) console.error(`[shadow] off until a project is opened: ${why}`);
    off = why;
    void worker?.then((w) => w.stop(), () => {});
    worker = null;
    held = null;
    asked.clear();
    rested();
  };
  const note = (projectId: string, line: object): void => {
    work = work.then(async () => {
      const dir = fstStateDir("shadow");
      await fs.promises.mkdir(dir, { recursive: true });
      await fs.promises.appendFile(path.join(dir, `${projectId}.jsonl`), `${JSON.stringify(line)}\n`);
    }).catch((e: Error) => console.error(`[shadow] its log could not be written: ${e.message}`));
  };
  const reply = ({ id, verdict, ms }: ShadowReply): void => {
    const e = asked.get(id);
    asked.delete(id);
    if (e) {
      const { at, seq, op, request } = e;
      note(e.projectId, { at, seq, op, ms, ...(verdict.is === "same" ? { is: verdict.is } : { ...verdict, request }) });
      if (verdict.is !== "same" && verdict.is !== "no command") console.error(`[shadow] ${op} (seq ${seq}): ${verdict.is}: ${"where" in verdict ? verdict.where : verdict.why}`);
    }
    rested();
  };
  const post = async (m: ShadowAsk): Promise<void> => {
    const w = (worker ??= start({ reply, gone: stop }));
    (await w).post(m);
  };
  /** Once what is running is done: behind the answer to whoever made the edit, and any request that waits. */
  const later = (run: () => Promise<void>): void => {
    waiting++;
    setImmediate(() => {
      void (async () => {
        try {
          if (off === null) await run();
        } catch (e) {
          stop((e as Error).message);
        } finally {
          waiting--;
          rested();
        }
      })();
    });
  };

  return {
    opened: (doc) => {
      off = null;
      later(async () => {
        held = doc;
        await post({ doc });
      });
    },
    saw: (e) => {
      if (off !== null) return;
      if (asked.size >= MOST_WAITING) {
        note(e.projectId, { at: e.at, seq: e.seq, op: e.op, is: "left out", why: `${MOST_WAITING} edits were waiting` });
        return;
      }
      const id = ++lastId;
      asked.set(id, e);
      later(async () => {
        if (!asked.has(id)) return; // it was off in between
        if (!held) throw new Error("an edit came before the document");
        const moved = held === e.pre ? undefined : diff(held, e.pre), delta = diff(e.pre, e.after);
        held = e.after;
        const { request, at, rows, reverses, scope } = e;
        await post({ id, delta, ...(moved === undefined ? {} : { moved }), ...(scope ? { scope } : {}), edit: { request, at, rows, ...(reverses === undefined ? {} : { reverses }) } });
      });
    },
    settled: () => new Promise((done) => {
      rest.push(done);
      rested();
    }),
    close: () => {
      off = "the server is closing";
      stop(off);
    },
  };
}
