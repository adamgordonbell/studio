/**
 * lib/episode/comp-plays.ts — is a composition in step with its draft, and the draft that would be.
 *
 * Shared by `descript pull` (which writes the result), `descript check` (which only asks) and
 * `descript apply` (which asks before it plans). There is one relation, `inStep`: the draft says what
 * the composition plays, word for word and place for place on the tape, under the same headings. A pull
 * changes nothing when it holds: the same code answers for all three, so they cannot disagree.
 * docs/episode-sources.md states it in full.
 */

import fs from "node:fs";

import { resolveProject } from "../doc-helpers.js";
import { HESITATIONS } from "../filler-detect.js";
import type { DescriptDocument, ResolvedProject } from "../types.js";
import { draftModel, type DraftModelLine } from "../build/draft-model.js";
import { readTextClip } from "../build/line-outcome.js";
import { patchDraft, type PullChange, type PullResult } from "./comp-to-draft.js";
import { cutFromSources, loadEpisodePointers, type EpisodePointers } from "./pointers.js";
import { isApart, isHeard, playsOf, type Apart, type Played } from "./plays.js";
import { draftReader, labelledLines, mapTranscripts, type Sources } from "./sources.js";
import { parse } from "./sync-text.js";
import type { HeadingDiff, HeadingSides } from "../comp-roundtrip/headings.js";
import { findComp } from "../comp-edits.js";
import { followHeadings, placeHeadings, speakerOfLine, type SaidWord } from "./headings.js";
import { getOrMake, mustGet } from "../maps.js";
import { clipWords, partsSaid, type LinePart } from "./apart-lines.js";
import { append, readTape, type Tape } from "./tape.js";
import { closeJoins, pinTakes, type Pinned } from "./takes.js";

/** A clip that is no source's, and the draft lines that say it (1-based; none: no line does, or nothing tells
 *  which). `parts`: of a heard one, the words of each line that are its own. */
export interface ApartClip extends Apart { lines: number[]; parts?: LinePart[] }

export interface Pull extends PullResult {
  /** lines that got a `{@t}`: the composition plays another place on the tape than the line meant */
  pins: Pinned["pins"];
  /** lines whose place no pin can name */
  unpinned: Pinned["unpinned"];
  /** lines of `draft` whose place is a guess: no line around them tells which of several */
  guessed: Pinned["guessed"];
  /** lines a build would cut short, though the two are in step: another line near plays the same audio */
  playsOnce: Pinned["playsOnce"];
  /** every clip with words that are not the tape's, in playing order */
  apart: ApartClip[];
  /** draft lines (1-based) whose speaker has a sequence, and that are text in the composition: `apply`
   *  puts their tape in, when it is there. Left as they are by a pull. */
  asText: number[];
  /** the draft has bare paragraphs and no sequence is unlabelled: nothing here compares them */
  bareIsText: boolean;
  /** where the draft's headings are not the composition's: `draft` has the composition's */
  headings: HeadingDiff[];
  /** the lines of `draft`, as written here, that a clip of no source is heard saying (`saidApart` has
   *  those of the draft that was given) */
  saidInDraft: number[];
}

/** The one relation: the draft says what the composition plays. */
export type StepFacts = Pick<Pull, "changes" | "asText" | "unpinned" | "headings">;
export const inStep = (p: StepFacts): boolean => outOfStep(p) === 0;

/** How many places keep a draft and its composition out of step. */
export const outOfStep = (p: StepFacts): number => p.changes.length + p.asText.length + p.unpinned.length + p.headings.length;

/** The draft lines a text clip says: a run of the clip's words is the whole line, or the clip's words
 *  are a run inside one. (What a heard clip says is lib/episode/apart-lines.ts's.) */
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
function stream(tape: Tape, plays: readonly Played[], draft: string, sources: Sources<unknown>): { played: number[]; apart: ApartClip[]; words: SaidWord[] } {
  const read = draftReader(sources);
  const lines = draftModel(draft).lines.map((line) => ({ line, norms: line.pieces.flatMap((p) => p.words.map((w) => w.norm)) }));
  const played: number[] = [];
  const apart: ApartClip[] = [];
  const words: SaidWord[] = [];
  // text beside the clips that say a line is no line waiting for its tape: a line heard as often as the draft has it
  const plain = (norms: readonly string[]) => ` ${norms.filter((n) => !HESITATIONS.has(n)).join(" ")} `;
  const heard = plays.flatMap((p) => (isApart(p) ? [] : p.toks));
  const saidBy = new Map<string, string>();
  const count = (text: string, run: string) => text.split(run).length - 1;
  const waits = ({ line, norms }: (typeof lines)[number]): boolean => {
    const spk = read(line), run = plain(norms);
    if (spk === undefined || !run.trim()) return true;
    // two spaces between words, so that a run said twice in a row counts twice
    const said = getOrMake(saidBy, spk, () => plain(heard.flatMap((t) => (tape.toks[t].spk === spk ? [tape.toks[t].norm] : []))).replaceAll(" ", "  "));
    return count(said, run.replaceAll(" ", "  ").slice(1, -1)) < lines.filter((l) => read(l.line) === spk && plain(l.norms) === run).length;
  };
  const used = new Set<DraftModelLine>();
  const own = partsSaid(plays, (t) => tape.toks[t], lines.map(({ line, norms }) => ({ line: line.first, who: read(line), norms })));
  const lineAt = new Map(lines.map(({ line }) => [line.first, line]));
  for (const [i, p] of plays.entries()) {
    if (!isApart(p)) {
      for (const t of p.toks) {
        played.push(t);
        const { spk, norm, t0 } = tape.toks[t];
        words.push({ tau: p.tau, spk, norm, t0 });
      }
      continue;
    }
    // a line the build left as text names its speaker; brackets no line of the draft is labelled with are words
    const clip = p.why === "text" ? readTextClip(p.text) : { text: p.text };
    const theirs = lines.filter((l) => labelledLines(l.line) === clip.speaker?.toLowerCase());
    const file = parse(theirs.length ? clip.text : p.text, { who: () => "", voice: { key: "", label: "" } });
    const parts = isHeard(p) ? own.get(i) ?? [] : undefined;
    const said = parts ? parts.map((x) => mustGet(lineAt, x.line, "line")) : p.why === "text" ? linesSaying((theirs.length ? theirs : lines).filter(waits), file.toks.map((t) => t.norm), used) : [];
    apart.push({ ...p, lines: said.map((l) => l.first), ...(parts ? { parts } : {}) });
    if (!said.length) continue;
    // a clip inside a longer line leaves the line open for the clips that say the rest of it
    if (said.length > 1 || said[0].pieces.flatMap((x) => x.words).length <= file.toks.length) for (const l of said) used.add(l);
    for (const { norm } of file.toks) words.push({ tau: p.tau, spk: speakerOfLine(read, said[0]), norm });
    const spk = read(said[0]);
    if (spk === undefined) continue; // a bare paragraph, and no sequence is unlabelled: it is text in both
    const { from, to } = append(tape, { ...file, toks: file.toks.map((t) => ({ ...t, spk })) }, () => ({ t0: 0, t1: 0 }));
    for (let t = from; t < to; t++) played.push(t);
  }
  return { played, apart, words };
}

/** A draft's headings beside the markers of composition `compName`, as `project` has it now. */
export function headingSides(project: ResolvedProject, sources: Sources<string>, compName: string, draft: string): HeadingSides {
  const tape = readTape(project, sources), rc = findComp(project, compName);
  return placeHeadings(project, rc, draft, draftReader(sources), stream(tape, playsOf(project, rc.taus, tape), draft, sources).words);
}

/** The draft patched to say what composition `compName` plays. Throws when the project has no
 *  such composition, or a transcript is not its sequence's text (run `descript sync`). */
export async function pullComposition(doc: DescriptDocument, sources: Sources<string>, compName: string, draft: string): Promise<Pull> {
  const project = resolveProject(doc);
  const tape = readTape(project, sources);
  const comp = (doc.compositions ?? []).find((c) => c.name === compName);
  if (!comp) throw new Error(`the project has no composition "${compName}"`);
  const rc = findComp(project, compName);
  const plays = playsOf(project, rc.taus, tape);
  const { played, apart, words: said } = stream(tape, plays, draft, sources);
  const read = draftReader(sources);
  const words = patchDraft(tape, draft, played, read, HESITATIONS);
  const { lines } = draftModel(draft);
  const tapeLines = new Set(lines.filter((l) => read(l) !== undefined).map((l) => l.first));
  const asText = [...new Set(apart.filter((a) => a.why === "text").flatMap((a) => a.lines))].filter((l) => tapeLines.has(l)).sort((a, b) => a - b);
  const bareIsText = lines.some((l) => l.pieces.length > 0 && read(l) === undefined);
  // the words first: a heading is placed by them. Their lines are named as in the draft given.
  const { draft: headed, diffs } = followHeadings(placeHeadings(project, rc, words.draft, read, said));
  const [was, now] = [draft, words.draft].map((d) => draftModel(d).headings.map((h) => h.line));
  const headings = diffs.map((d) => (d.kind === "not in draft" ? d : { ...d, line: was[now.indexOf(d.line)] ?? d.line }));
  const { draft: pinned, pins, unpinned, guessed, playsOnce } = await pinTakes(tape, headed, played, read);
  const { draft: written, closed } = await closeJoins(tape, pinned, played, read, words.joins);
  const heardIn = (d: string) => (apart.some(isHeard) ? saidApart(stream(readTape(project, sources), plays, d, sources)) : []);
  const rest = { apart, asText, bareIsText, headings, pins, unpinned, guessed, playsOnce, draft: written, saidInDraft: heardIn(written) };
  // the lines that only got a pin, beside those whose words changed
  const before = headed.split("\n");
  const own = pins.map(({ line, after }) => ({ line, before: before[line - 1], after }));
  const changes = [...words.changes, ...own];
  for (const { before: mark, after } of closed) {
    const c = changes.find((x) => x.after.some((l) => l.includes(mark)));
    if (c) c.after = c.after.map((l) => l.replace(mark, () => after));
  }
  return { ...words, ...rest, changes };
}

/** The clips heard that no line of the draft says, and that an apply of it cannot pass over: `apply` neither
 *  takes such a clip out nor moves it, so the composition would not play the draft. One that plays a source's
 *  own recording is always one. One of a recording of no source is, when the draft said it before: `had`, a
 *  pull into the draft the two were last in step with. */
export const unsaidClips = (p: Pick<Pull, "apart">, had?: Pick<Pull, "apart">): ApartClip[] => {
  const said = new Set(had?.apart.flatMap((a) => (isHeard(a) && a.lines.length ? [a.tau] : [])));
  return p.apart.filter((a) => isHeard(a) && !a.lines.length && clipWords(a).length > 0 && (a.why === "recording" || said.has(a.tau)));
};

/** The draft's lines whose words are not the ones played, fillers apart: `p` is a pull into it. A `{@t}`, a
 *  ` ... ` and a line break say nothing of the words. */
export function notPlayed(p: Pick<Pull, "changes">): PullChange[] {
  const words = (text: string) => draftModel(text).lines.flatMap((l) => l.pieces.flatMap((x) => x.words.map((w) => w.norm))).filter((n) => !HESITATIONS.has(n)).join(" ");
  return p.changes.filter((c) => words(c.before) !== words(c.after.join("\n\n")));
}

/** The draft lines (1-based) a clip that is no source's is heard saying. Their words are on no tape,
 *  so the legal-cut check does not ask one for them. */
export const saidApart = (p: Pick<Pull, "apart">): number[] => [...new Set(p.apart.filter(isHeard).flatMap((a) => a.lines))];

/** The episode's transcripts read from disk; undefined when one is not named or not there. */
export function sourceTexts(ptr: EpisodePointers): Sources<string> | undefined {
  if (ptr.sources.some((s) => !s.transcript || !fs.existsSync(s.transcript))) return undefined;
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
