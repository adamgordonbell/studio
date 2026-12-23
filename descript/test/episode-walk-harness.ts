/**
 * episode-walk-harness.ts — an episode in memory: its document, sources and draft, and the checks
 * the walk (episode-walk.test.ts) makes after every step.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveProject } from "../lib/doc-helpers.js";
import { sourceMarkdown } from "../lib/episode/sequence-markdown.js";
import type { Source, Sources } from "../lib/episode/sources.js";
import type { DescriptDocument, ResolvedSequence, Tau } from "../lib/types.js";
import { wordKeys } from "../lib/word-key.js";
import { backupDoc, FIXTURES } from "./fixture-docs.js";

export const COMP = "draft6";

export interface Episode {
  doc: DescriptDocument;
  sources: Sources<string>;
  draft: string;
}

let kept: Promise<string> | undefined;

/** A part of episode 125: its document (your own copy), its transcripts as sync writes them, its draft. */
export async function episode125(): Promise<Episode & { stray: Tau }> {
  kept ??= backupDoc("125/125.debackup").then((d) => JSON.stringify(d));
  const doc = JSON.parse(await kept) as DescriptDocument;
  const at = (s: Omit<Source, "transcript">): Source => ({ ...s, transcript: sourceMarkdown(structuredClone(doc), s) });
  const voice = [...resolveProject(structuredClone(doc)).mediaRefById.values()].find((m) => m.displayName?.startsWith("regenerate"));
  if (!voice) throw new Error("the fixture has no AI voice recording");
  const said = doc.transcripts?.find((t) => t.transcriptVoiceoverRefId === voice.id);
  const base = structuredClone(doc.compositions[0].timeline.superTau.taus[0]);
  const text = (said?.timeline?.superTau?.taus ?? []).map((t) => t.text?.string ?? "").join("").trim();
  const stray = { ...base, text: { ...base.text, string: `${text}\n` }, audioSegment: { ...base.audioSegment, mediaRefId: voice.id, offset: 0, duration: 1 } } as unknown as Tau;
  return {
    doc,
    stray,
    sources: {
      interviews: [at({ role: "interview", sequence: "Adam and Gwyn" })],
      narration: at({ role: "narration", sequence: "Narration" }),
    },
    draft: readFileSync(join(FIXTURES, "125", "draft6.md"), "utf8"),
  };
}

/** Where a sentence is said on a sequence's clock, the time nearest `at`. */
export function saidAt(seq: ResolvedSequence, sentence: string, at: number): [number, number] {
  const want = wordKeys(sentence);
  const words = seq.formattedWords.flatMap((w) => wordKeys(w.bare).map((n) => ({ n, s: w.startTime as number, e: w.endTime as number })));
  const hits = words.flatMap((_, i) => (want.every((n, k) => words[i + k]?.n === n) ? [[words[i].s, words[i + want.length - 1].e] as [number, number]] : []));
  const hit = hits.sort((a, b) => Math.abs(a[0] - at) - Math.abs(b[0] - at))[0];
  if (!hit) throw new Error(`not on the tape: ${sentence}`);
  return hit;
}

/** Slide the clip that says `sentence` onto another take of it, as a hand would. */
export function retime(doc: DescriptDocument, seq: ResolvedSequence, sentence: string, at: number): void {
  const [s0, s1] = saidAt(seq, sentence, at);
  const text = wordKeys(sentence).join(" ");
  const tau = doc.compositions[0].timeline.superTau.taus.find((t) => t.audioSegment?.mediaRefId === seq.mediaRef.id && wordKeys(t.text.string).join(" ").includes(text));
  if (!tau?.audioSegment) throw new Error(`no clip says: ${sentence}`);
  Object.assign(tau.audioSegment, { offset: s0 - 0.02, duration: s1 - s0 + 0.04 });
}
