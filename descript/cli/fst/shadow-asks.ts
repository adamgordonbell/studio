/** What the worker of shadow.ts does with each message. Its own file, so a test can run it without a thread. */
import { Shadow, type RealEdit, type Shadowing, type Verdict } from "../../lib/fst/commands/shadow.js";
import { resolveProject } from "../../lib/resolve-project.js";
import { patch, type Delta } from "../../lib/transport/fst-differ.js";
import type { DescriptDocument, ResolvedProject, SequenceScope } from "../../lib/types.js";

export type ShadowAsk =
  | { doc: DescriptDocument }
  /** `moved`: from the document sent last to the one the edit was made on, when that is another one */
  | { id: number; moved?: Delta; delta: Delta; scope?: SequenceScope; edit: RealEdit };
export interface ShadowReply {
  id: number;
  verdict: Verdict | { is: "failed"; why: string };
  ms: number;
}

export function shadowAsks(shadow: Shadowing = new Shadow()): (m: ShadowAsk) => ShadowReply | undefined {
  let doc: DescriptDocument | undefined;
  let last: { scope: string; project: ResolvedProject } | null = null;
  // `patch` changes the document it is given, and a resolved project keeps hold of its own
  const resolved = (of: DescriptDocument, scope: SequenceScope | undefined): ResolvedProject => resolveProject(structuredClone(of), scope ? { scope } : undefined);
  const forget = (): void => {
    last = null;
    shadow.lost();
  };
  return (m) => {
    if ("doc" in m) {
      ({ doc } = m);
      forget();
      return undefined;
    }
    const t0 = Date.now(), scope = JSON.stringify(m.scope ?? null);
    try {
      if (!doc) throw new Error("an edit came before the document");
      if (m.moved !== undefined) doc = patch(doc, m.moved) as DescriptDocument;
      if (m.moved !== undefined || last?.scope !== scope) forget();
      const pre = last?.project ?? resolved(doc, m.scope);
      if (m.delta !== undefined) doc = patch(doc, m.delta) as DescriptDocument;
      const after = resolved(doc, m.scope);
      last = { scope, project: after };
      return { id: m.id, verdict: shadow.see(pre, after, m.edit), ms: Date.now() - t0 };
    } catch (e) {
      forget();
      return { id: m.id, verdict: { is: "failed", why: e instanceof Error ? (e.stack ?? e.message) : String(e) }, ms: Date.now() - t0 };
    }
  };
}
