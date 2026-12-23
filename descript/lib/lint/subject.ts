/**
 * lint/subject.ts — what a finding is about, by id: never by name (two compositions can have one) and
 * never guessed from its payload.
 *
 * Which row a composition shows, which sequence's clock a time is on, what is the same problem in the
 * document before, and what to call the place all follow from it.
 *
 * Bundled into the browser client: types and pure functions only.
 */
import type { SeqRefId } from "../id-types.js";
import type { SceneKind } from "../doc-scenes.js";
import type { DescriptDocument } from "../types.js";
import type { FindingTime } from "./finding-time.js";

/** A list of clips: a composition, a track, a transcript, a pinned layer. */
export type SceneSubject = { [K in SceneKind]: { is: K; id: string } }[SceneKind];
type OneOf<K extends SceneKind> = Extract<SceneSubject, { is: K }>;

export type Subject =
  | { is: "document" }
  /** an id that several things have */
  | { is: "id"; id: string }
  /** a sequence, by its combined media ref */
  | { is: "sequence"; id: SeqRefId }
  /** a recording's stored words, by its media ref (a sequence's combined one too) */
  | { is: "recording"; id: string }
  /** a composition; `part`: the one of its lists or cards that is meant */
  | (OneOf<"composition"> & { part?: string })
  /** a track, by its scene; `sequence` where the finding's time is on that one's clock */
  | (OneOf<"track"> & { sequence?: SeqRefId })
  | OneOf<"transcript" | "pin" | "restorable">
  | { is: "clip"; id: string; of: SceneSubject };

export const compositionSubject = (id: string, part?: string): Subject => ({ is: "composition", id, ...(part === undefined ? {} : { part }) });
export const clipSubject = (id: string, of: SceneSubject): Subject => ({ is: "clip", id, of });
/** A clip of a composition. */
export const compClip = (id: string, compositionId: string): Subject => clipSubject(id, { is: "composition", id: compositionId });

/** The composition it is in; undefined for what no composition holds. */
export function compositionOf(s: Subject): string | undefined {
  const scene = s.is === "clip" ? s.of : s;
  return scene.is === "composition" ? scene.id : undefined;
}

/** The sequence whose clock its sequence times are on, where the subject settles that. */
export const sequenceOf = (s: Subject): SeqRefId | undefined => (s.is === "sequence" ? s.id : s.is === "track" ? s.sequence : undefined);

/** Where a finding is shown when one composition is looked at: with it, whatever is looked at, or not at
 *  all. An error is always shown: Descript refuses the whole document for it. A clip of a track or a
 *  transcript is drawn in no composition. */
export function scopeIn(s: Subject, compositionId: string, severity: "error" | "warn"): "comp" | "global" | "other" {
  if (s.is !== "clip" && s.is !== "composition") return "global";
  return compositionOf(s) === compositionId ? "comp" : severity === "error" ? "global" : "other";
}

/** The subject as text: the same for two findings exactly when they are about the same thing. */
export function subjectKey(s: Subject): string {
  switch (s.is) {
    case "document": return s.is;
    case "clip": return `clip ${s.id} of ${subjectKey(s.of)}`;
    case "composition": return `composition ${s.id}${s.part === undefined ? "" : ` ${s.part}`}`;
    case "id":
    case "sequence":
    case "recording":
    case "track":
    case "transcript":
    case "pin":
    case "restorable": return `${s.is} ${s.id}`;
  }
}

/** What a finding is about, as text, whatever its message says: its subject, which of the rule's findings
 *  there, and its place in the sequence. Not its place in a composition, which moves with every edit upstream. */
export const aboutOf = (f: { subject: Subject; which?: string; at?: FindingTime }): string =>
  [subjectKey(f.subject), f.which ?? "", ...(f.at?.clock === "seq" ? [f.at.t.toFixed(2)] : [])].join("|");

/** What to call it. */
export function subjectLabel(s: Subject, doc: Pick<DescriptDocument, "compositions" | "sequenceScenes" | "mediaLibrary">): string {
  const short = s.is === "document" ? "" : s.id.slice(0, 8);
  const named = (name: string | undefined) => (name ? `"${name}"` : short);
  switch (s.is) {
    case "document": return "the document";
    case "id": return `id ${short}`;
    case "sequence":
    case "recording": {
      const ref = doc.mediaLibrary.mediaRefs.find((r) => r.id === s.id);
      return `${s.is} ${named(ref?.name ?? ref?.displayName)}`;
    }
    case "composition": return `composition ${named(doc.compositions.find((c) => c.id === s.id)?.name)}`;
    case "track": return `track ${named(doc.sequenceScenes?.find((t) => t.id === s.id)?.name)}`;
    case "clip": return `clip ${short} of ${subjectLabel(s.of, doc)}`;
    case "transcript":
    case "pin":
    case "restorable": return `${s.is} ${short}`;
  }
}
