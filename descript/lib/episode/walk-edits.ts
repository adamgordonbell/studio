/**
 * lib/episode/walk-edits.ts — what a person does to an episode, drawn at random: to its draft in an editor, or
 * to its composition in the Descript app. Each takes the episode and gives it back changed, or as it was when
 * there is nothing there to do it to. Nothing here follows an edit to the other side: that is the commands'
 * work, and `live-walk --fuzz` and the tests hold them to it.
 */
import { pieceOf } from "../clip-piece.js";
import { between, plus, type RefT } from "../clock-types.js";
import { isActiveAudioTau } from "../coordinate-clock.js";
import { resolveProject } from "../doc-helpers.js";
import { draftModel } from "../build/draft-model.js";
import { applyEdits } from "../store/apply-edits.js";
import type { Edit } from "../store/types.js";
import { findComp } from "../comp-edits.js";
import { markersByTau } from "../comp-roundtrip/pull.js";
import type { Sources } from "./sources.js";
import { isAudioTau, type AudioTau, type DescriptDocument, type FormattedWord, type ResolvedProject, type Tau } from "../types.js";
import { getOrMake, must } from "../maps.js";
import { patchRecordingEdit, recordedWordKey } from "../recording-words.js";
import { pickedWords, type PickedWord } from "../resolve-formatted-words.js";
import type { TrackWord } from "../text-layer.js";
import { rebuildsForTracks } from "../track-sequences.js";
import { tokenKey, wordKeys } from "../word-key.js";

/** An episode in memory: its project, its sequences' transcripts, and the draft of composition `comp`. */
export interface WalkedEpisode {
  doc: DescriptDocument;
  sources: Sources<string>;
  draft: string;
  comp: string;
}
export type Rand = () => number;
export type Step = (ep: WalkedEpisode, r: Rand) => WalkedEpisode;
const upTo = (r: Rand, n: number): number => Math.floor(r() * n);
export const pick = <T>(r: Rand, xs: readonly T[]): T => xs[upTo(r, xs.length)];

// ─── the draft ───────────────────────────────────────────────────────────────

const blocksOf = (draft: string) => draft.trimEnd().split("\n\n");
const speaks = (b: string) => !!b.trim() && !/^(#|<!--)/.test(b);
const isHeading = (b: string) => b.startsWith("#");
const isNote = (b: string) => b.startsWith("<!--");
const long = (n: number) => (b: string) => speaks(b) && !b.includes("{@") && b.split(" ").length > n;
const PIN = /\s*\{@[^}]*\}\s*$/;

const withBlocks = (ep: WalkedEpisode, change: (blocks: string[]) => void): WalkedEpisode => {
  const blocks = blocksOf(ep.draft);
  change(blocks);
  return { ...ep, draft: `${blocks.join("\n\n")}\n` };
};
/** One paragraph of those `on` takes, changed. */
const onBlock = (on: (b: string) => boolean, change: (blocks: string[], i: number, r: Rand) => void): Step => (ep, r) => {
  const at = blocksOf(ep.draft).flatMap((b, i) => (on(b) ? [i] : []));
  return at.length ? withBlocks(ep, (bs) => change(bs, pick(r, at), r)) : ep;
};
/** Where the body of a draft starts: after the notes the file opens with. */
const body = (bs: readonly string[]) => { const i = bs.findIndex((b) => !isNote(b)); return i < 0 ? bs.length : i; };
const carry = (bs: string[], from: number, to: number) => { const [b] = bs.splice(from, 1); bs.splice(to, 0, b); };

/** A run of a source's words that its transcript has once, or more than once, as a draft line says it. */
function tapeLine(ep: WalkedEpisode, r: Rand, bare: boolean, once: boolean): string | undefined {
  const sources = ep.sources.filter((s) => !!s.unlabelled === bare);
  if (!sources.length) return undefined;
  const { transcript } = pick(r, sources), { lines } = draftModel(transcript);
  const all = ` ${lines.flatMap((l) => l.pieces.flatMap((p) => wordKeys(p.text))).join(" ")} `;
  for (let tries = 0; tries < 400; tries++) {
    const l = pick(r, lines), words = l.pieces[0]?.text.split(/\s+/) ?? [];
    const n = once ? 5 + upTo(r, 14) : 2 + upTo(r, 4), at = upTo(r, words.length - n + 1);
    if (words.length < n) continue;
    const text = words.slice(at, at + n).join(" "), said = all.split(` ${wordKeys(text).join(" ")} `).length - 1;
    if (once ? said === 1 : said > 1) return l.label && !bare ? `${l.label.text} ${text}` : text;
  }
  return undefined;
}
const newLine = (bare: boolean, once: boolean): Step => (ep, r) => {
  const line = tapeLine(ep, r, bare, once);
  return line === undefined ? ep : withBlocks(ep, (bs) => void bs.splice(body(bs) + upTo(r, bs.length - body(bs) + 1), 0, line));
};

/** A line more, said once on tape: a bare paragraph when `bare`. */
export const addLine = (bare: boolean): Step => newLine(bare, true);

export const DRAFT: Record<string, Step> = {
  "cut a line": onBlock(speaks, (bs, i) => void bs.splice(i, 1)),
  "cut a run of lines": onBlock(speaks, (bs, i, r) => void bs.splice(i, 2 + upTo(r, 6))),
  "trim a line's end": onBlock(long(12), (bs, i, r) => { bs[i] = bs[i].split(" ").slice(0, -1 - upTo(r, 6)).join(" "); }),
  "trim a line's start": onBlock(long(14), (bs, i, r) => {
    const ws = bs[i].split(" ");
    ws.splice(bs[i].startsWith(">") ? 2 : 0, 1 + upTo(r, 5));
    bs[i] = ws.join(" ");
  }),
  "cut inside a line": onBlock((b) => long(25)(b) && !b.includes("..."), (bs, i, r) => {
    const ws = bs[i].split(" ");
    ws.splice(8 + upTo(r, ws.length - 18), 1 + upTo(r, 4), "...");
    bs[i] = ws.join(" ");
  }),
  "split a line in two": onBlock(long(14), (bs, i, r) => {
    const ws = bs[i].split(" "), at = 5 + upTo(r, ws.length - 9);
    bs.splice(i, 1, ws.slice(0, at).join(" "), `${bs[i].startsWith(">") ? `${ws[0]} ${ws[1]} ` : ""}${ws.slice(at).join(" ")}`);
  }),
  "move a line": onBlock(speaks, (bs, i, r) => carry(bs, i, pick(r, bs.flatMap((x, k) => (speaks(x) ? [k] : []))))),
  "move the first line to the end": onBlock(speaks, (bs) => carry(bs, bs.findIndex(speaks), bs.length - 1)),
  "move the last line to the front": onBlock(speaks, (bs) => carry(bs, bs.length - 1 - [...bs].reverse().findIndex(speaks), body(bs))),
  "say a line twice": onBlock(speaks, (bs, i, r) => void bs.splice(pick(r, [i + 1, body(bs), bs.length]), 0, bs[i])),
  "add a labelled line said once": newLine(false, true),
  "add a labelled line said several times": newLine(false, false),
  "add a bare paragraph with one take": newLine(true, true),
  "add a bare paragraph with several takes": newLine(true, false),
  "pin a line": onBlock((b) => speaks(b) && !PIN.test(b), (bs, i, r) => { bs[i] += ` {@${(r() * 4500).toFixed(1)}}`; }),
  "change a pin": onBlock((b) => PIN.test(b), (bs, i, r) => { bs[i] = bs[i].replace(PIN, ` {@${(r() * 4500).toFixed(1)}}`); }),
  "take a pin out": onBlock((b) => PIN.test(b), (bs, i) => { bs[i] = bs[i].replace(PIN, ""); }),
  "pin a line past the end of the tape": onBlock(speaks, (bs, i) => { bs[i] = `${bs[i].replace(PIN, "")} {@99999}`; }),
  "reword a heading": onBlock(isHeading, (bs, i, r) => { bs[i] += ` ${upTo(r, 100)}`; }),
  "add a heading": onBlock(speaks, (bs, i, r) => void bs.splice(i + upTo(r, 2), 0, `## New ${upTo(r, 100)}`)),
  "add a heading at the start": (ep, r) => withBlocks(ep, (bs) => void bs.splice(body(bs), 0, `## Opening ${upTo(r, 100)}`)),
  "add a heading at the end": (ep, r) => withBlocks(ep, (bs) => void bs.push(`## Closing ${upTo(r, 100)}`)),
  "add two headings in a row": onBlock(speaks, (bs, i, r) => void bs.splice(i, 0, `# Part ${upTo(r, 100)}`, `## Of it ${upTo(r, 100)}`)),
  "add a heading the draft has": onBlock(isHeading, (bs, i, r) => void bs.splice(body(bs) + upTo(r, bs.length - body(bs) + 1), 0, bs[i])),
  "take a heading out": onBlock(isHeading, (bs, i) => void bs.splice(i, 1)),
  "move a heading": onBlock(isHeading, (bs, i, r) => carry(bs, i, body(bs) + upTo(r, bs.length - body(bs)))),
  "empty the draft": (ep) => ({ ...ep, draft: "" }),
  "leave only the headings": (ep) => withBlocks(ep, (bs) => void bs.splice(0, bs.length, ...bs.filter((b) => !speaks(b)))),
};

// ─── the composition ─────────────────────────────────────────────────────────

const clipsOf = (ep: Pick<WalkedEpisode, "doc" | "comp">): Tau[] => ep.doc.compositions.find((c) => c.name === ep.comp)?.timeline.superTau.taus ?? [];

export function editClips(ep: WalkedEpisode, edits: (project: ResolvedProject) => Edit[]): WalkedEpisode {
  const project = projectOf(ep);
  return { ...ep, doc: applyEdits(project, edits(project)).doc };
}

/** The composition's markers as `setMarkers` takes them, changed as a hand would. */
export interface MarkerAt { tauId: string; text: string; location?: number; id?: string }
export const editMarkers = (ep: WalkedEpisode, change: (markers: MarkerAt[]) => MarkerAt[]): WalkedEpisode =>
  editClips(ep, (project) => {
    const rc = findComp(project, ep.comp), byTau = markersByTau(rc);
    const now = rc.taus.flatMap((t) => (byTau.get(t.id) ?? []).map((m): MarkerAt => ({ id: m.id, text: m.text, tauId: t.id, location: m.location })));
    const compositionId = rc.composition.id;
    return [{ type: "setMarkers", compositionId, markers: change(now) }, { type: "sortCompositionComponents", compositionId, track: "noAudioTrack" }];
  });

export const heardClips = (ep: WalkedEpisode): AudioTau[] => clipsOf(ep).filter(isAudioTau).filter(isActiveAudioTau) as AudioTau[];
const resolved = new WeakMap<DescriptDocument, ResolvedProject>();
/** The project of a document no step writes to: each makes its own. */
export const projectOf = (ep: WalkedEpisode): ResolvedProject => getOrMake(resolved, ep.doc, () => resolveProject(ep.doc));
const tapeOf = (ep: WalkedEpisode, t: AudioTau): FormattedWord<RefT>[] => projectOf(ep).sequences.find((s) => s.mediaRef.id === t.audioSegment.mediaRefId)?.formattedWords ?? [];
const endOf = ({ audioSegment: a }: AudioTau): RefT => plus(a.offset, a.duration);
const middle = (w: FormattedWord<RefT>): RefT => between(w.startTime, w.endTime);
export const wordsOf = (ep: WalkedEpisode, t: AudioTau) => tapeOf(ep, t).filter((w) => middle(w) >= t.audioSegment.offset && middle(w) < endOf(t));
/** The clip's pieces from one time to another, in its place. */
export const recut = (ep: WalkedEpisode, t: AudioTau, spans: [RefT, RefT][]): WalkedEpisode => editClips(ep, () => [{ type: "replaceTau", tauId: t.id, newTaus: spans.map(([s, e]) => pieceOf(t.audioSegment, s, e - s)) }]);
/** The cut between word `k - 1` and word `k` of a clip; its own edge at either end. */
const cutAt = (t: AudioTau, ws: FormattedWord<RefT>[], k: number): RefT => (k <= 0 ? t.audioSegment.offset : k >= ws.length ? endOf(t) : between(ws[k - 1].endTime, ws[k].startTime));

/** One clip that says at least `n` words, and `fits`, changed. */
export const onClip = (n: number, change: (ep: WalkedEpisode, t: AudioTau, ws: FormattedWord<RefT>[], r: Rand) => WalkedEpisode, fits: (ep: WalkedEpisode, t: AudioTau) => boolean = () => true): Step => (ep, r) => {
  const clips = heardClips(ep).filter((t) => wordsOf(ep, t).length >= n && fits(ep, t));
  if (!clips.length) return ep;
  const t = pick(r, clips);
  return change(ep, t, wordsOf(ep, t), r);
};
const inFrontOf = (ep: WalkedEpisode, id: string, r: Rand): string | null => pick(r, [...clipsOf(ep).map((t) => t.id).filter((x) => x !== id), null]);
const moveTo = (ep: WalkedEpisode, id: string, r: Rand): WalkedEpisode => {
  const beforeTauId = inFrontOf(ep, id, r);
  return editClips(ep, () => [{ type: "moveTaus", tauIds: [id], beforeTauId }]);
};

/** Every place on a clip's recording that says the four words from its `k`th on, by the same voice. */
function placesSaying(tape: FormattedWord<RefT>[], ws: FormattedWord<RefT>[], k: number): [RefT, RefT][] {
  const key = (w: FormattedWord<RefT> | undefined) => w && `${w.speaker?.speakerId}|${tokenKey(w.bare)}`;
  const four = ws.slice(k, k + 4).map(key);
  return four.length < 4 ? [] : tape.flatMap((_, i) => (four.every((x, j) => key(tape[i + j]) === x) ? [[plus(tape[i].startTime, -0.02), plus(tape[i + 3].endTime, 0.02)] as [RefT, RefT]] : []));
}
/** A place a marker can be put: the start of a clip, or a word inside it. */
const somewhere = (ep: WalkedEpisode, r: Rand): { tauId: string; location: number } => {
  const t = pick(r, clipsOf(ep)), words = [...t.text.string.matchAll(/\S+/g)];
  return { tauId: t.id, location: r() < 0.5 || !words.length ? 0 : pick(r, words).index };
};
/** One marker changed, when there is any. */
const onMarker = (change: (at: number, ms: Parameters<Parameters<typeof editMarkers>[1]>[0], ep: WalkedEpisode, r: Rand) => ReturnType<Parameters<typeof editMarkers>[1]>): Step => (ep, r) =>
  editMarkers(ep, (ms) => (ms.length ? change(upTo(r, ms.length), ms, ep, r) : ms));

// Typing in the script. A clip with no audio is as a stored document has it (125, 2026-11-04); that a corrected
// word's clip is let off its recording's words until the app has aligned it is read from the app's code.
const NEW_WORDS = ["A line nobody has recorded yet", "We should talk about the weather here"];
const plainWords = (line: string): string => line.replace(PIN, "").replace(/^>[^:]*: */, "").replace(/~~[^~]*~~/g, "");
/** The episode with its clips its own to write; the rest of the document is shared, and no step writes to it. */
const ownClips = (ep: WalkedEpisode): WalkedEpisode => ({ ...ep, doc: { ...ep.doc, compositions: structuredClone(ep.doc.compositions) } });
/** Words typed where no recording says them: a clip with no audio, as the app writes one. */
function putTyped(ep: WalkedEpisode, at: number, text: string, r: Rand, who?: string): WalkedEpisode {
  const own = ownClips(ep), taus = clipsOf(own), speakerId = who ?? pick(r, [...projectOf(ep).voiceMap.byId.keys()]);
  taus.splice(at, 0, { id: `typed-${upTo(r, 1e9)}`, text: { string: text, attributes: [] }, ignoreAlignment: false, isBlocked: false, defaultSpeaker: { speakerId } });
  return own;
}
/** The words of a clip that is one whole paragraph of the draft, of those `on` takes, typed in its place. */
const typeOver = (on: (block: string) => boolean): Step => (ep, r) => {
  const lines = new Set(blocksOf(ep.draft).filter((b) => speaks(b) && on(b)).map((b) => wordKeys(plainWords(b)).join(" ")));
  const whole = heardClips(ep).filter((t) => lines.has(wordKeys(t.text.string).join(" ")) && wordsOf(ep, t).length > 5);
  if (!whole.length) return ep;
  const t = pick(r, whole), typed = putTyped(ep, clipsOf(ep).findIndex((x) => x.id === t.id), t.text.string.trim(), r, wordsOf(ep, t)[0].speaker?.speakerId);
  return recut(typed, t, []);
};
/** One place in the text of one clip written otherwise, and nothing else of the clip. */
const onText = (places: RegExp, write: (was: string) => string): Step => onClip(4, (ep, { id }, _, r) => {
  const own = ownClips(ep), text = clipsOf(own).find((t) => t.id === id)?.text;
  const found = [...(text?.string.matchAll(places) ?? [])];
  if (!text || !found.length) return ep;
  const { index, 0: was } = pick(r, found);
  text.string = `${text.string.slice(0, index)}${write(was)}${text.string.slice(index + was.length)}`;
  return own;
});

export const COMPOSITION = {
  "cut a clip": onClip(0, (ep, t) => recut(ep, t, [])),
  "split a clip": onClip(4, (ep, t, ws, r) => { const at = cutAt(t, ws, 1 + upTo(r, ws.length - 1)); return recut(ep, t, [[t.audioSegment.offset, at], [at, endOf(t)]]); }),
  "drag an edge in": onClip(7, (ep, t, ws, r) => recut(ep, t, [[cutAt(t, ws, upTo(r, 3)), cutAt(t, ws, ws.length - upTo(r, 3))]])),
  "drag the end out": onClip(1, (ep, t, _, r) => {
    const next = tapeOf(ep, t).filter((w) => w.startTime >= endOf(t) - 0.05 && w.endTime <= endOf(t) + 5);
    return next.length ? recut(ep, t, [[t.audioSegment.offset, plus(next[upTo(r, Math.min(4, next.length))].endTime, 0.02)]]) : ep;
  }),
  "drag the start out": onClip(1, (ep, t, _, r) => {
    const before = tapeOf(ep, t).filter((w) => w.endTime <= t.audioSegment.offset + 0.05 && w.startTime >= t.audioSegment.offset - 5).reverse();
    return before.length ? recut(ep, t, [[plus(before[upTo(r, Math.min(4, before.length))].startTime, -0.02), endOf(t)]]) : ep;
  }),
  "drag an edge by one word": onClip(2, (ep, t, ws, r) => {
    const tape = tapeOf(ep, t), start = r() < 0.5, out = r() < 0.5;
    if (!out) return recut(ep, t, [start ? [cutAt(t, ws, 1), endOf(t)] : [t.audioSegment.offset, cutAt(t, ws, ws.length - 1)]]);
    const at = tape.indexOf(start ? ws[0] : ws[ws.length - 1]) + (start ? -1 : 1), next = tape[at] as FormattedWord<RefT> | undefined;
    if (!next) return ep;
    return recut(ep, t, [start ? [plus(next.startTime, -0.02), endOf(t)] : [t.audioSegment.offset, plus(next.endTime, 0.02)]]);
  }),
  "put in a stretch of the tape, whoever says it": onClip(0, (ep, { id, audioSegment: a }, _, r) => {
    const seq = pick(r, projectOf(ep).sequences), n = 2 + upTo(r, 12), words = seq.formattedWords, k = upTo(r, words.length - n);
    return editClips(ep, () => [{ type: "insertTaus", afterTauId: id, newTaus: [{ ...pieceOf(a, plus(words[k].startTime, -0.02), words[k + n - 1].endTime - words[k].startTime + 0.04), mediaRefId: seq.mediaRef.id }] }]);
  }),
  "cut inside a clip": onClip(14, (ep, t, ws, r) => {
    const a = 3 + upTo(r, ws.length - 9), b = a + 1 + upTo(r, 3);
    return recut(ep, t, [[t.audioSegment.offset, cutAt(t, ws, a)], [cutAt(t, ws, b), endOf(t)]]);
  }),
  "play words said twice from another place": (ep, r) => {
    const found = heardClips(ep).flatMap((t) => {
      const tape = tapeOf(ep, t), ws = wordsOf(ep, t);
      return ws.flatMap((_, k) => placesSaying(tape, ws, k).filter(([s]) => Math.abs(s - ws[k].startTime) > 0.1).map((span) => ({ t, span })));
    });
    if (!found.length) return ep;
    const { t, span } = pick(r, found);
    return recut(ep, t, [span]);
  },
  "strike a clip": onClip(0, (ep, { id }) => {
    const doc = structuredClone(ep.doc);
    for (const t of clipsOf({ ...ep, doc })) if (t.id === id) t.isBlocked = true;
    return { ...ep, doc };
  }),
  "move a clip": onClip(0, (ep, t, _, r) => moveTo(ep, t.id, r)),
  "move a word": onClip(5, (ep, t, ws, r) => {
    const k = upTo(r, ws.length), spans = [[0, k], [k, k + 1], [k + 1, ws.length]].filter(([a, b]) => b > a);
    const had = new Set(clipsOf(ep).map((x) => x.id));
    const cut = recut(ep, t, spans.map(([a, b]) => [cutAt(t, ws, a), cutAt(t, ws, b)]));
    const word = clipsOf(cut).filter((x) => x.id === t.id || !had.has(x.id))[k > 0 ? 1 : 0];
    return moveTo(cut, word.id, r);
  }),
  "copy a clip": onClip(0, (ep, { audioSegment: a }, _, r) => {
    const after = pick(r, heardClips(ep));
    return editClips(ep, () => [{ type: "insertTaus", afterTauId: after.id, newTaus: [{ ...pieceOf(a, a.offset, a.duration), mediaRefId: a.mediaRefId }] }]);
  }),
  "type a text clip": (ep, r) => putTyped(ep, upTo(r, clipsOf(ep).length + 1), pick(r, NEW_WORDS), r),
  "type words inside a clip": onClip(4, (ep, t, ws, r) => {
    const at = cutAt(t, ws, 1 + upTo(r, ws.length - 1)), cut = recut(ep, t, [[t.audioSegment.offset, at], [at, endOf(t)]]);
    return putTyped(cut, clipsOf(cut).findIndex((x) => x.id === t.id) + 1, pick(r, NEW_WORDS), r);
  }),
  "type over a narration clip": typeOver((b) => !b.startsWith(">")),
  "type over an interview clip": typeOver((b) => b.startsWith(">")),
  "type words the draft says": (ep, r) => {
    const lines = blocksOf(ep.draft).filter(speaks);
    return lines.length ? putTyped(ep, upTo(r, clipsOf(ep).length + 1), plainWords(pick(r, lines)), r) : ep;
  },
  "type words the tape says": (ep, r) => {
    const line = tapeLine(ep, r, false, true);
    return line === undefined ? ep : putTyped(ep, upTo(r, clipsOf(ep).length + 1), plainWords(line), r);
  },
  "type a paragraph break": onText(/ /g, () => "\n"),
  "correct a word's case and punctuation": onText(/[a-z]+(?=\s)/g, (word) => `${word.toUpperCase()},`),
  "correct a word, not aligned yet": onClip(3, (ep, t, ws, r) => {
    const k = upTo(r, ws.length), ends = [0, k, k + 1, ws.length].map((i) => cutAt(t, ws, i));
    const spans = [0, 1, 2].filter((i) => ends[i + 1] > ends[i]), others = new Set(clipsOf(ep).map((x) => x.id).filter((id) => id !== t.id));
    const cut = recut(ep, t, spans.map((i) => [ends[i], ends[i + 1]]));
    const corrected = clipsOf(cut).filter((x) => !others.has(x.id))[spans.indexOf(1)];
    corrected.text.string = `${ws[k].bare}ly `;
    corrected.ignoreAlignment = true;
    return cut;
  }),
  "add a marker": (ep, r) => editMarkers(ep, (ms) => [...ms, { ...somewhere(ep, r), text: `By hand ${upTo(r, 100)}` }]),
  "take a marker out": onMarker((at, ms) => ms.filter((_, i) => i !== at)),
  "move a marker": onMarker((at, ms, ep, r) => { const to = somewhere(ep, r); return ms.map((m, i) => (i === at ? { ...m, ...to } : m)); }),
  "reword a marker": onMarker((at, ms, _, r) => ms.map((m, i) => (i === at ? { ...m, text: `${m.text} ${upTo(r, 100)}` } : m))),
} satisfies Record<string, Step>;

// ─── what follows an edit ────────────────────────────────────────────────────

/** The words of clip `t`'s sequence changed where they are recorded, on their track: what each is now, undefined for one that stays. */
function onRecording(ep: WalkedEpisode, t: AudioTau, change: (w: PickedWord) => TrackWord[] | undefined): WalkedEpisode {
  const seq = must(projectOf(ep).sequences.find((s) => s.mediaRef.id === t.audioSegment.mediaRefId), "the clip's sequence");
  const patches = new Map<number, Map<string, TrackWord[]>>();
  for (const w of pickedWords(seq).picked) {
    const now = change(w);
    if (now) getOrMake(patches, w.origin.track, () => new Map<string, TrackWord[]>()).set(recordedWordKey(w.own), now);
  }
  const tracks = new Set<string>([...patches.keys()].map((i) => seq.tracks[i].mediaRef.id));
  return editClips(ep, (p) => [...[...patches].map(([i, patch]) => patchRecordingEdit(seq.tracks[i], patch)), ...rebuildsForTracks(p, tracks)]);
}
const voicesOf = (ep: WalkedEpisode, t: AudioTau): string[] => [...new Set(tapeOf(ep, t).flatMap((w) => w.speaker?.speakerId ?? []))];
const isWord = (w: PickedWord, at: FormattedWord<RefT>): boolean => w.at === at.startTime && w.bare === at.bare;
const spelt = (w: TrackWord, text: string): TrackWord => ({ ...w, formatted: text, bare: text });

/**
 * Typing that changes the words of the recording itself, as the app leaves it once it has aligned them: on
 * the track, in the sequence and in every clip that plays them. The transcript is then not the sequence's
 * text any more, and `descript sync` carries the words into it and into the draft.
 */
const RETYPED = {
  "correct a word in the script": onClip(1, (ep, t, ws, r) => {
    const at = pick(r, ws);
    return onRecording(ep, t, (w) => (isWord(w, at) ? [spelt(w.own, `${w.own.bare}ly`)] : undefined));
  }),
  "make two words one": onClip(2, (ep, t, ws, r) => {
    const pairs = ws.slice(1).flatMap((b, i) => (b.speaker?.speakerId === ws[i].speaker?.speakerId && b.startTime >= ws[i].endTime ? [[ws[i], b]] : []));
    if (!pairs.length) return ep;
    const [a, b] = pick(r, pairs);
    return onRecording(ep, t, (w) => (isWord(w, a) ? [{ ...spelt(w.own, a.bare + b.bare), endTime: plus(w.own.endTime, b.endTime - a.endTime) }] : isWord(w, b) ? [] : undefined));
  }),
  "make one word two": onClip(1, (ep, t, ws, r) => {
    const long = ws.filter((w) => /^[a-z]{4,}$/i.test(w.bare));
    if (!long.length) return ep;
    const at = pick(r, long), k = Math.floor(at.bare.length / 2);
    return onRecording(ep, t, (w) => {
      if (!isWord(w, at)) return undefined;
      const { own } = w, middle = between(own.startTime, own.endTime);
      return [{ ...spelt(own, own.bare.slice(0, k)), endTime: middle, trailing: " " }, { ...spelt(own, own.bare.slice(k)), startTime: middle }];
    });
  }),
  "change who says some words": onClip(2, (ep, t, ws, r) => {
    const a = upTo(r, ws.length - 1), run = ws.slice(a, a + 1 + upTo(r, 6));
    const others = voicesOf(ep, t).filter((id) => id !== ws[a].speaker?.speakerId);
    const speaker = { speakerId: pick(r, others), confidence: 1 };
    return onRecording(ep, t, (w) => (run.some((x) => isWord(w, x)) ? [{ ...w.own, speaker }] : undefined));
  }, (ep, t) => voicesOf(ep, t).length > 1),
} satisfies Record<string, Step>;

/** Every kind of edit, by the command that makes the other side follow it. */
export const EDITS = { apply: DRAFT, pull: COMPOSITION, sync: RETYPED } satisfies Record<string, Record<string, Step>>;
export type Follow = keyof typeof EDITS;

/** Typing in the script of a composition in step with its draft, and the command `check` names after it: none where
 *  the draft still says all that is heard. */
export const TYPED = [
  { kind: "type words inside a clip", names: undefined },
  { kind: "correct a word, not aligned yet", names: undefined },
  { kind: "cut inside a clip", names: "pull" },
  { kind: "type over a narration clip", names: "apply" },
  { kind: "type over an interview clip", names: "pull" },
  { kind: "correct a word in the script", names: "sync" },
  { kind: "make two words one", names: "sync" },
  { kind: "change who says some words", names: "sync" },
] as const satisfies readonly { kind: keyof typeof COMPOSITION | keyof typeof RETYPED; names: Follow | undefined }[];
/** The edit of the app of that name. */
export const inApp: Readonly<Record<(typeof TYPED)[number]["kind"], Step>> = { ...COMPOSITION, ...RETYPED };
