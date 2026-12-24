/**
 * fst-save-check.ts — the save gate (lib/save-gate.ts), asked of every document the FST server is about to
 * save, in a worker thread: what the command line's save refuses, this refuses.
 *
 * A document the app finds invalid still opens and plays, and then the app drops every later edit
 * without a word, so none may be sent. The gate takes 100-250 ms on an episode; on the server's
 * thread that would hold up the waveform and lint requests that follow an edit.
 *
 * What goes to the worker is the change, not the document: the worker keeps its own copy and
 * patches it with the delta the save posts, so what is checked is what Descript will hold.
 * Cloning the document costs the server's thread 30-110 ms an edit; the delta costs nothing, for
 * the save needs it anyway. The document itself is cloned once, when a project is opened.
 *
 * What the document had when it was opened counts as old: the gate says which of those stop a save too.
 */
import { fileURLToPath } from "node:url";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { build } from "esbuild";
import type { Refusal, SaveGateOptions } from "../lib/save-gate.js";
import { diff, type Delta } from "../lib/transport/fst-differ.js";
import type { DescriptDocument } from "../lib/types.js";

/** `doc`: the project as opened, whose problems are the known ones. `delta`: the change from the
 *  last document sent, checked or not. */
export type CheckRequest = { doc: DescriptDocument } | { id: number; delta: Delta; opts?: SaveGateOptions };
/** `problems`: why it may not be saved. An `error` ends the worker's use: its copy may be half patched. */
export type CheckReply = { id: number; problems: Refusal[] } | { error: string };

/** A running worker, as SaveCheck sees one. */
export interface CheckWorker {
  post(m: CheckRequest): void;
  stop(): void;
}
export type StartWorker = (on: { reply: (r: CheckReply) => void; gone: (why: string) => void }) => Promise<CheckWorker>;

/** What a check found. `delta` is `diff(from, the document checked)`. */
export interface Verdict {
  problems: Refusal[];
  from: DescriptDocument;
  delta: Delta;
}

/** No verdict: the worker failed twice running. */
export class CheckUnavailable extends Error {}

/** Far above any check seen (0.35 s): a worker this late is stuck. */
const TIMEOUT_MS = 20_000;

export class SaveCheck {
  /** why there is no check at the moment, after a failed second try; null when it works */
  down: string | null = null;
  private loaded: DescriptDocument | null = null;
  /** the document the worker holds; null when it has not been given one */
  private held: DescriptDocument | null = null;
  private worker: CheckWorker | null = null;
  private asked: { id: number; done: (problems: Refusal[]) => void; failed: (e: Error) => void } | null = null;
  private lastId = 0;
  private line: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly start: StartWorker = startWorker,
    private readonly onChange: () => void = () => {},
    private readonly timeoutMs = TIMEOUT_MS,
  ) {}

  /** A project was opened: its problems are the known ones from here on. Resolves when the worker
   *  has read it, or has been found not to work (`down`). */
  async open(doc: DescriptDocument): Promise<void> {
    this.loaded = doc;
    this.held = null;
    await this.probe();
  }

  /** Try the worker again on the document as opened. */
  async probe(): Promise<void> {
    if (this.loaded) await this.check(this.loaded).catch(() => {});
  }

  /** Why `doc` may not be saved, the project being as it was opened. Rejects with CheckUnavailable when no
   *  worker will say. */
  check(doc: DescriptDocument, opts?: SaveGateOptions): Promise<Verdict> {
    const run = this.line.then(() => this.tryTwice(doc, opts));
    this.line = run.catch(() => {});
    return run;
  }

  /** End the worker; the next check starts another. */
  drop(why: string): void {
    this.worker?.stop();
    this.worker = null;
    this.held = null;
    this.asked?.failed(new Error(why));
  }

  private async tryTwice(doc: DescriptDocument, opts?: SaveGateOptions): Promise<Verdict> {
    for (let attempt = 1; ; attempt++) {
      try {
        const v = await this.ask(doc, opts);
        this.setDown(null);
        return v;
      } catch (e) {
        const why = (e as Error).message;
        console.error(`   ✖ save check: ${why}${attempt === 1 ? " — starting it again" : ""}`);
        this.drop(why);
        if (attempt === 1) continue;
        this.setDown(why);
        throw new CheckUnavailable(why);
      }
    }
  }

  private setDown(why: string | null): void {
    const changed = (why === null) !== (this.down === null);
    this.down = why;
    if (changed) this.onChange();
  }

  private async ask(doc: DescriptDocument, opts?: SaveGateOptions): Promise<Verdict> {
    if (!this.loaded) throw new Error("no document was opened");
    this.worker ??= await this.start({
      reply: (r) => {
        if ("error" in r) this.drop(r.error);
        else if (r.id === this.asked?.id) this.asked.done(r.problems);
      },
      gone: (why) => this.drop(why),
    });
    if (!this.held) {
      this.worker.post({ doc: this.loaded });
      this.held = this.loaded;
    }
    const from = this.held;
    const delta = diff(from, doc);
    const id = ++this.lastId;
    let timer: NodeJS.Timeout | undefined;
    const answer = new Promise<Refusal[]>((done, failed) => {
      this.asked = { id, done, failed };
      timer = setTimeout(() => failed(new Error(`no answer in ${this.timeoutMs / 1000}s`)), this.timeoutMs);
    });
    try {
      this.worker.post({ id, delta, ...(opts ? { opts } : {}) });
      this.held = doc;
      return { problems: await answer, from, delta };
    } finally {
      clearTimeout(timer);
      this.asked = null;
    }
  }
}

let bundle: Promise<string> | undefined;
/** The worker's code, bundled once per process: a worker started again later runs the code this
 *  server started with, whatever has been saved in lib/ since. */
const workerCode = (): Promise<string> =>
  (bundle ??= build({
    entryPoints: [path.join(path.dirname(fileURLToPath(import.meta.url)), "fst-save-check-worker.ts")],
    bundle: true,
    format: "cjs",
    platform: "node",
    write: false,
    // what the rules import works out the folder it is in as it loads; the gate reads no file
    define: { "import.meta.url": JSON.stringify(import.meta.url) },
    logLevel: "silent",
  }).then((r) => r.outputFiles[0].text));

export const startWorker: StartWorker = async (on) => {
  const w = new Worker(await workerCode(), { eval: true, execArgv: [] });
  let stopped = false;
  const gone = (why: string): void => {
    if (!stopped) on.gone(why);
    stopped = true;
  };
  w.on("message", (r: CheckReply) => {
    if (!stopped) on.reply(r);
  });
  w.on("error", (e: Error) => gone(`the worker failed: ${e.message}`));
  w.on("exit", (code) => gone(`the worker exited (${code})`));
  return {
    post: (m) => w.postMessage(m),
    stop: () => {
      stopped = true;
      void w.terminate();
    },
  };
};
