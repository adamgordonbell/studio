/** What the worker of fst-save-check.ts does with each message. Its own file, so a test can run it
 *  without a thread. */
import { appProblems, newAppProblems, type AppProblem } from "../lib/app-validate.js";
import { patch } from "../lib/transport/fst-differ.js";
import type { DescriptDocument } from "../lib/types.js";
import type { CheckReply, CheckRequest } from "./fst-save-check.js";

export function checker(): (m: CheckRequest) => CheckReply | undefined {
  let doc: DescriptDocument | undefined;
  let known: AppProblem[] = [];
  return (m) => {
    try {
      if ("doc" in m) {
        doc = m.doc;
        known = appProblems(doc);
        return undefined;
      }
      if (!doc) throw new Error("a change came before the document");
      if (m.delta !== undefined) doc = patch(doc, m.delta) as DescriptDocument;
      return { id: m.id, problems: newAppProblems(doc, known) };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  };
}
