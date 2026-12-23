/**
 * lib/episode/comp-plays.ts — is a composition in step with its draft, and the draft that would be.
 *
 * Shared by `descript pull` (which writes the result), `descript check` (which only asks) and
 * `descript apply` (which asks before it plans). There is one relation, `inStep`: the draft says what
 * the composition plays, word for word and, for the narration, take for take. A pull changes nothing
 * exactly when it holds and nothing is `waiting` or `unpinned`: the same code answers for all three,
 * so they cannot disagree. docs/episode-sources.md states it in full.
 */

import fs from "node:fs";

import { resolveProject } from "../doc-helpers.js";
import { HESITATIONS } from "../filler-detect.js";
import type { DescriptDocument } from "../types.js";
import { draftModel, type DraftModelLine } from "../build/draft-model.js";
import { readTextClip } from "../build/line-outcome.js";
import { patchDraft, type PullResult } from "./comp-to-draft.js";
import { cutFromSources, loadEpisodePointers, type EpisodePointers } from "./pointers.js";
import { isApart, isHeard, playsOf, type Apart, type Played } from "./plays.js";
import { allSources, draftReader, labelledLines, mapTranscripts, type Sources } from "./sources.js";
import { parse } from "./sync-text.js";
import { pullComp, type PullMap } from "../comp-roundtrip/pull.js";
import { wordKeys } from "../word-key.js";
import { append, readTape, type Tape } from "./tape.js";
import { pinTakes, type Pinned } from "./takes.js";

/** A clip that is no source's, and the draft lines that say it (1-based; none: the draft lacks it). */
export interface ApartClip extends Apart { lines: number[] }

export interface Pull extends PullResult {
  /** narration lines that got a `{@t}`: the composition plays another take than the line meant */
  pins: Pinned["pins"];
  /** narration lines whose take no pin can name */
  unpinned: Pinned["unpinned"];
  /** every clip with words that are not the tape's, in playing order */
  apart: ApartClip[];
  /** draft lines (1-based) of narration that is recorded but still text in the composition: `apply`
   *  puts their tape in. Left as they are by a pull. */
  waiting: number[];
  /** draft lines (1-based) of an interview that the build found no place for: text in the composition,
   *  not heard. Left as they are by a pull. */
  unplaced: number[];
  /** headings the composition words or places otherwise than the draft. No part of `inStep`: a pull does
   *  not write headings, and a composition whose words are right is not held up by one. `apply` does move
   *  and reword them. */
  headings: string[];
}

/** The one relation: the draft says what the composition plays. */
export type StepFacts = Pick<Pull, "changes" | "waiting" | "unplaced" | "unpinned">;
export const inStep = (p: StepFacts): boolean => outOfStep(p) === 0;

/** How many places keep a draft and its composition out of step. */
export const outOfStep = (p: StepFacts): number => p.changes.length + p.waiting.length + p.unplaced.length + p.unpinned.length;

/** The draft lines a clip apart from the tape says: a run of the clip's words is the whole line, or
 *  the clip's words are a run inside one. */
function linesSaying(lines: { line: DraftModelLine; norms: string[] }[], words: string[], used: Set<DraftModelLine>): DraftModelLine[] {
  const text = ` ${words.join(" ")} `;
  const inLine = lines.find((l) => !used.has(l.line) && ` ${l.norms.join(" ")} `.includes(text));
  if (inLine) return [inLine.line];
  return lines.filter((l) => l.norms.length > 0 && !used.has(l.line) && text.includes(` ${l.norms.join(" ")} `)).map((l) => l.line);
}

/**
 * The stream a draft is compared with. A clip that is no source's has no place on the tape, so when
 * the draft says it, its words go onto the end of the tape as the draft reads them: the line is
 * then said, and stays. One the draft does not say is only listed: nothing of it is written into a draft.
 */
function stream(tape: Tape, plays: readonly Played[], draft: string, sources: Sources<unknown>): { played: number[]; apart: ApartClip[] } {
  const read = draftReader(sources);
  const lines = draftModel(draft).lines.map((line) => ({ line, norms: line.pieces.flatMap((p) => p.words.map((w) => w.norm)) }));
  const played: number[] = [];
  const apart: ApartClip[] = [];
  const used = new Set<DraftModelLine>();
  for (const p of plays) {
    if (!isApart(p)) {
      for (const t of p.toks) played.push(t);
      continue;
    }
    // a line the build left as text names its speaker; brackets no line of the draft is labelled with are words
    const clip = p.why === "text" ? readTextClip(p.text) : { text: p.text };
    const own = lines.filter((l) => labelledLines(l.line) === clip.speaker?.toLowerCase());
    const file = parse(own.length ? clip.text : p.text, "narration"); // one voice, no label
    const said = p.why === "struck" ? [] : linesSaying(own.length ? own : lines, file.toks.map((t) => t.norm), used);
    apart.push({ ...p, lines: said.map((l) => l.first) });
    if (!said.length) continue;
    // a clip inside a longer line leaves the line open for the clips that say the rest of it
    if (said.length > 1 || said[0].pieces.flatMap((x) => x.words).length <= file.toks.length) for (const l of said) used.add(l);
    const spk = read(said[0]);
    if (spk === undefined) continue; // a bare paragraph with no narration recorded: it is text in both
    const { from, to } = append(tape, { ...file, toks: file.toks.map((t) => ({ ...t, spk })) }, () => ({ t0: 0, t1: 0 }));
    for (let t = from; t < to; t++) played.push(t);
  }
  return { played, apart };
}

/** Headings by the words before each: `n` counts the words of the episode's sources, fillers apart. */
interface HeadingPlace { text: string; n: number }

/** The headings of a draft whose place or wording is not the composition's, and the composition's own that
 *  the draft lacks. `skip`: draft lines whose words are no source's, so not counted on either side. */
function headingsApart(draft: string, sources: Sources<unknown>, skip: ReadonlySet<number>, map: PullMap, onTape: (tau: string) => boolean): string[] {
  const count = (words: readonly string[]) => words.filter((w) => !HESITATIONS.has(w)).length;
  const read = draftReader(sources);
  const model = draftModel(draft);
  const inDraft: HeadingPlace[] = [];
  const lineOf = new Map(model.lines.flatMap((l) => l.pieces.map((p) => [p.seg, { l, p }] as const)));
  let n = 0;
  model.segments.forEach((s, i) => {
    const at = lineOf.get(i);
    if (s.type === "heading") inDraft.push({ text: s.text, n });
    else if (at && read(at.l) !== undefined && !skip.has(at.l.first)) n += count(at.p.words.map((w) => w.norm));
  });
  const inComp: HeadingPlace[] = [];
  let c = 0;
  for (const l of map.lines) {
    if ("h" in l) inComp.push({ text: l.h, n: c });
    else c += count(map.words.slice(l.w[0], l.w[1]).flatMap((w) => (onTape(w.tau) ? wordKeys(w.t) : [])));
  }
  const free = [...inComp];
  const missing = inDraft.filter((h) => {
    // a marker is on a clip, so a heading with nothing after it stands before the last one
    const i = free.findIndex((x) => x.text === h.text && (x.n === h.n || h.n === n));
    if (i >= 0) free.splice(i, 1);
    return i < 0;
  });
  return [
    ...missing.map((h) => (free.some((x) => x.text === h.text) ? `"${h.text}" stands somewhere else in the composition` : `"${h.text}" is not in the composition`)),
    ...free.filter((x) => !missing.some((h) => h.text === x.text)).map((x) => `"${x.text}" is in the composition only`),
  ];
}

/** The draft patched to say what composition `compName` plays. Throws when the project has no
 *  such composition, or a transcript is not its sequence's text (run `descript sync`). */
export async function pullComposition(doc: DescriptDocument, sources: Sources<string>, compName: string, draft: string): Promise<Pull> {
  const project = resolveProject(doc);
  const tape = readTape(project, sources);
  const comp = (doc.compositions ?? []).find((c) => c.name === compName);
  if (!comp) throw new Error(`the project has no composition "${compName}"`);
  const { played, apart } = stream(tape, playsOf(project, comp.timeline?.superTau?.taus ?? [], tape), draft, sources);
  const read = draftReader(sources);
  const words = patchDraft(tape, draft, played, read, HESITATIONS);
  // lines that are text in the composition and have a recording to play: an interview's always, a bare one once narration is recorded
  const quotes = new Set(draftModel(draft).lines.filter((l) => labelledLines(l) !== undefined).map((l) => l.first));
  const asText = [...new Set(apart.filter((a) => a.why === "text").flatMap((a) => a.lines))].sort((a, b) => a - b);
  const unplaced = asText.filter((l) => quotes.has(l));
  const waiting = sources.narration ? asText.filter((l) => !quotes.has(l)) : [];
  const { map } = pullComp(project, compName);
  const mine = new Set<string>(tape.sources.flatMap((s) => (s.seq ? [s.seq.mediaRef.id] : [])));
  const refOf = new Map(comp.timeline.superTau.taus.map((t) => [t.id, t.audioSegment?.mediaRefId ?? ""]));
  const headingsOf = (d: string) => headingsApart(d, sources, new Set([...waiting, ...unplaced, ...apart.flatMap((a) => a.lines)]), map, (tau) => mine.has(refOf.get(tau) ?? ""));
  const rest = { apart, waiting, unplaced, headings: headingsOf(words.draft) };
  if (!sources.narration) return { ...words, ...rest, pins: [], unpinned: [] };
  const { draft: pinned, pins, unpinned } = await pinTakes(tape, words.draft, played, read);
  if (pinned === words.draft) return { ...words, ...rest, pins, unpinned };
  // the lines that only got a pin, beside those whose words changed
  const before = words.draft.split("\n");
  const own = pins.map(({ line }) => ({ line, before: before[line - 1], after: [] as string[] }));
  const now = draftModel(pinned).lines;
  for (const c of own) c.after = now.filter((l) => c.before.includes(l.pieces[0]?.text ?? "\0")).map((l) => pinned.slice(l.range.start, l.range.end));
  return { ...words, ...rest, draft: pinned, changes: [...words.changes, ...own], pins, unpinned };
}

/** The draft lines (1-based) a clip that is no source's is heard saying. Their words are on no tape,
 *  so the legal-cut check does not ask one for them. */
export const saidApart = (p: Pick<Pull, "apart">): number[] => [...new Set(p.apart.filter(isHeard).flatMap((a) => a.lines))];

/** The episode's transcripts read from disk; undefined when one is not named or not there. */
export function sourceTexts(ptr: EpisodePointers): Sources<string> | undefined {
  if (allSources(ptr.sources).some((s) => !s.transcript || !fs.existsSync(s.transcript))) return undefined;
  return mapTranscripts(ptr.sources, (t) => fs.readFileSync(t ?? "", "utf8"));
}

/**
 * The episode's compositions whose drafts say exactly what they play in `doc`.
 *
 * Asked BEFORE a sequence edit. A change under a composition's clips (a mute undone, a
 * talked-over word brought back) changes what the composition plays without anyone touching
 * it or its draft, so afterwards neither side "was edited": the draft simply has to follow.
 * That is only safe to do unasked for a draft that was in step going in, which is what this
 * answers; one with edits waiting to be applied is left for its owner.
 */
export async function compositionsInStep(dataToml: string, doc: DescriptDocument): Promise<string[]> {
  const ptr = loadEpisodePointers(dataToml);
  const sources = sourceTexts(ptr);
  const out: string[] = [];
  if (!sources) return out;
  for (const c of ptr.compositions) {
    if (!cutFromSources(ptr, c) || !fs.existsSync(c.draft)) continue;
    try {
      if (inStep(await pullComposition(doc, sources, c.name, fs.readFileSync(c.draft, "utf8")))) out.push(c.name);
    } catch {
      // no such composition, or a transcript was already out of step
    }
  }
  return out;
}
