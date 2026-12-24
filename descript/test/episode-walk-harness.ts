/**
 * episode-walk-harness.ts — an episode in memory: its document, sources and draft, and the checks
 * the walk (episode-walk.test.ts) makes after every step.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import { pushVerdict } from "../cli/comp-roundtrip.js";
import { buildComposition } from "../lib/build/build-composition-edits.js";
import { locateSegments } from "../lib/build/build-composition.js";
import { buildSegments, draftModel } from "../lib/build/draft-model.js";
import { twinCopies } from "../lib/comp-roundtrip/across.js";
import { planDraft, type DraftPlan } from "../lib/comp-roundtrip/apply-draft.js";
import { pullBare } from "../lib/comp-roundtrip/pull-bare.js";
import { markersByTau, pullComp } from "../lib/comp-roundtrip/pull.js";
import { findComp } from "../lib/comp-edits.js";
import { applyPush, planPush, type PushResult } from "../lib/comp-roundtrip/push.js";
import { isActiveAudioTau } from "../lib/coordinate-clock.js";
import { resolveProject, sequenceLabel } from "../lib/doc-helpers.js";
import { dumpComposition } from "../lib/dump.js";
import { chainLinks, syncSource } from "../lib/episode/chain-check.js";
import { pullComposition, type Pull } from "../lib/episode/comp-plays.js";
import { sinceRecord, type Since } from "../lib/episode/step-record.js";
import { HESITATIONS } from "../lib/filler-detect.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { Edit } from "../lib/store/types.js";
import { asSeq } from "../lib/clock-types.js";
import { pieceOf } from "../lib/clip-piece.js";
import { distributeToTracks, keepUnplayableEdits, liftCleanToSTT, preflightGate } from "../lib/clean-into-descript.js";
import { setTrackWordsEdit } from "../lib/recording-words.js";
import { spreadEditsFromPlan } from "../lib/spread-edits.js";
import { rebuildSequenceFromTracks } from "../lib/store/sequence-alignment.js";
import { rebuildsForTracks } from "../lib/track-sequences.js";
import { pickSequence, sourceMarkdown } from "../lib/episode/sequence-markdown.js";
import { readingOf, unlabelledSource, type Source, type Sources } from "../lib/episode/sources.js";
import type { DescriptDocument, ResolvedProject, ResolvedSequence, Tau } from "../lib/types.js";
import { wordKeys } from "../lib/word-key.js";
import { backupDoc, FIXTURES } from "./fixture-docs.js";

export const COMP = "draft6";

export interface Episode {
  doc: DescriptDocument;
  sources: Sources<string>;
  draft: string;
  /** `--speakers`, when the voices are not the fixture's own */
  voices?: ReadonlyMap<string, string>;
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
    sources: [at({ sequence: "Adam and Gwyn" }), at({ sequence: "Narration", unlabelled: true })],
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

const NARRATION = /^narration$|^narration_enhanced|^Adam narration$/i;

/** The document before the narration was recorded: its sequence, recording, track and voice taken out.
 *  `put` gives them back, as adding the sequence in Descript would. */
export function takeNarrationOut(doc: DescriptDocument): (doc: DescriptDocument) => void {
  const out = <T extends object>(list: T[], name: (x: T) => string | undefined): T[] => {
    const gone = list.filter((x) => NARRATION.test(name(x) ?? ""));
    for (const x of gone) list.splice(list.indexOf(x), 1);
    return gone;
  };
  const named = (x: { name?: string }) => x.name;
  const refs = out(doc.mediaLibrary.mediaRefs, (r) => r.displayName);
  const transcripts = out(doc.transcripts, named);
  const scenes = out(doc.sequenceScenes ?? [], named);
  const voices = out(doc.voices ?? [], named);
  if (refs.length !== 2 || transcripts.length !== 2 || scenes.length !== 1 || voices.length !== 1) throw new Error("the narration is not where it was in the fixture");
  return (to) => {
    to.mediaLibrary.mediaRefs.push(...structuredClone(refs));
    to.transcripts.push(...structuredClone(transcripts));
    (to.sequenceScenes ??= []).push(...structuredClone(scenes));
    (to.voices ??= []).push(...structuredClone(voices));
  };
}

const VOICES = new Map([["adam", "Adam"], ["gwyn", "Gwyn"], ["narrator", "Adam narration"]]);

/** `descript build --replace`, offline: the speakers given, no model asked, edges from the words. */
export async function build(ep: Episode): Promise<Episode> {
  const project = resolveProject(structuredClone(ep.doc));
  // the composition being replaced is no evidence of which takes were struck
  const old = project.doc.compositions.filter((c) => c.name === COMP);
  const base = old.length ? applyEdits(project, old.map((c) => ({ type: "deleteComposition" as const, compositionId: c.id }))) : project;
  const segments = buildSegments(ep.draft);
  const refOf = (s: Source) => pickSequence(base, s.sequence).mediaRef.id, bare = unlabelledSource(ep.sources);
  const episode = { refs: new Set(ep.sources.map(refOf)), ...(bare ? { unlabelled: refOf(bare) } : {}) };
  const located = await quiet(() => locateSegments(segments, base.sequences, base.tracks, base.compositions, base.voiceMap, new Map([...(ep.voices ?? VOICES)].filter(([, v]) => base.voiceMap.voices.some((x) => x.name === v))), { episode }));
  const { edit } = await quiet(() => buildComposition(segments, located, base, COMP));
  return { ...ep, doc: applyEdits(base, [edit]).doc };
}

async function quiet<T>(run: () => T | Promise<T>): Promise<T> {
  const { log, warn } = console;
  console.log = console.warn = () => {};
  try {
    return await run();
  } finally {
    Object.assign(console, { log, warn });
  }
}

export const tausOf = (doc: DescriptDocument): Tau[] => doc.compositions.find((c) => c.name === COMP)?.timeline.superTau.taus ?? [];

/** `descript pull`: the draft made to follow the composition. */
export async function pull(ep: Episode): Promise<Pull> {
  return pullComposition(structuredClone(ep.doc), ep.sources, COMP, ep.draft);
}

export const planOf = (ep: Episode): Promise<DraftPlan> => planDraft(resolveProject(structuredClone(ep.doc)), ep.sources, COMP, ep.draft);

export interface Applied { after: Episode; plan: DraftPlan; result: PushResult }

/** What was changed since the two were in step on `recorded`, as `apply` and `pull` ask it. */
export const since = (ep: Episode, recorded: string): Promise<Since> => sinceRecord(ep.doc, ep.sources, COMP, recorded, ep.draft);

/** `descript apply --restore`: the composition made to follow the draft, or why the command would not.
 *  `recorded`: the draft the two were last in step with. */
export async function tryApply(ep: Episode, recorded?: string): Promise<Applied | { refused: string[] }> {
  const project = resolveProject(structuredClone(ep.doc));
  const plan = await planDraft(project, ep.sources, COMP, ep.draft, recorded);
  if (plan.asPush.unplaced.length) return { refused: plan.asPush.unplaced.map((u) => `${u.words.join(" ")}: ${u.why}`) };
  const result = applyPush(project, plan.map, plan.plan);
  const said = pushVerdict(plan.plan, result, twinCopies(plan.map, result.pulled), false);
  if (said.refusals.length) return { refused: [...said.refusals, ...said.lines.filter((l) => l.includes("✗")), ...plan.plan.refusals.map((r) => `${r.words.join(" ")}: ${r.why}`)] };
  return { after: { ...ep, doc: result.project.doc }, plan, result };
}

/** An apply that has to go through. */
export async function apply(ep: Episode): Promise<Applied> {
  const done = await tryApply(ep);
  if ("refused" in done) throw new Error(`apply refused: ${done.refused.join("\n")}`);
  return done;
}

/** Every clip of `before` but those named is in `after`, byte for byte and in the same order. */
export function expectOthersSame(before: DescriptDocument, after: DescriptDocument, touched: ReadonlySet<string> = new Set()): void {
  const kept = tausOf(before).filter((t) => !touched.has(t.id));
  const ids = new Set(kept.map((t) => t.id));
  expect(tausOf(after).filter((t) => ids.has(t.id)).map((t) => JSON.stringify(t))).toEqual(kept.map((t) => JSON.stringify(t)));
}

/** The words that are heard, off the clips themselves. */
export const heard = (doc: DescriptDocument): string[] => tausOf(doc).filter(isActiveAudioTau).flatMap((t) => wordKeys(t.text.string));

export const speech = (md: string): string[] => draftModel(md).lines.flatMap((l) => l.pieces.flatMap((p) => p.words.map((w) => w.norm)));
const noFillers = (ws: string[]) => ws.filter((w) => !HESITATIONS.has(w));

/** A stand-in for the episode-format tool, for every step: each kept piece is, letter for letter, in its source. */
export function expectCleanCut(ep: Episode, apart: readonly number[] = []): void {
  const flat = (s: Source) => {
    const lines = draftModel(s.transcript).lines.map((l) => l.pieces.map((p) => p.text).join(" "));
    return readingOf(s).voice ? [lines.join(" ")] : lines;
  };
  for (const l of draftModel(ep.draft).lines.filter((x) => !apart.includes(x.first))) {
    const lines = ep.sources.filter((s) => l.kind === "quote" ? !s.unlabelled : s.unlabelled).flatMap(flat);
    if (lines.length) for (const p of l.pieces) expect(lines.some((t) => t.toLowerCase().includes(p.text.toLowerCase())), `line ${l.first} is no cut: ${p.text}`).toBe(true);
  }
}

/** What must hold after every step: check passes, every reader gives what is heard, headings are all there. */
export async function expectInStep(ep: Episode): Promise<void> {
  const links = await chainLinks(structuredClone(ep.doc), { sources: ep.sources, comps: [{ name: COMP, draft: ep.draft }] });
  expect(links.filter((l) => l.verdict !== "ok")).toEqual([]);
  expectCleanCut(ep);
  const p = await pull(ep);
  expect(p.draft).toBe(ep.draft);
  expect((await planOf(ep)).inStep, "apply has something to do").toBe(true);
  // the readers
  const project = resolveProject(structuredClone(ep.doc));
  const said = heard(ep.doc);
  const text = tausOf(ep.doc).filter((t) => !isActiveAudioTau(t) && !t.isBlocked).flatMap((t) => wordKeys(t.text?.string ?? ""));
  expect(p.apart.filter((a) => a.why === "text").flatMap((a) => wordKeys(a.text))).toEqual(text);
  if (!text.length) expect(noFillers(speech(ep.draft))).toEqual(noFillers(said));
  const bare = unlabelledSource(ep.sources);
  const narration = bare && project.sequences.find((s) => sequenceLabel(s) === bare.sequence);
  const pulled = await pullBare(project, pullComp(project, COMP), ep.sources);
  expect(speech(pulled.markdown)).toEqual(said);
  // comp-push reads it back as no edit at all
  const back = applyPush(project, pulled.map, planPush(project, pulled.map, pulled.markdown));
  expect([back.touched.size, back.moves, back.headings]).toEqual([0, 0, []]);
  const dumped = dumpComposition(structuredClone(ep.doc), COMP, narration ? { unlabelledRef: narration.mediaRef.id } : {}).markdown;
  expect(speech(dumped).length).toBe(said.length + text.length);
  for (const md of [pulled.markdown, dumped]) expect(headings(md)).toEqual(headings(ep.draft));
}

export const headings = (md: string): string[] => draftModel(md).segments.flatMap((s) => (s.type === "heading" ? [s.text] : []));

/** The sources whose speakers are labelled. */
export const labelledSources = <T>(sources: Sources<T>): Source<T>[] => sources.filter((s) => !s.unlabelled);

/** The sources the draft and composition are held to, with the narration's sequence among them. */
export function withNarration(ep: Episode, put: (doc: DescriptDocument) => void): Episode {
  const doc = structuredClone(ep.doc);
  put(doc);
  const source = { sequence: "Narration", unlabelled: true as const };
  return { ...ep, doc, sources: [...ep.sources, { ...source, transcript: sourceMarkdown(structuredClone(doc), source) }] };
}

/** `descript replace-sequence-transcript`: a transcript file's words put on its sequence. */
export function pushTranscript(ep: Episode, source: Source, cleaned: string): Episode {
  const project = resolveProject(structuredClone(ep.doc));
  const of = (p: ResolvedProject) => pickSequence(p, source.sequence);
  rebuildSequenceFromTracks(project, of(project));
  const rolled = resolveProject(project.doc);
  const seq = of(rolled);
  const ids = new Map([...rolled.voiceMap.byId].map(([id, name]) => [name.trim().toLowerCase(), id]));
  const lift = keepUnplayableEdits(liftCleanToSTT(seq.formattedWords, cleaned, { resolveSpeaker: (l) => ids.get(l.trim().toLowerCase()) }), seq);
  const { errors } = preflightGate(lift, {});
  if (errors.length) throw new Error(errors.join("\n"));
  const updates = distributeToTracks(lift, seq);
  const { doc } = applyEdits(rolled, [...updates.map((u) => setTrackWordsEdit(u.track, u.words)), ...rebuildsForTracks(rolled, new Set(updates.map((u) => u.trackMediaRefId)))]);
  return { ...ep, doc };
}

/** `descript sync`: each transcript, and the draft, made to follow its sequence. */
export function sync(ep: Episode): Episode {
  let { sources, draft } = ep;
  for (let i = 0; i < sources.length; i++) {
    const source = sources[i];
    const r = syncSource(sources, source, sourceMarkdown(structuredClone(ep.doc), source), [draft]);
    ({ sources } = r);
    draft = r.cut[0].draft;
  }
  return { ...ep, sources, draft };
}

/** A second of silence put into the interview at `at`, on both tracks: what a crosstalk spread does. */
export function openSeam(ep: Episode, at: number, d = 1): Episode {
  const project = resolveProject(structuredClone(ep.doc));
  const r = spreadEditsFromPlan(project, { first: "Adam", second: "Gwyn", pFirst: asSeq(at), pSecond: asSeq(at), d });
  if ("reason" in r) throw new Error(r.reason);
  return { ...ep, doc: applyEdits(project, r.edits).doc };
}

/** The clip whose words include `words`, and cuts of it as FST makes them. */
export function clipSaying(doc: DescriptDocument, words: string): Tau {
  const tau = tausOf(doc).find((t) => wordKeys(t.text.string).join(" ").includes(wordKeys(words).join(" ")));
  if (!tau) throw new Error(`no clip says: ${words}`);
  return tau;
}

export function editClips(ep: Episode, edits: (project: ResolvedProject) => Edit[]): Episode {
  const project = resolveProject(structuredClone(ep.doc));
  return { ...ep, doc: applyEdits(project, edits(project)).doc };
}

/** Cut the clip that says `words` down to its first `keep` words. */
export const trimClip = (ep: Episode, words: string, keep: number): Episode =>
  editClips(ep, (project) => {
    const tau = clipSaying(ep.doc, words), a = tau.audioSegment;
    const seq = project.sequences.find((s) => s.mediaRef.id === a?.mediaRefId);
    if (!a || !seq) throw new Error("a clip of no sequence");
    const said = seq.formattedWords.filter((w) => (w.startTime + w.endTime) / 2 >= a.offset && (w.startTime + w.endTime) / 2 < a.offset + a.duration);
    const end = (said[keep - 1].endTime + said[keep].startTime) / 2;
    return [{ type: "replaceTau", tauId: tau.id, newTaus: [pieceOf(a, a.offset, end - a.offset)] }];
  });

/** The composition's markers as `setMarkers` takes them, changed as a hand would. */
export interface MarkerAt { tauId: string; text: string; location?: number; id?: string }
export const editMarkers = (ep: Episode, change: (markers: MarkerAt[]) => MarkerAt[]): Episode =>
  editClips(ep, (project) => {
    const rc = findComp(project, COMP), byTau = markersByTau(rc);
    const now = rc.taus.flatMap((t) => (byTau.get(t.id) ?? []).map((m): MarkerAt => ({ id: m.id, text: m.text, tauId: t.id, location: m.location })));
    const compositionId = rc.composition.id;
    return [{ type: "setMarkers", compositionId, markers: change(now) }, { type: "sortCompositionComponents", compositionId, track: "noAudioTrack" }];
  });

export const cutClip = (ep: Episode, words: string): Episode => editClips(ep, () => [{ type: "replaceTau", tauId: clipSaying(ep.doc, words).id, newTaus: [] }]);
