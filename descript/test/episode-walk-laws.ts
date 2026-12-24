/**
 * episode-walk-laws.ts — what must hold after each command, whatever was edited before it. One function a
 * law; the message of a broken one names it.
 */
import { expect } from "vitest";
import { draftModel, type DraftModelLine } from "../lib/build/draft-model.js";
import { findComp } from "../lib/comp-edits.js";
import { markersByTau } from "../lib/comp-roundtrip/pull.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { needsPull } from "../lib/episode/three-way.js";
import { alignDraft } from "../lib/episode/comp-to-draft.js";
import { inStep, type Pull } from "../lib/episode/comp-plays.js";
import { countWords } from "../lib/episode/step-words.js";
import { isApart, playsOf, tapePlayed } from "../lib/episode/plays.js";
import { draftReader, unlabelledSource } from "../lib/episode/sources.js";
import { placeDraft } from "../lib/episode/sync-text.js";
import { readTape } from "../lib/episode/tape.js";
import { HESITATIONS } from "../lib/filler-detect.js";
import { getOrMake } from "../lib/maps.js";
import { wordKeys } from "../lib/word-key.js";
import { addLine, heardClips, pick, recut, wordsOf, type Rand } from "../lib/episode/walk-edits.js";
import { differences, type Difference } from "../lib/episode/heard-oracle.js";
import { build, COMP, expectCleanCut, expectInStep, expectOthersSame, pull, since, speech, tausOf, tryApply, type Applied, type Episode } from "./episode-walk-harness.js";

async function law(name: string, holds: () => void | Promise<void>): Promise<void> {
  try {
    await holds();
  } catch (e) {
    throw new Error(`law broken: ${name}\n${e instanceof Error ? e.message : String(e)}`);
  }
}

/** `toBe`, saying the whole of both. */
function same(got: string, want: string, what = ""): void {
  if (got !== want) throw new Error(`${what}\n   got:  ${got}\n   want: ${want}`);
}

/** What is heard against what the draft says, by the test's own reckoning (lib/episode/heard-oracle.ts). Not counted: two
 *  people over each other, and bare paragraphs no sequence is cut into. */
export const heardOtherwise = (ep: Episode): Difference[] =>
  differences(ep.doc, COMP, ep.draft, { silent: !unlabelledSource(ep.sources) }).filter((d) => d.what !== "over each other");

/** `check` is sound: it holds of words only when nothing else is heard than the draft says, and counts words only when something is. */
export const checkIsSound = (ep: Episode, p: Pull): Promise<void> =>
  law("check holds only when the draft's words are what is heard, and fails on words only when they are not", () => {
    const heard = heardOtherwise(ep);
    if (inStep(p)) same(said(heard), "", "check holds");
    else if (p.places.length) expect(heard, `check fails on ${countWords(p.places)}`).not.toEqual([]);
    else same(said(heard.filter((d) => !waitsFor(p, d))), "", "check names no word");
  });
/** Is it a line the commands say is still text? */
const waitsFor = (p: Pull, d: Difference): boolean => d.what === "still text" && p.asText.some((l) => l <= d.line);

/** `descript pull`, held to its laws. `waits`: lines are left that only an apply can put in. */
export async function pullHeld(ep: Episode): Promise<Episode & { waits: boolean }> {
  const p = await pull(ep), after = { ...ep, draft: p.draft };
  await checkIsSound(ep, p);
  await law("a pulled draft is a clean cut of its sources", () => expectCleanCut(after, p.saidInDraft));
  const again = await pull(after);
  await law("a second pull changes nothing", () => same(again.draft, after.draft));
  await law("after a pull the two are in step, but for lines that wait for an apply", () => {
    same(said([...again.changes, ...again.unpinned, ...again.headings]), "");
  });
  await law("after a pull the draft says what is heard, and a line that is still text is named", () => {
    same(said(heardOtherwise(after).filter((d) => !waitsFor(again, d))), "");
  });
  return { ...after, waits: p.asText.length > 0 };
}
const said = (xs: readonly unknown[]): string => xs.map((x) => JSON.stringify(x)).join("\n");

/**
 * A pull of a composition edited since it was in step with the draft (`was`) writes only what the edit is
 * about: a line whose clips are as they were, still one after the other, is in the new draft word for word
 * and comma for comma. (It may get a `{@t}`, for the lines around it are others now, and what is put in after
 * it may join it.) A line with a marker on it is not asked: one inside it makes it two.
 */
export const pullIsMinimal = (was: Episode, edited: Episode, after: Episode): Promise<void> =>
  law("a pull changes only the lines the composition's change concerns", async () => {
    const own = clipsOfLines(was, await pull(was)), now = tausOf(edited.doc).map((t) => t.id);
    const before = new Map(tausOf(was.doc).map((t) => [t.id, JSON.stringify(t)]));
    const stay = new Set(tausOf(edited.doc).filter((t) => before.get(t.id) === JSON.stringify(t)).map((t) => t.id));
    const marked = markersByTau(findComp(resolveProject(structuredClone(edited.doc)), COMP));
    for (const l of draftModel(was.draft).lines) {
      const ids = [...(own.get(l.first) ?? [])], at = now.indexOf(ids[0]);
      if (!ids.length || ids.some((id, i) => !stay.has(id) || now[at + i] !== id || marked.has(id))) continue;
      const text = was.draft.slice(l.pieces[0].range.start, l.pieces[l.pieces.length - 1].range.end);
      if (!after.draft.includes(text)) same("", text, `line ${l.first} is gone, and its clips are as they were`);
    }
  });

/** `descript apply --restore`, held to its laws. Refused, it says why and the episode is as it was.
 *  `recorded`: the draft the two were last in step with, when that is known. */
export async function applyHeld(ep: Episode, recorded?: string): Promise<{ after: Episode; refused?: string[] }> {
  const was = JSON.stringify(ep.doc);
  const done = await tryApply(ep, recorded);
  await law("apply leaves what it was given as it was", () => expect(JSON.stringify(ep.doc) === was).toBe(true));
  if ("refused" in done) {
    await law("a refusal says why", () => expect(done.refused.join("").trim()).not.toBe(""));
    return { after: ep, refused: done.refused };
  }
  const { after } = done, p = await pull(after);
  await law("after an apply a pull writes no word and no heading, only a {@t}", () => {
    same(speech(p.draft).join(" "), speech(after.draft).join(" "));
    same(said([...p.headings, ...p.asText]), "");
  });
  await law("apply touches only the clips the draft's change concerns", () => expectMinimal(ep, done));
  return { after: await pullHeld(after) };
}

/** Every reader agrees, and `check` passes. */
export const everyReader = async (ep: Episode): Promise<void> => {
  await law("check passes, and every reader gives what is heard", () => expectInStep(ep));
  await checkIsSound(ep, await pull(ep));
};

/** A build of a draft that is in step plays each word from where the composition does, or the pull said it would not. */
export const buildPlaysTheSame = (ep: Episode): Promise<void> =>
  law("a build of the draft plays the same places", async () => {
    if ((await pull(ep)).playsOnce.length) return;
    const places = (e: Episode) => {
      const project = resolveProject(structuredClone(e.doc)), tape = readTape(project, e.sources);
      return tapePlayed(project, tausOf(e.doc), tape).filter((t) => !HESITATIONS.has(tape.toks[t].norm)).map((t) => `${tape.toks[t].norm}@${tape.toks[t].t0.toFixed(2)}`);
    };
    const [is, was] = [places(await build(ep)), places(ep)];
    const at = Array.from({ length: Math.max(is.length, was.length) }, (_, i) => i).find((i) => is[i] !== was[i]);
    if (at !== undefined) same(is.slice(Math.max(0, at - 3), at + 12).join(" "), was.slice(Math.max(0, at - 3), at + 12).join(" "));
  });

/**
 * What the record of the last time in step tells (lib/episode/step-record.ts). `ep` is in step, so its draft
 * is the record; then a clip is cut by ear, a line is written into the draft, and both.
 */
export async function recordTells(ep: Episode, r: Rand): Promise<void> {
  const recorded = ep.draft;
  const written = addLine(!ep.voices && !!unlabelledSource(ep.sources) && r() < 0.5)(ep, r);
  const lines = (e: Episode) => e.draft.split("\n\n").map((b) => b.trim());
  const line = lines(written).find((b) => !lines(ep).includes(b));
  if (line === undefined) return;
  await law("a line written into the draft is the draft's own, and apply needs no flag for it", async () => {
    const s = await since(written, recorded);
    same(said([...s.theirs, ...s.both]), "");
    same(s.mine.map((c) => c.after).join("\n"), line);
    same(s.draft, written.draft);
  });
  const clips = heardClips(ep).filter((t) => wordsOf(ep, t).some((w) => !HESITATIONS.has(wordKeys(w.bare)[0] ?? "um")));
  if (clips.length < 2) return;
  const cut = { ...recut(ep, pick(r, clips), []), draft: recorded };
  await law("a clip cut by ear is the composition's edit: apply of the untouched draft is refused", async () => {
    const s = await since(cut, recorded);
    same(said([...s.mine, ...s.both]), "");
    expect(needsPull(s.moved), "nothing to pull").toBe(true);
    const words = (d: string) => speech(d).filter((w) => !HESITATIONS.has(w)).length;
    expect(words(s.draft)).toBeLessThan(words(recorded));
    same(s.draft, (await pull(cut)).draft);
  });
  await law("both at once: the line is the draft's, the cut the composition's; a pull takes the cut and leaves the line, and then apply puts it in", async () => {
    const at = { ...written, doc: cut.doc }, s = await since(at, recorded);
    expect(needsPull(s.moved), "nothing to pull").toBe(true);
    if (s.both.length) return; // the line went into the words that were cut
    expect(s.mine.map((c) => c.after).join("\n")).toContain(line);
    const pulled = { ...at, draft: s.draft };
    expect(lines(pulled)).toContain(line);
    expect(needsPull((await since(pulled, s.played)).moved), "there is more to pull").toBe(false);
    const done = await tryApply(pulled, s.played);
    if ("refused" in done) {
      // for what the line is, and so with no cut too; or the cut took out what stood between it and a clip that plays its words
      const twice = done.refused.some((x) => x.includes("audio played twice"));
      expect(twice || "refused" in (await tryApply(written, recorded)), `refused only after the cut: ${done.refused.join("; ")}`).toBe(true);
      return;
    }
    const p = await pull(done.after);
    same(speech(p.draft).join(" "), speech(pulled.draft).join(" "));
  });
}

// ─── which clips a draft's change concerns ───────────────────────────────────

const saying = (l: DraftModelLine) => `${l.kind === "quote" ? l.speaker.toLowerCase() : ""}|${l.pieces.flatMap((p) => p.words.map((w) => w.norm)).join(" ")}`;

/** Per line of a draft in step with the composition, the clips it is heard from. */
function clipsOfLines(ep: Episode, p: Pull): Map<number, Set<string>> {
  const project = resolveProject(structuredClone(ep.doc)), tape = readTape(project, ep.sources);
  const plays = playsOf(project, tausOf(ep.doc), tape).flatMap((x) => (isApart(x) ? [] : x.toks.map((t) => ({ t, tau: x.tau }))));
  const out = new Map<number, Set<string>>();
  const add = (line: number, tau: string) => void getOrMake(out, line, () => new Set<string>()).add(tau);
  const { said } = alignDraft(tape, placeDraft(tape, ep.draft, draftReader(ep.sources)), plays.map((x) => x.t));
  let at = 0;
  for (const d of said) if (d.tok >= 0) { while (plays[at].t !== d.tok) at++; add(d.piece.line + 1, plays[at++].tau); }
  for (const a of p.apart) for (const l of a.lines) add(l, a.tau);
  return out;
}

/**
 * The draft the composition had (what a pull of it writes) against the draft applied, line by line:
 *
 *   worded anew   a line only one of the two has. Its clips may be cut, and the clips either side of a new
 *                 line may run on into it.
 *   carried       a line both have, but not in one order. The clips moved are no more than those of the
 *                 lines left when the most clips that can stay in order do.
 *
 * Every other clip is byte for byte as it was, in the same order.
 */
async function expectMinimal(ep: Episode, { after, result, plan }: Applied): Promise<void> {
  const now = await pull(ep), had = { ...ep, draft: now.draft };
  const own = clipsOfLines(had, await pull(had));
  const a = draftModel(had.draft).lines.filter((l) => l.pieces.length), b = draftModel(ep.draft).lines.filter((l) => l.pieces.length);
  const retaken = new Set(plan.asPush.retakes.map((x) => x.line));
  const weight = (l: DraftModelLine) => own.get(l.first)?.size ?? 0;
  const alike = (x: DraftModelLine, y: DraftModelLine) => saying(x) === saying(y) && !retaken.has(y.first);
  // the lines that stay in order, by the most clips
  const best = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) best[i][j] = Math.max(best[i + 1][j], best[i][j + 1], alike(a[i], b[j]) ? best[i + 1][j + 1] + weight(a[i]) : 0);
  const stay = new Set<DraftModelLine>(), left = new Set(b);
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (best[i][j] === best[i + 1][j]) i++;
    else if (best[i][j] === best[i][j + 1]) j++;
    else { stay.add(a[i++]); left.delete(b[j++]); }
  }
  const concerned = new Set<string>(plan.plan.dropTexts);
  const carried = new Set<string>();
  for (const l of a.filter((x) => !stay.has(x))) {
    const to = [...left].find((x) => alike(l, x));
    if (to) left.delete(to);
    // of a line that was played twice and is wanted once, either may be the one that goes
    const twins = to ? [] : a.filter((x) => alike(l, x));
    for (const x of [l, ...twins]) for (const id of own.get(x.first) ?? []) (to ? carried : concerned).add(id);
  }
  // a clip that says nothing goes with the clip before it
  const taus = tausOf(ep.doc), voiced = new Set([...own.values()].flatMap((s) => [...s]));
  const withSilent = (ids: ReadonlySet<string>) => { let on = false; return new Set(taus.flatMap((t) => { if (voiced.has(t.id)) on = ids.has(t.id); return on || ids.has(t.id) ? [t.id] : []; })); };
  const beside = new Set<string>();
  const final = tausOf(after.doc), born = new Set(final.filter((t) => !taus.some((x) => x.id === t.id)).map((t) => t.id));
  final.forEach((t, i) => { if (born.has(t.id)) for (const n of [final[i - 1], final[i + 1]]) if (n) beside.add(n.id); });
  // a clip two lines are heard from is cut when a line goes in between them
  const heardBy = new Map<string, number>();
  for (const ids of own.values()) for (const id of ids) heardBy.set(id, (heardBy.get(id) ?? 0) + 1);
  for (const [id, n] of heardBy) if (n > 1) beside.add(id);
  // or it was the neighbour, and is now in one clip with words brought back: the two ran on from each other on the tape
  const end = (x: { offset: number; duration: number }) => x.offset + x.duration;
  for (const { id, audioSegment: x } of taus) {
    const joined = final.some(({ audioSegment: y }) => x && y && y.mediaRefId === x.mediaRefId && y.offset <= x.offset + 1e-3 && end(y) >= end(x) - 1e-3 && y.duration > x.duration + 1e-3);
    if (joined) beside.add(id);
  }
  const may = withSilent(concerned);
  const recut = [...result.touched].filter((id) => taus.some((t) => t.id === id) && !may.has(id) && !beside.has(id));
  const say = (id: string) => taus.find((t) => t.id === id)?.text.string.trim().slice(0, 60) ?? id;
  same(recut.map(say).join(" | "), "", "re-cut, and no changed line is heard from them");

  const moved = result.steps.flatMap(({ edits }) => edits.flatMap((e) => (e.type === "moveTaus" ? e.tauIds : []))).filter((id) => taus.some((t) => t.id === id));
  const spare = concerned.size + carried.size + taus.filter((t) => !voiced.has(t.id)).length;
  expect(moved.length, `clips moved, of ${taus.length}: ${moved.slice(0, 4).map(say).join(" | ")}`).toBeLessThanOrEqual(spare);
  expectOthersSame(ep.doc, after.doc, new Set([...concerned, ...result.touched, ...moved]));
}
