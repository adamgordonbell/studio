/**
 * commands-harness.ts — two people's edits made in both orders, and what is HEARD after each: what
 * test/commands-replay.test.ts and test/commands-replay-exact.test.ts hold the replay of commands to
 * (lib/fst/commands/).
 *
 * The check shares no code with what it checks. What is heard is worked out here clip by clip, from the
 * document alone; so is which tape an edit changed, and with it which pairs of edits have nothing in common.
 */
import { FIXTURES, SEQ, clipsOf, type FixtureName } from "./edit-table-fixtures.js";
import { mulberry32 } from "./seeded-rng.js";
import { halved, settled, silenced, uneven } from "./undo-harness.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { asComp, asRef, asSeq } from "../lib/clock-types.js";
import { compPlaces, trackPlaces } from "../lib/coordinate-clock.js";
import { capture } from "../lib/fst/commands/capture.js";
import type { Command } from "../lib/fst/commands/command.js";
import { receive, replica, type Outcome, type Replica } from "../lib/fst/commands/log.js";
import { buildCompRangeDeleteEdits, buildFstEdits, buildTrackRedactRangeEdits, type FstEdit } from "../lib/fst/edits.js";
import type { WriteRequest } from "../lib/fst/write-request.js";
import { trackById } from "../lib/id-types.js";
import { spreadEditsFromPlan } from "../lib/spread-edits.js";
import { trackSpeakerName } from "../lib/address.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { isSpacer } from "../lib/spacer.js";
import { isAudioTau, type AudioTau, type DescriptDocument, type ResolvedProject, type Tau } from "../lib/types.js";

type Rnd = ReturnType<typeof mulberry32>;
const pick = <T>(rnd: Rnd, xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];

// ─── what is heard ──────────────────────────────────────────────────────────

/** A piece of a recording, where it plays. */
interface Piece { rec: string; at: number; from: number; to: number; speed: number }
/** Each composition's and each track's pieces, by its id. */
export type Heard = Map<string, Piece[]>;
const NEAR = 1e-4;

/** The clips that play in a list, each with its start. */
function playing(taus: readonly Tau[], struckTakesTime: boolean): Piece[] {
  let at = 0;
  return taus.flatMap(({ audioSegment: a, isBlocked }) => {
    const start = at, speed = a?.speed || 1;
    if (!isBlocked || struckTakesTime) at += (a?.duration ?? 0) / speed;
    return a?.mediaRefId && !isBlocked && (a.gain ?? 1) > 0 ? [{ rec: a.mediaRefId, at: start, from: a.offset, to: a.offset + a.duration, speed }] : [];
  });
}
/** Pieces that go on one from the other are one, however the clips are split. */
function whole(pieces: Piece[]): Piece[] {
  const out: Piece[] = [];
  for (const p of [...pieces].sort((a, b) => (a.rec < b.rec ? -1 : a.rec > b.rec ? 1 : a.at - b.at))) {
    if (p.to - p.from < NEAR) continue;
    const l = out.at(-1);
    if (l && l.rec === p.rec && l.speed === p.speed && Math.abs(l.to - p.from) < NEAR && Math.abs(l.at + (l.to - l.from) / l.speed - p.at) < NEAR) l.to = p.to;
    else out.push({ ...p });
  }
  return out;
}
export function heardIn(p: ResolvedProject): Heard {
  const out: Heard = new Map();
  const tracks = new Map(p.doc.sequenceScenes!.map((s) => [s.id as string, playing(s.timeline.superTau.taus, true)]));
  for (const [id, pieces] of tracks) out.set(`track ${id}`, whole(pieces));
  const scenesOf = new Map(p.doc.mediaLibrary.mediaRefs.flatMap((r) => (r.audio?.trackSceneIds ? [[r.id as string, r.audio.trackSceneIds as string[]] as const] : [])));
  for (const c of p.doc.compositions) {
    const pieces = playing(c.timeline.superTau.taus, false).flatMap((o): Piece[] => {
      const scenes = scenesOf.get(o.rec);
      return !scenes ? [o] : scenes.flatMap((id) => tracks.get(id)!.flatMap((i): Piece[] => {
        const a = Math.max(o.from, i.at), b = Math.min(o.to, i.at + (i.to - i.from) / i.speed);
        return b <= a ? [] : [{ rec: i.rec, at: o.at + (a - o.from) / o.speed, from: i.from + (a - i.at) * i.speed, to: i.from + (b - i.at) * i.speed, speed: o.speed * i.speed }];
      }));
    });
    out.set(`comp ${c.id}`, whole(pieces));
  }
  return out;
}
/** Where two hearings part; null when a listener could not tell. */
export function heardApart(a: Heard, b: Heard): string | null {
  for (const [id, x] of a) {
    const y = b.get(id) ?? [];
    const said = (p: Piece | undefined) => (p ? `${p.rec} ${p.from.toFixed(4)}-${p.to.toFixed(4)} at ${p.at.toFixed(4)}` : "nothing");
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      const [p, q] = [x[i], y[i]];
      if (!p || !q || p.rec !== q.rec || p.speed !== q.speed || [p.at - q.at, p.from - q.from, p.to - q.to].some((d) => Math.abs(d) > NEAR)) return `${id}: ${said(p)} / ${said(q)}`;
    }
  }
  return null;
}

/** The tape that is played more, or less, in `b` than in `a`: `[home, recording, from, to, by how many]`. */
type Change = [home: string, rec: string, from: number, to: number, by: number];
export function tapeChanged(a: Heard, b: Heard): Change[] {
  const out: Change[] = [];
  for (const [home, x] of a) {
    const y = b.get(home) ?? [];
    for (const rec of new Set([...x, ...y].map((p) => p.rec))) {
      const marks = [...x.map((p) => [p, -1] as const), ...y.map((p) => [p, 1] as const)].filter(([p]) => p.rec === rec);
      const cuts = [...new Set(marks.flatMap(([p]) => [p.from, p.to]))].sort((m, n) => m - n);
      cuts.slice(1).forEach((to, i) => {
        const from = cuts[i], mid = (from + to) / 2;
        const by = marks.reduce((s, [p, w]) => s + (p.from <= mid && mid < p.to ? w : 0), 0);
        const l = out.at(-1);
        if (by === 0 || to - from < NEAR) return;
        if (l && l[0] === home && l[1] === rec && l[4] === by && Math.abs(l[3] - from) < NEAR) l[3] = to;
        else out.push([home, rec, from, to, by]);
      });
    }
  }
  return out;
}
export const sameChange = (a: Change[], b: Change[]): boolean =>
  a.length === b.length && a.every((x, i) => x[0] === b[i][0] && x[1] === b[i][1] && x[4] === b[i][4] && Math.abs(x[2] - b[i][2]) < NEAR && Math.abs(x[3] - b[i][3]) < NEAR);
/** The clips a write moves an edge of or takes, on what they cite: told from the clip lists alone. */
export function clipsChanged(a: ResolvedProject, b: ResolvedProject): Change[] {
  const raw = (p: ResolvedProject): Heard => new Map([
    ...p.doc.compositions.map((c) => [`comp ${c.id}`, whole(playing(c.timeline.superTau.taus, false))] as const),
    ...p.doc.sequenceScenes!.map((s) => [`track ${s.id}`, whole(playing(s.timeline.superTau.taus, true))] as const),
  ]);
  return tapeChanged(raw(a), raw(b));
}
/** s — an edit moves its edge this far rather than leave less, so two edits this near have to do with
 *  each other. */
const FRAME = 0.0201;
export const meet = (a: Change[], b: Change[], within = 0): boolean =>
  a.some((x) => b.some((y) => x[0] === y[0] && x[1] === y[1] && Math.min(x[3], y[3]) - Math.max(x[2], y[2]) > -within));

// ─── edits, as the page asks for them ───────────────────────────────────────

export const MADE = ["cut", "delete a range", "silence", "silence a range", "restore", "trim in", "trim out"] as const;
export type MadeKind = (typeof MADE)[number];

const sounding = (taus: readonly Tau[]): AudioTau[] => taus.filter((t): t is AudioTau => isAudioTau(t) && !t.isBlocked && t.audioSegment.duration > 0.1);

/** Two instants of `[lo, hi]`: anywhere, at its ends, at a mark (an edge the other edit has), or a hair off one. */
function twoOf(rnd: Rnd, lo: number, hi: number, marks: readonly number[], longest = 3): [number, number] | null {
  const near = marks.filter((m) => m >= lo && m <= hi);
  const one = (free: () => number, end: number): number => {
    const r = rnd();
    const t = r < 0.35 && near.length > 0 ? pick(rnd, near) + pick(rnd, [0, 0, 0, 0.004, -0.01, 0.015, -0.03, 0.3]) : r > 0.88 ? end : free();
    return Math.min(hi, Math.max(lo, t));
  };
  const a = one(() => lo + rnd() * (hi - lo), lo);
  const b = one(() => a + 0.03 + rnd() * longest, hi);
  return b - a > 0.02 ? [a, b] : null;
}

/** A write of this kind somewhere on `p`; null when there is no place for it. */
export function askFor(p: ResolvedProject, kind: MadeKind, rnd: Rnd, marks: readonly number[]): WriteRequest | null {
  const edit = (e: object): WriteRequest => ({ kind: "edit", edit: e as FstEdit });
  const track = pick(rnd, p.tracks), { composition: c, taus } = pick(rnd, p.compositions);
  const comp = c.name!, id = trackById(track.mediaRef.id);
  const places = trackPlaces(track.scene.timeline.superTau.taus);
  const clips = sounding(taus);
  if (clips.length === 0) return null;
  const clip = pick(rnd, clips), { offset, duration, mediaRefId: refId } = clip.audioSegment;
  // a track runs for hours and a composition plays minutes of it: mostly where the two have to do with each other
  const [lo, hi] = p.sequences.some((q) => q.mediaRef.id === refId) && rnd() < 0.6 ? [offset, offset + duration] : [0, places.at(-1)!.end];
  const there = places.filter((x) => x.end > lo && x.start < hi);
  switch (kind) {
    case "cut": {
      const s = twoOf(rnd, offset, offset + duration, marks);
      return s && edit({ op: "cut", comp, tauId: clip.id, refId, s0: asRef(s[0]), s1: asRef(s[1]) });
    }
    case "delete a range": {
      const at = compPlaces(taus), end = at.at(-1)!.end;
      const s = twoOf(rnd, 0, end, at.map((x) => x.start), 6);
      return s && { kind: "delete-range", range: { comp, t0: asComp(s[0]), t1: asComp(s[1]) } };
    }
    case "silence": {
      const on = there.filter((x) => isAudioTau(x.tau));
      if (on.length === 0) return null;
      const { start, end } = pick(rnd, on), s = twoOf(rnd, Math.max(lo, start), Math.min(hi, end), marks);
      return s && edit({ op: "redact", clock: "seq", track: id, s0: asSeq(s[0]), s1: asSeq(s[1]) });
    }
    case "silence a range": {
      const s = twoOf(rnd, lo, Math.min(hi, places.at(-1)!.end), marks, 5);
      return s && { kind: "silence-range", range: { track: id, s0: asSeq(s[0]), s1: asSeq(s[1]) } };
    }
    case "restore": {
      const quiet = places.filter((x) => isSpacer(x.tau.audioSegment));
      if (quiet.length === 0) return null;
      const { start, end } = pick(rnd, quiet), len = rnd() < 0.4 ? end - start : (end - start) * rnd();
      const [s0, s1] = rnd() < 0.5 ? [start, start + len] : [end - len, end];
      return edit({ op: "restore", track: id, s0: asSeq(s0), s1: asSeq(s1) });
    }
    case "trim in": {
      const s = twoOf(rnd, offset + 0.03, offset + duration - 0.03, marks);
      return s && edit({ op: "trim", comp, tauId: clip.id, edge: rnd() < 0.5 ? "start" : "end", toSrcTime: asRef(pick(rnd, s)) });
    }
    case "trim out": {
      const by = 0.05 + rnd() * 1.5, end = rnd() < 0.5;
      const to = end ? offset + duration + by : offset - by;
      return to < 0 ? null : edit({ op: "trim", comp, tauId: clip.id, edge: end ? "end" : "start", toSrcTime: asRef(to) });
    }
  }
}

/** The write made as the server makes it today. Throws when it is refused. */
export function today(p: ResolvedProject, w: WriteRequest): ResolvedProject {
  const edits = w.kind === "edit" ? buildFstEdits(p, w.edit) : w.kind === "delete-range" ? buildCompRangeDeleteEdits(p, w.range) : w.kind === "silence-range" ? buildTrackRedactRangeEdits(p, w.range).edits : null;
  if (!edits) throw new Error(`not made here: ${w.kind}`);
  return applyEdits(p, edits, { share: true });
}

/** The times a write names, for the other one to be near. */
export function marksOf(w: WriteRequest): number[] {
  const all = w.kind === "edit" ? w.edit : w.kind === "delete-range" || w.kind === "silence-range" ? w.range : {};
  return Object.entries(all).flatMap(([k, v]) => (typeof v === "number" && ["s0", "s1", "toSrcTime"].includes(k) ? [v] : []));
}

export interface Asked { kind: MadeKind; write: WriteRequest; after: ResolvedProject }
export function ask(p: ResolvedProject, rnd: Rnd, marks: readonly number[] = [], kinds: readonly MadeKind[] = MADE): Asked | null {
  for (let i = 0; i < 10; i++) {
    const kind = pick(rnd, kinds), write = askFor(p, kind, rnd, marks);
    if (!write) continue;
    try {
      return { kind, write, after: today(p, write) };
    } catch {
      continue; // refused today too
    }
  }
  return null;
}

/** A spread, as planned ones are: silence of one length into two tracks, at two points, neither in a word. */
export function spreadOf(p: ResolvedProject, rnd: Rnd, marks: readonly number[] = []) {
  const sq = pick(rnd, p.sequences.filter((s) => s.tracks.length === 2));
  const names = sq.tracks.map((t) => trackSpeakerName(p, t));
  const [first, second] = rnd() < 0.5 ? names : [names[1], names[0]];
  const end = Math.min(...sq.tracks.map((t) => trackPlaces(t.scene.timeline.superTau.taus).at(-1)!.end));
  const a = marks.length > 0 && rnd() < 0.5 ? pick(rnd, marks) : rnd() * (end - 2);
  if (!first || !second || a < 0.1 || a > end - 1) return null;
  const words = p.sequenceWordsById.get(sq.mediaRef.id) ?? [];
  const clear = (t: number): number => {
    for (const w of words) if (w.startTime < t && t < w.endTime) t = w.endTime;
    return Math.min(end - 0.1, Math.ceil(t * 10 - 1e-6) / 10);
  };
  const pSecond = clear(Math.round(a * 10) / 10), pFirst = clear(Math.round((a + 0.1 + rnd() * 2) * 10) / 10);
  if (pFirst <= pSecond) return null;
  const plan = { first, second, pSecond: asSeq(pSecond), pFirst: asSeq(pFirst), d: Math.ceil((0.1 + rnd() * 1.5) * 10) / 10 };
  return { plan, make: (q: ResolvedProject): ResolvedProject => {
    const r = spreadEditsFromPlan(q, plan);
    if ("reason" in r) throw new Error(r.reason);
    return applyEdits(q, r.edits, { share: true });
  } };
}

// ─── the documents ──────────────────────────────────────────────────────────

/** `plain`, whose composition goes on to play its second clip and then its first one again. */
export function playsTwice(): DescriptDocument {
  const doc = FIXTURES.plain(), clips = clipsOf(doc);
  clips.push({ ...structuredClone(clips[1]), id: "cut-2-again" }, { ...structuredClone(clips[0]), id: "cut-1-again" });
  return doc;
}
/** Every small document, as it is and with some of each track silenced; and three of them with their clips in
 *  two, with silences not as long as what they hide, and with silence put in. */
export function smallProjects(): [string, ResolvedProject][] {
  return [...(Object.keys(FIXTURES) as FixtureName[]), "twice" as const].flatMap((f): [string, ResolvedProject][] => {
    const p = settled(resolveProject(f === "twice" ? playsTwice() : FIXTURES[f](), f === "twins" ? { scope: { sequenceRefIds: [SEQ] } } : undefined));
    const quiet = settled(silenced(p));
    const more = (): [string, ResolvedProject][] => [
      ["halves", settled(halved(p))], ["gapped", settled(uneven(p))],
      ["spread", spreadOf(p, mulberry32(5))!.make(p)], ["quiet, spread", spreadOf(quiet, mulberry32(9))!.make(quiet)],
    ];
    return [[f, p], [`${f}, quiet`, quiet], ...(f === "plain" || f === "twice" || f === "struck" ? more().map(([n, q]): [string, ResolvedProject] => [`${f}, ${n}`, q]) : [])];
  });
}

// ─── both ways ──────────────────────────────────────────────────────────────

export interface Result { is: Outcome["is"]; project: ResolvedProject; why?: string }
/** One command, on its own, on a document. */
export function made(p: ResolvedProject, c: Command): Result {
  const r = receive(replica(p), { ...c, needs: [] }), o = r.outcomes.get(c.id)!;
  return { project: r.project, ...o };
}
/** How a write gets onto another document: by its command. A test that plants a fault puts another in. */
export type Replay = (on: ResolvedProject, a: Asked, c: Command) => Result;
const byCommand: Replay = (on, _a, c) => made(on, c);

export interface Tally {
  runs: number;
  clean: number;
  done: number;
  conflict: number;
  /** runs whose two edits have nothing in common, and how many of those came out a conflict */
  apart: number;
  cautious: number;
  /** writes that had no command */
  unsaid: number;
  /** runs with no conflict whose two orders are heard to differ */
  wrong: string[];
}
export const tally = (): Tally => ({ runs: 0, clean: 0, done: 0, conflict: 0, apart: 0, cautious: 0, unsaid: 0, wrong: [] });

function count(t: Tally, x: Result, y: Result, apart: boolean, what: () => string, also?: () => string | null): void {
  t.runs++;
  t.apart += Number(apart);
  if (x.is === "conflict" || y.is === "conflict") { t.conflict++; t.cautious += Number(apart); return; }
  if (x.is === "done" || y.is === "done") t.done++;
  else t.clean++;
  const d = also ? also() : heardApart(heardIn(x.project), heardIn(y.project));
  if (d) t.wrong.push(`${what()}\n  ${d}`);
}

/** Two writes made on one document: A then B replayed, against B then A replayed. */
export function pair(p: ResolvedProject, name: string, rnd: Rnd, t: Tally, replay: Replay = byCommand): void {
  const a = ask(p, rnd), b = a && ask(p, rnd, marksOf(a.write));
  if (!a || !b) return;
  const ca = capture(p, a.write, { page: "a", n: 1 }, []), cb = capture(p, b.write, { page: "b", n: 1 }, []);
  if (ca.is === "none" || cb.is === "none") { t.unsaid++; return; }
  const ab = replay(a.after, b, cb.command), ba = replay(b.after, a, ca.command);
  const apart = !meet(clipsChanged(p, a.after), clipsChanged(p, b.after), FRAME);
  count(t, ab, ba, apart, () => `${name}: ${JSON.stringify([a.write, b.write])}`);
}

/** A write, and a spread made meanwhile by another: the write replayed after it, against the spread made after
 *  the write. A spread puts its two silences in at two points; between them the tracks are no longer side by
 *  side as they were. A write with an edge there cannot come out the same both ways (the later spread pushes
 *  audio past an edge that is there already): then what the replay is held to is the tape it takes or gives. */
export function besideASpread(p: ResolvedProject, name: string, rnd: Rnd, t: Tally, replay: Replay = byCommand): void {
  const a = ask(p, rnd), spread = a && spreadOf(p, rnd, marksOf(a.write));
  if (!a || !spread) return;
  const ca = capture(p, a.write, { page: "a", n: 1 }, []);
  if (ca.is === "none") { t.unsaid++; return; }
  let after: ResolvedProject, both: ResolvedProject;
  try {
    [after, both] = [spread.make(p), spread.make(a.after)];
  } catch { return; } // no such spread today
  const { pFirst, pSecond } = spread.plan;
  const edges = [...marksOf(a.write), ...clipsChanged(p, a.after).filter(([home]) => home.startsWith("comp ")).flatMap(([, , from, to]) => [from, to])];
  const apart = !edges.some((e) => e > pSecond - FRAME && e < pFirst + FRAME);
  const y = replay(after, a, ca.command);
  const tape = () => (sameChange(tapeChanged(heardIn(after), heardIn(y.project)), tapeChanged(heardIn(p), heardIn(a.after))) ? null : "it takes or gives other tape");
  count(t, { is: "made", project: both }, y, apart, () => `${name}: ${JSON.stringify([a.write, spread.plan])}`, apart ? undefined : () => heardApart(heardIn(both), heardIn(y.project)) && tape());
}

// ─── one page's edits, one after another ────────────────────────────────────

export interface Session { commands: Command[]; after: ResolvedProject }
export function session(p: ResolvedProject, rnd: Rnd, page: string, length: number): Session {
  let after = p;
  const commands: Command[] = [], marks: number[] = [];
  for (let i = 0; i < length * 2 && commands.length < length; i++) {
    const a = ask(after, rnd, marks);
    const c = a && capture(after, a.write, { page, n: commands.length + 1 }, commands);
    if (!a || !c || c.is === "none") continue;
    commands.push(c.command);
    after = a.after;
    marks.push(...marksOf(a.write));
  }
  return { commands, after };
}
export const play = (p: ResolvedProject, commands: readonly Command[]): Replica => commands.reduce((r, c) => receive(r, c), replica(p));
export const conflicts = (r: Replica): string[] => [...r.outcomes].flatMap(([id, o]) => (o.is === "conflict" ? [`${id}: ${o.why}`] : []));
export function shuffled<T>(xs: readonly T[], rnd: Rnd): T[] {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
