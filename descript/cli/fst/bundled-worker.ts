/**
 * bundled-worker.ts — a worker thread run from a TypeScript file of cli/.
 *
 *   in      the file, and who is told of its replies and of its end
 *   out     a way to post to it, and to stop it
 *   owns    the thread, and its code: bundled once per process, so that a worker started again later runs the
 *           code this server started with, whatever has been saved in lib/ since
 *   not     what is asked of it
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { build } from "esbuild";

export interface WorkerPort<Ask> {
  post(m: Ask): void;
  stop(): void;
}
export type Start<Ask, Reply> = (on: { reply: (r: Reply) => void; gone: (why: string) => void }) => Promise<WorkerPort<Ask>>;

/** `file`: from descript/, in full, which is how scripts/test-inputs.ts knows that the editor runs it. */
export function bundledWorker<Ask, Reply>(file: string): Start<Ask, Reply> {
  let bundle: Promise<string> | undefined;
  const code = (): Promise<string> =>
    (bundle ??= build({
      entryPoints: [path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", file)],
      bundle: true,
      format: "cjs",
      platform: "node",
      write: false,
      // what the rules import works out the folder it is in as it loads; no worker reads a file
      define: { "import.meta.url": JSON.stringify(import.meta.url) },
      logLevel: "silent",
    }).then((r) => r.outputFiles[0].text));
  return async (on) => {
    const w = new Worker(await code(), { eval: true, execArgv: [] });
    let stopped = false;
    const gone = (why: string): void => {
      if (!stopped) on.gone(why);
      stopped = true;
    };
    w.on("message", (r: Reply) => {
      if (!stopped) on.reply(r);
    });
    w.on("error", (e: Error) => gone(`the worker failed: ${e.message}`));
    w.on("exit", (exit) => gone(`the worker exited (${exit})`));
    return {
      post: (m) => w.postMessage(m),
      stop: () => {
        stopped = true;
        void w.terminate();
      },
    };
  };
}
