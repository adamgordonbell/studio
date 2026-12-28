/**
 * editor-or-direct.ts — which way a command saves that can do both: through the editor server, when that has the
 * project open, or to Descript itself.
 *
 *   in      the project, as typed or by its id
 *   out     how the editor stands, when it has that project open; null when it does not
 *   owns    when the answer is neither: then the command ends, with the reason
 *   not     the edit, nor the asking after it (cli/fst-client.ts)
 *
 * A save made behind an open editor leaves its page on a document that is no more, and blocks it. So "there is no
 * editor" has to be known, not guessed from a server that is slow, ill or on its way back.
 */
import type { ApiErrorBody } from "../lib/fst/routes.js";
import { Refused } from "../lib/refused.js";
import { readLastOpen } from "./fst/last-open.js";
import { baseUrl, type Standing } from "./fst-client.js";

export interface Patience {
  /** how long a server may take to answer */
  answer: number;
  /** how long one that had the project last may be away: it starts again by itself when its code changes */
  away: number;
}
const PATIENCE: Patience = { answer: 10_000, away: 30_000 };
const AGAIN_MS = 1000;

/** "bad port": one of those `fetch` never asks, which is how a test says that there is no editor. */
const nobodyListens = (e: unknown): boolean => {
  const { cause } = e as { cause?: { code?: string; message?: string } };
  return cause?.code === "ECONNREFUSED" || cause?.message === "bad port";
};

/** It was waited for once and did not come back. */
let gone = false;

export async function editorHolding(ref: string, { answer, away }: Patience = PATIENCE): Promise<Standing | null> {
  const stop = (why: string) => new Refused(`Nothing was saved. The editor server at ${baseUrl()} ${why}. A save made behind it would block its page: when it is well again, or stopped, run this again`);
  /** the start of an id will do, as it does elsewhere */
  const named = (id: string | undefined): boolean => id !== undefined && (id === ref || ref.includes(id) || (ref.length >= 6 && id.startsWith(ref)));
  const until = Date.now() + away;
  for (let told = false; ; ) {
    let r: Response, text: string;
    try {
      r = await fetch(`${baseUrl()}/status`, { signal: AbortSignal.timeout(answer) });
      text = await r.text();
    } catch (e) {
      if (!nobodyListens(e)) throw stop(`is there and does not answer (${(e as Error).message})`);
      if (gone || !named(readLastOpen().projectId)) return null;
      if (Date.now() >= until) {
        gone = true;
        return null;
      }
      if (!told) console.error("no editor server answers, and the last one had this project open: waiting to see whether it is only starting again…");
      told = true;
      await new Promise((ok) => setTimeout(ok, AGAIN_MS));
      continue;
    }
    const said = parsed(text);
    // it has none loaded, and goes on trying the one it had
    if (r.status === 503 && said.reason !== undefined) {
      if (named(readLastOpen().projectId)) throw stop(`is trying to load this project, and cannot: ${said.reason}`);
      return null;
    }
    if (!r.ok || said.projectId === undefined) throw stop(`answers ${r.status}: ${said.error ?? text.slice(0, 200)}`);
    if (!named(said.projectId)) return null;
    if (said.restarting) {
      if (Date.now() >= until) throw stop("has the project open and has been about to start again for a while: an edit is still being saved");
      await new Promise((ok) => setTimeout(ok, AGAIN_MS));
      continue;
    }
    if (said.allowWrite === false) throw stop("has the project open and takes no edits (it was started without --allow-write)");
    return { ...said, projectId: said.projectId };
  }
}

const parsed = (text: string): Partial<Standing & ApiErrorBody & { reason: string }> => {
  try {
    return JSON.parse(text) as Partial<Standing & ApiErrorBody & { reason: string }>;
  } catch {
    return {};
  }
};
