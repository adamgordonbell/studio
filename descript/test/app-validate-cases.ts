/**
 * app-validate-cases.ts — one change each to a document the Descript app accepts, and what the
 * app says of the result. The verdicts are the app's own (build 157.0.13, run offline): the
 * oracle test asks the app again whenever its bundles are at hand, and the plain test holds our
 * port to them without it.
 */
import { backupDoc } from "./fixture-docs.js";
import { sliceOf, WHOLE } from "./ui-edit-slice.js";
import type { AlignmentWord, Composition, DescriptDocument, Tau } from "../lib/types.js";

/** Every fixture the app has a verdict on. Undefined is accepted. */
export const FIXTURE_VERDICTS: Record<string, string | undefined> = {
  "112/112.debackup": undefined,
  "116/116.debackup": undefined,
  "120/120-blank.debackup": undefined,
  "120/120-simple.debackup": undefined,
  "120/120-full.debackup": undefined,
  // two transcripts whose text was never filled in
  "120/120-sequence.debackup": "Document has corrupt text/audio alignment data.",
  "120/120-sequence-small.debackup": "Document has corrupt text/audio alignment data.",
  // stripped to a test document: its compositions have no cards
  "ui-edit": "Composition has tau but no card",
};

const CORRUPT = "Document has corrupt text/audio alignment data.";
const ORDER = "Components are in incorrect order";

/** The cases reach into corners our types do not cover, and break what they do. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;

const taus = (c: Composition): Tau[] => c.timeline.superTau.taus;
const comp = (d: DescriptDocument): Composition => d.compositions.find((c) => c.name === "draft1")!;
const refOf = (d: DescriptDocument, t: Tau): Loose => d.mediaLibrary.mediaRefs.find((r) => r.id === t.audioSegment?.mediaRefId);
/** A clip in the middle of the draft with several words, struck or not. */
const clip = (d: DescriptDocument, struck = false): Loose =>
  taus(comp(d)).filter((t) => !!t.isBlocked === struck && t.audioSegment?.mediaRefId && /^[A-Za-z]+ [a-z]+ [a-z]+ [a-z]+/.test(t.text.string))[3];
const setText = (t: Tau, f: (s: string) => string) => (t.text = { ...t.text, string: f(t.text.string) });
const words = (d: DescriptDocument, t: Tau): AlignmentWord[] => refOf(d, t).voiceover!.metadata.alignment;
/** The index of the clip's third word in its recording. */
const third = (d: DescriptDocument, t: Tau) => words(d, t).findIndex((w) => w.startTime >= t.audioSegment!.offset) + 2;
const markers = (d: Loose) => comp(d).timeline.noAudioTrack!.components as Loose[];
const effect = (id: string) => ({ id, type: "com.descript.volume", keyframes: [], isDisabled: false });

/** A copy of the document for a case to change: `structuredClone`, but its alignment words, most
 *  of what a document holds, are copied one level deep, which is ten times as fast. */
export function copyDoc(doc: DescriptDocument): DescriptDocument {
  const refs = doc.mediaLibrary.mediaRefs as Loose[];
  const light = refs.map((r) => (r.voiceover?.metadata ? { ...r, voiceover: { ...r.voiceover, metadata: { ...r.voiceover.metadata, alignment: undefined } } } : r));
  const out = structuredClone({ ...doc, mediaLibrary: { ...doc.mediaLibrary, mediaRefs: light } }) as DescriptDocument;
  refs.forEach((r, i) => {
    const words = r.voiceover?.metadata?.alignment as AlignmentWord[] | undefined;
    if (words) (out.mediaLibrary.mediaRefs[i] as Loose).voiceover.metadata.alignment = words.map((w) => ({ ...w }));
  });
  return out;
}

/** Episode 116 cut to one of everything the cases touch: the start of `draft1` and a second
 *  composition, with the tracks, transcripts and recordings those play. The whole episode under
 *  RUN_EXACT, whose verdicts are the app's; here each case must give the same one. */
export async function caseDoc(): Promise<DescriptDocument> {
  const whole = await backupDoc("116/116.debackup");
  if (WHOLE) return whole;
  const doc = whole as Loose; // read from the file for us
  const refs = (scenes: Loose[]) => new Set(scenes.flatMap((s) => s.timeline.superTau.taus).map((t: Tau) => t.audioSegment?.mediaRefId as string | undefined));
  const cut = comp(doc);
  const later = new Set(taus(cut).splice(KEPT_CLIPS).map((t) => t.id as string));
  const marks = cut.timeline.noAudioTrack as Loose;
  marks.components = marks.components.filter((c: Loose) => !later.has(c.tauAnchor.tauId));
  doc.compositions = [cut, doc.compositions.find((c: Composition) => c.name === "Clips from draft1")];

  const played = refs(doc.compositions);
  const sequence = doc.mediaLibrary.mediaRefs.find((r: Loose) => played.has(r.id) && r.audio?.trackSceneIds?.length);
  doc.sequenceScenes = doc.sequenceScenes.filter((s: Loose) => sequence.audio.trackSceneIds.includes(s.id));
  const used = new Set([...played, ...refs(doc.sequenceScenes)]);
  doc.mediaLibrary.mediaRefs = doc.mediaLibrary.mediaRefs.filter((r: Loose) => used.has(r.id));
  doc.transcripts = doc.transcripts.filter((s: Loose) => [...refs([s])].every((id) => used.has(id)));
  const left = new Set([...doc.compositions, ...doc.transcripts, ...doc.mediaLibrary.mediaRefs].map((x: Loose) => x.id as string));
  const prune = (f: Loose): Loose => ({ ...f, items: f.items.filter((i: Loose) => i.items || left.has(i.id ?? i)).map((i: Loose) => (i.items ? prune(i) : i)) });
  for (const k of Object.keys(doc)) if (/^root.*Folder$/.test(k)) doc[k] = prune(doc[k]);

  // the words the clips left play, on whichever recording's clock, back to the pause before each
  const said: [number, number][] = doc.mediaLibrary.mediaRefs.flatMap((r: Loose) => r.voiceover?.metadata?.alignment ?? [])
    .map((w: AlignmentWord) => [w.startTime - 0.05, w.endTime + 0.05]).sort((a: number[], b: number[]) => b[1] - a[1]);
  const pauseBefore = (t: number) => said.reduce((at, [s, e]) => (s <= at && at <= e ? s - 0.001 : at), t);
  const spans = doc.compositions.flatMap((c: Composition) => taus(c)).filter((t: Tau) => t.audioSegment?.mediaRefId)
    .map((t: Tau): [number, number] => [pauseBefore(t.audioSegment!.offset), t.audioSegment!.offset + t.audioSegment!.duration])
    .sort((a: number[], b: number[]) => a[0] - b[0])
    .reduce((out: [number, number][], [a, b]: [number, number]) => {
      const last = out.at(-1);
      if (last && a <= last[1]) last[1] = Math.max(last[1], b);
      else out.push([a, b]);
      return out;
    }, []);
  return sliceOf(doc, spans);
}
const KEPT_CLIPS = 127; // to the fourth struck clip with words, which `clip` picks

export interface Case {
  name: string;
  change: (d: Loose) => void;
  /** the start of the app's error; undefined when it accepts the document */
  app: string | undefined;
}

/** All on `caseDoc`. */
export const CASES: Case[] = [
  { name: "nothing changed", change: () => {}, app: undefined },

  // text against alignment
  { name: "an extra word in a composition clip", change: (d) => setText(clip(d), (s) => s.replace(" ", " extra ")), app: CORRUPT },
  { name: "a missing word", change: (d) => setText(clip(d), (s) => s.replace(/^\S+ /, "")), app: CORRUPT },
  { name: "a wrong word", change: (d) => setText(clip(d), (s) => s.replace(/^\S+/, "zebra")), app: CORRUPT },
  { name: "no text at all", change: (d) => setText(clip(d), () => ""), app: CORRUPT },
  { name: "punctuation, case and line breaks only", change: (d) => setText(clip(d), (s) => `"${s.toUpperCase().replace(" ", ", — ").trim()}?!"\n\n`), app: undefined },
  { name: "an accent added to a word", change: (d) => setText(clip(d), (s) => s.replace(/^(\S+)/, "$1é")), app: CORRUPT },
  { name: "an underscore added to a word", change: (d) => setText(clip(d), (s) => s.replace(/^(\S)/, "$1_")), app: undefined },
  { name: "a straight apostrophe made curly in text and not in the alignment",
    change: (d) => { const t = clip(d); const w = words(d, t); w[third(d, t) - 2].word = "it's"; setText(t, (s) => s.replace(/^\S+/, "it’s")); for (const x of allTexts(d)) if (x !== t) x.ignoreAlignment = true; }, app: undefined },
  { name: "an extra word in a struck clip", change: (d) => setText(clip(d, true), (s) => s.replace(" ", " extra ")), app: CORRUPT },
  { name: "an extra word in a clip flagged isScriptClip", change: (d) => { const t = clip(d); t.isScriptClip = true; setText(t, (s) => s.replace(" ", " extra ")); }, app: CORRUPT },
  { name: "an extra word in a clip told to ignore its alignment", change: (d) => { const t = clip(d); t.ignoreAlignment = true; setText(t, (s) => s.replace(" ", " extra ")); }, app: undefined },
  { name: "an extra word in a freeze frame", change: (d) => { const t = clip(d); Object.assign(t.audioSegment!, { isFreezeFrame: true }); setText(t, (s) => s.replace(" ", " extra ")); }, app: undefined },
  { name: "text on a clip that plays only the picture", change: (d) => { clip(d).audioSegment!.channels = "video"; }, app: CORRUPT },
  { name: "an extra word in a transcript", change: (d) => setText(taus(d.transcripts![0] as never)[0], (s) => s.replace(" ", " extra ")), app: CORRUPT },
  { name: "an extra word in a track clip", change: (d) => setText(taus(d.sequenceScenes![0] as never).find((t) => t.text.string.includes(" "))!, (s) => s.replace(" ", " extra ")), app: CORRUPT },
  { name: "an extra word in a restorable scene", change: (d) => { d.restorableScenes = [sceneOf(d, "restorable", " extra ")]; }, app: CORRUPT },
  { name: "an extra word in a pinned layer", change: (d) => { d.pinScenes = [sceneOf(d, "pin", " extra ")]; }, app: CORRUPT },
  { name: "a restorable scene and a pinned layer whose text is right", change: (d) => { d.restorableScenes = [sceneOf(d, "restorable", " ")]; d.pinScenes = [sceneOf(d, "pin", " ")]; }, app: undefined },
  { name: "drift in a document that says it is not valid", change: (d) => { d.validity = { version: 3, isAlignmentValid: false } as never; setText(clip(d), (s) => s.replace(" ", " extra ")); }, app: CORRUPT },
  { name: "a recording whose alignment was emptied", change: (d) => { refOf(d, clip(d)).voiceover!.metadata.alignment = []; }, app: CORRUPT },
  { name: "a recording whose alignment is gone", change: (d) => { const m = refOf(d, clip(d)).voiceover!.metadata as unknown as Record<string, unknown>; delete m.alignment; }, app: undefined },
  { name: "a recording whose voiceover has no metadata", change: (d) => { delete refOf(d, clip(d)).voiceover.metadata; }, app: "Cannot read properties of undefined (reading 'alignment')" },
  { name: "an alignment word of nothing but punctuation", change: (d) => { const t = clip(d); words(d, t)[third(d, t)].word = "—"; }, app: "No aligned word for word string" },
  { name: "a clip cut through the last quarter of a word it still shows",
    change: (d) => { const t = clip(d); const w = words(d, t)[third(d, t) - 2]; const cut = w.startTime + (w.endTime - w.startTime) * 0.75 - t.audioSegment!.offset; t.audioSegment!.offset += cut; t.audioSegment!.duration -= cut; }, app: CORRUPT },
  { name: "a clip cut through the first quarter of its first word",
    change: (d) => { const t = clip(d); const w = words(d, t)[third(d, t) - 2]; const cut = w.startTime + (w.endTime - w.startTime) * 0.25 - t.audioSegment!.offset; t.audioSegment!.offset += cut; t.audioSegment!.duration -= cut; }, app: undefined },

  // ids
  { name: "a clip id used twice", change: (d) => { const t = taus(comp(d)); t[5].id = t[6].id; }, app: "Multiple tau objects with the same id: " },
  { name: "a composition id used twice", change: (d) => { d.compositions[1].id = d.compositions[0].id; }, app: "Multiple composition objects with the same id: " },
  { name: "a media id used twice", change: (d) => { d.mediaLibrary.mediaRefs.push(structuredClone(d.mediaLibrary.mediaRefs[0])); }, app: "Multiple mediaReference objects with the same id: " },
  { name: "a marker id used twice", change: (d) => { markers(d)[1].id = markers(d)[0].id; }, app: "Multiple marker objects with the same id: " },
  { name: "a card id used twice", change: (d) => { d.compositions[1].timeline.cards!.components[0].id = d.compositions[0].timeline.cards!.components[0].id; }, app: "Multiple card objects with the same id: " },
  { name: "a voice id used twice", change: (d) => { d.voices.push(structuredClone(d.voices[0])); }, app: "Multiple speaker objects with the same id: " },
  { name: "an effect id used twice", change: (d) => { const [a, b] = taus(comp(d)).filter((t) => t.audioSegment); Object.assign(a.audioSegment!, { effects: [effect("fx")] }); Object.assign(b.audioSegment!, { effects: [effect("fx")] }); }, app: undefined },
  { name: "a timeline id used twice", change: (d) => { d.compositions[1].timeline.id = d.compositions[0].timeline.id; }, app: undefined },

  // references
  { name: "a clip whose media is missing", change: (d) => { clip(d).audioSegment!.mediaRefId = "gone"; }, app: "Missing mediaReference object with id: gone" },
  { name: "a track clip whose media is missing", change: (d) => { taus(d.sequenceScenes![0] as never).find((t) => t.audioSegment?.mediaRefId)!.audioSegment!.mediaRefId = "gone"; }, app: "Missing mediaReference object with id: gone" },
  { name: "a marker on a clip that is missing", change: (d) => { markers(d)[2].tauAnchor.tauId = "gone"; }, app: "Missing tau object with id: gone" },
  { name: "a card on a clip that is missing", change: (d) => { (comp(d).timeline.cards!.components[0] as Loose).tauAnchor.tauId = "gone"; }, app: "Missing tau object with id: gone" },
  { name: "an alignment word by a speaker who is missing", change: (d) => { const t = clip(d); words(d, t)[0].speaker = { speakerId: "gone" } as never; }, app: "Missing speaker object with id: gone" },
  { name: "a sequence whose track is missing", change: (d) => { d.mediaLibrary.mediaRefs.find((r: Loose) => r.audio?.trackSceneIds?.length)!.audio.trackSceneIds.push("gone"); }, app: "Missing sequenceTrack object with id: gone" },
  { name: "a folder that lists a composition that is missing", change: (d) => { d.compositions = d.compositions.filter((c: Composition) => c.name !== "draft1"); }, app: "Missing composition object with id: " },
  { name: "a composition no folder lists", change: (d) => { for (const k of ["rootFolder", "rootCompositionFolder"]) if (d[k]) d[k].items = d[k].items.filter((i: Loose) => i.id !== comp(d).id); }, app: undefined },
  { name: "a word credited to a track that is missing", change: (d) => { const r = d.mediaLibrary.mediaRefs.find((x: Loose) => x.voiceover?.metadata?.alignmentSource?.length); Object.assign(r.voiceover!.metadata.alignmentSource![0], { sceneId: "gone", tauId: "gone" }); }, app: undefined },
  { name: "a clip that names a composition as its media", change: (d) => { clip(d).audioSegment!.mediaRefId = d.compositions[0].id; }, app: "Invalid reference type " },

  // cards and order
  { name: "a composition with no card", change: (d) => { comp(d).timeline.cards!.components = []; }, app: "Composition has tau but no card" },
  { name: "a first card that is not on the first clip", change: (d) => { (comp(d).timeline.cards!.components[0] as Loose).tauAnchor.tauId = clip(d).id; }, app: "First card boundary is not at composition start" },
  { name: "no card, in a document that is not a storyboard", change: (d) => { d.isStoryboard = false; comp(d).timeline.cards!.components = []; }, app: undefined },
  { name: "an empty pinned layer", change: (d) => { const s = sceneOf(d, "pin", " ") as Loose; s.timeline.superTau.taus = []; d.pinScenes = [s] as never; }, app: "Placeholder track types are deprecated" },
  { name: "a composition with no marker track", change: (d) => { delete comp(d).timeline.noAudioTrack; }, app: "Cannot read properties of undefined (reading 'components')" },
  { name: "a composition with no cue track", change: (d) => { delete comp(d).timeline.cues; }, app: undefined },
  { name: "two markers in the wrong order", change: (d) => { const m = markers(d); [m[2], m[3]] = [m[3], m[2]]; }, app: ORDER },
  { name: "two markers in one place with one tiebreaker", change: (d) => { const m = markers(d); Object.assign(m[3], { tauAnchor: { ...m[2].tauAnchor }, offsetFromBaseTime: m[2].offsetFromBaseTime, sortTiebreaker: m[2].sortTiebreaker }); }, app: ORDER },
  { name: "a marker at a fraction of a character", change: (d) => { markers(d)[2].tauAnchor.location += 0.5; }, app: ORDER },
];

/** Every other clip in the document, for a case that changes a word they share. */
const allTexts = (d: DescriptDocument): Tau[] =>
  [...d.compositions, ...(d.transcripts ?? []), ...(d.sequenceScenes ?? []), ...((d as Loose).restorableScenes ?? [])].flatMap((s) => s.timeline.superTau.taus);

/** A scene of `type` holding a copy of one of the draft's clips, its first space replaced. */
function sceneOf(d: DescriptDocument, type: string, space: string) {
  const t = structuredClone(clip(d));
  t.id = `${type}-tau`;
  setText(t, (s) => s.replace(" ", space));
  const tl = structuredClone({ ...comp(d).timeline, superTau: { ...comp(d).timeline.superTau, taus: [t] } }) as Loose;
  for (const k of ["cards", "pins", "cues", "noAudioTrack", "LEGACY_voiceoverMetadataTrack"]) if (tl[k]) tl[k] = { ...tl[k], components: [] };
  return { ...structuredClone(d.sequenceScenes![0]), id: `${type}-scene`, name: type, type, timeline: tl } as never;
}
