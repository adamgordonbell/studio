/**
 * episode-shapes.ts — the episode of the walk (episode-walk-harness.ts) recast: the same tape and
 * nearly the same draft, with other people in its sequences and other labels on its lines. For the
 * tests that an episode is sequences and speakers, whatever they are for.
 */
import { sourceMarkdown } from "../lib/episode/sequence-markdown.js";
import { legalCut } from "../lib/episode/legal-cut.js";
import type { Source, Sources } from "../lib/episode/sources.js";
import type { DescriptDocument } from "../lib/types.js";
import { COMP, episode125, labelledSources, takeNarrationOut, type Episode } from "./episode-walk-harness.js";

const ADAM = "75ffd863-72e6-43b0-9877-1589d2764464", NARRATION = "d03810e3-a885-4d83-ab4b-3938e0b87d61", PAT = "0a7d03c1-0000-4000-8000-0000000000aa";
/** s: before it Sam talks in the second sequence, from it on Pat does */
const PAT_FROM = 2000;

const at = (doc: DescriptDocument, s: Omit<Source, "transcript">): Source => ({ ...s, transcript: sourceMarkdown(structuredClone(doc), s) });
const speak = (doc: DescriptDocument, from: string, to: (t: number) => string): DescriptDocument =>
  JSON.parse(JSON.stringify(doc), (_, x: unknown) => {
    const w = x as { startTime?: number; speaker?: { speakerId?: string } } | null;
    return w && typeof w === "object" && w.speaker?.speakerId === from ? { ...w, speaker: { ...w.speaker, speakerId: to(w.startTime ?? 0) } } : x;
  }) as DescriptDocument;
/** Each bare paragraph under the first of `names` who says it, or as it is. */
const labelled = (draft: string, sources: Sources<string>, names: readonly string[]): string =>
  draft.split("\n\n").map((b) => {
    if (/^(#|>|<!--)/.test(b)) return b;
    const text = b.replace(/\n+$/, "");
    const who = names.find((n) => legalCut(`> ${n}: ${text}`, sources).ok);
    return who ? `> ${who}: ${b}` : b;
  }).join("\n\n");

/** Two hosts in one sequence, two guests in another, every line of the draft labelled. */
export async function twoConversations(): Promise<Episode> {
  const e = await episode125();
  const doc = speak(e.doc, NARRATION, (t) => (t < PAT_FROM ? NARRATION : PAT));
  const voice = doc.voices?.find((v) => v.id === NARRATION);
  if (!voice) throw new Error("the fixture has no such voice");
  doc.voices?.push({ ...voice, id: PAT, name: "Pat" });
  voice.name = "Sam";
  const sources = [at(doc, { sequence: "Adam and Gwyn" }), at(doc, { sequence: "Narration" })];
  return { comp: COMP, doc, sources, draft: labelled(e.draft, sources, ["Sam", "Pat"]), voices: new Map(["Adam", "Gwyn", "Sam", "Pat"].map((n) => [n.toLowerCase(), n])) };
}

/** Adam in the interview and in a sequence he reads alone, labelled the same in both. His read lines are
 *  labelled but for the first two, which stay bare: nobody's (`third` false), or cut from a third sequence,
 *  another reading of the same script. */
export async function oneInTwo(third: boolean): Promise<Episode> {
  const e = await episode125();
  let { doc } = e;
  const put = third ? takeNarrationOut(structuredClone(doc)) : undefined;
  doc = speak(doc, NARRATION, () => ADAM);
  const read = doc.transcripts.find((t) => t.name === "Narration");
  if (!read) throw new Error("the fixture has no such sequence");
  for (const s of [...doc.transcripts, ...(doc.sequenceScenes ?? []), ...doc.mediaLibrary.mediaRefs] as { name?: string; displayName?: string }[]) {
    if (s.name === "Narration") s.name = "Read";
    if (s.displayName === "Narration") s.displayName = "Read";
  }
  if (put) {
    // the same recording and sequence once more, as others: every id in them is a new one
    const again = { mediaLibrary: { mediaRefs: [] }, transcripts: [], sequenceScenes: [], voices: [] } as unknown as DescriptDocument;
    put(again);
    const voices = again.voices ?? [];
    const own = new Set([...again.mediaLibrary.mediaRefs, ...again.transcripts, ...(again.sequenceScenes ?? [])].flatMap((x) => (x as { id?: string }).id ?? []));
    const fresh = JSON.parse([...own].reduce((s, id) => s.replaceAll(id, `${id.slice(0, -4)}bbbb`), JSON.stringify(again))) as DescriptDocument;
    doc.mediaLibrary.mediaRefs.push(...fresh.mediaLibrary.mediaRefs);
    doc.transcripts.push(...fresh.transcripts);
    doc.sequenceScenes?.push(...(fresh.sequenceScenes ?? []));
    doc.voices = [...(doc.voices ?? []).filter((v) => !voices.some((x) => x.id === v.id)), ...voices];
  }
  // his own file is written bare, and data.toml says whose it is
  const alone = at(doc, { sequence: "Read" }), own: Source = { ...alone, transcript: alone.transcript.replace(/^> Adam: /gm, ""), speakers: ["Adam"] };
  const sources = [at(doc, { sequence: "Adam and Gwyn" }), own, ...(third ? [at(doc, { sequence: "Narration", unlabelled: true })] : [])];
  const blocks = e.draft.split("\n\n"), bare = blocks.flatMap((b, i) => (/^(#|>|<!--)/.test(b) ? [] : [i])).slice(0, 2);
  const rest = labelled(e.draft, labelledSources(sources), ["Adam"]).split("\n\n").map((b, i) => (bare.includes(i) ? blocks[i] : b));
  return { comp: COMP, doc, sources, draft: rest.join("\n\n"), voices: new Map([["adam", "Adam"], ["gwyn", "Gwyn"], ...(third ? [["narrator", "Adam narration"] as const] : [])]) };
}

/** The interview with Adam saying a word or two inside Gwyn's sentences, every half a minute or so: what the
 *  fixture's own part of the tape has none of. No line of the walk's draft is asked to fit it. */
export async function interrupted(): Promise<Episode> {
  const e = await episode125();
  const gwyn = e.doc.voices?.find((v) => v.name === "Gwyn")?.id;
  if (!gwyn) throw new Error("the fixture has no such voice");
  const doc = speak(e.doc, gwyn, (t) => (Math.floor(t * 2) % 61 === 0 ? ADAM : gwyn));
  return { ...e, doc, sources: [at(doc, { sequence: "Adam and Gwyn" }), at(doc, { sequence: "Narration", unlabelled: true })], draft: "" };
}
