/**
 * save-batch.ts — which of the documents waiting to be saved goes to Descript, and what the user
 * and the log are told when one may not (cli/fst/saver.ts).
 */
import { tauCompStarts } from "../coordinate-clock.js";
import { subjectLabel } from "../lint/subject.js";
import type { Refusal } from "../save-gate.js";
import type { DescriptDocument } from "../types.js";
import { formatTime } from "../utils.js";

/** `good`: the document to save, by its place in the batch, with its verdict. `bad`: the first that
 *  may not be saved; it and everything after it are undone. */
export interface Sorted<V> {
  good?: { at: number; verdict: V };
  bad?: { at: number; verdict: V };
}

/** Check the last of `batch`, which holds every edit before it: when it passes, it alone is saved.
 *  When it does not, the edits before the one at fault are still good, so find that one. */
export async function sortBatch<T, V extends { problems: unknown[] }>(batch: T[], check: (t: T) => Promise<V>): Promise<Sorted<V>> {
  const last = batch.length - 1;
  const verdict = await check(batch[last]);
  if (verdict.problems.length === 0) return { good: { at: last, verdict } };
  let good: Sorted<V>["good"];
  for (let at = 0; at < last; at++) {
    const v = await check(batch[at]);
    if (v.problems.length > 0) return { good, bad: { at, verdict: v } };
    good = { at, verdict: v };
  }
  return { good, bad: { at: last, verdict } };
}

/** Where the thing `p` is about is: a clip's time in a composition, or the scene that has it. */
export function placeOf(doc: DescriptDocument, { id, subject }: Pick<Refusal, "id" | "subject">): string | undefined {
  for (const c of doc.compositions) {
    const taus = c.timeline.superTau.taus;
    const i = taus.findIndex((t) => t.id === id);
    if (i >= 0) return `clip at ${formatTime(tauCompStarts(taus)[i])} in "${c.name}"`;
  }
  const scene = [...(doc.sequenceScenes ?? []), ...(doc.transcripts ?? [])].find((s) => s.timeline.superTau.taus.some((t) => t.id === id));
  if (scene) return `a clip of "${scene.name ?? scene.id}"`;
  return subject && subject.is !== "id" && subject.is !== "document" ? subjectLabel(subject, doc) : undefined;
}

/** What is wrong, in a few words, by who found it. The app's own check says the rest in its message. */
export const BRIEFLY: Readonly<Record<Refusal["by"], string>> = {
  "tau-text-drift": "its text is not its words",
  "doc-duplicate-id": "two things have one id",
  "comp-components-unordered": "its cards or headings are out of order",
  "comp-video-card-no-source": "a video card has no picture",
  "seq-alignment-source-schema": "words do not name the clip they came from",
  structure: "",
  app: "",
};

const SHOWN = 5;

/** The refusal in one line, and in full. `undone`: how many edits go with it. `wayOut`: what mends the damage the
 *  project had (`unblockLines`, lib/mend.ts). */
export function refusalText(problems: readonly Refusal[], doc: DescriptDocument, undone: number, wayOut: readonly string[] = []): { error: string; why: string } {
  const undoing = `⚠ ${undone === 1 ? "edit" : `${undone} edits`} undone: `;
  const more = problems.length - SHOWN;
  const list = [...problems.slice(0, SHOWN).map((p) => p.message), ...(more > 0 ? [`and ${more} more`] : [])];
  if (problems.length > 0 && problems.every((p) => p.old))
    return {
      error: `${undoing}${problems.length} problem${problems.length === 1 ? "" : "s"} the project already had stop${problems.length === 1 ? "s" : ""} every save`,
      why: ["Your edit is not at fault. Nothing can be saved until this is mended. The timeline is back at the last saved state.", ...list, ...wayOut].join("\n"),
    };
  const placed = problems.filter((p) => !p.old).map((p) => ({ p, place: placeOf(doc, p) }));
  const first = placed.find((x) => x.place !== undefined) ?? placed.at(0);
  const brief = first && BRIEFLY[first.p.by];
  return {
    error: `${undoing}Descript would refuse the project${first?.place ? ` · ${first.place}` : ""}${brief ? `: ${brief}` : ""}`,
    why: ["The Descript app would open this document and then drop every edit made in it, or edit the wrong clip, so it was not saved. The timeline is back at the last saved state.", ...list].join("\n"),
  };
}

/** The places a delta (jsondiffpatch) changes, one line each, for the log. */
export function deltaPlaces(delta: unknown, max = 40): string[] {
  const out: string[] = [];
  const walk = (d: unknown, at: string): void => {
    if (Array.isArray(d)) {
      const kind = d.length === 1 ? "added" : d.length === 2 ? "changed" : d[2] === 0 ? "removed" : d[2] === 2 ? "text changed" : "moved";
      out.push(`${at}: ${kind} ${JSON.stringify(d.length === 3 && d[2] === 2 ? d[0] : d).slice(0, 160)}`);
      return;
    }
    if (!d || typeof d !== "object") return;
    for (const [k, v] of Object.entries(d)) if (k !== "_t") walk(v, at ? `${at}.${k}` : k);
  };
  walk(delta, "");
  return out.length > max ? [...out.slice(0, max), `and ${out.length - max} more`] : out;
}
