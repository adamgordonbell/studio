/**
 * receipt.ts — what a write says it did: the one form every write command prints, as lines or as JSON.
 *
 *   in      the project before the write and after it, and what the command knows of the save
 *   out     what is heard differently, and what is left to do, each step as the command that does it
 *   owns    how a change is told: by composition and sequence, each clip by its name, times as heard
 *           now, words lost and gained; never by position
 *   not     how it was saved or undone, nor the findings (their rows come in ready made)
 *
 * The changes are read off the two documents, not off the edits: what an edit was meant to do and what
 * the project now plays are not always the same.
 */
import { compLength, compPlaces, trackPlaces } from "./coordinate-clock.js";
import { clipName } from "./clip-name.js";
import { diffWords } from "./text/word-diff.js";
import { sequenceLabel } from "./doc-helpers.js";
import { isHeard } from "./heard.js";
import { trackSpeakerName } from "./address.js";
import type { ResolvedProject, Tau } from "./types.js";
import { formatTimeHundredths } from "./utils.js";

/** One clip of a composition, where the change reached it. */
export interface ClipChange {
  clip: string;
  /** `changed`: it sounds different, or has other words. `moved`: the same, after another clip than before */
  what: "changed" | "new" | "gone" | "moved";
  /** where it plays in the composition, and which stretch of its source, `m:ss.ss–m:ss.ss` */
  was?: { at: string; source: string };
  now?: { at: string; source: string };
}

/** A stretch of the text that is other words now. */
export interface WordsChange {
  lost?: string;
  gained?: string;
}

/** One composition or sequence that is heard differently. */
export interface PlaceChange {
  composition?: string;
  sequence?: string;
  /** how long it plays, before and after */
  length: [string, string];
  clips?: ClipChange[];
  /** stretches of a track that play no more, or play again, in sequence time */
  silenced?: { track: string; at: string }[];
  sounding?: { track: string; at: string }[];
  /** its text, before and after, each stretch that differs */
  words?: WordsChange[];
}

/** A Problems row, as a receipt names it. */
export interface RowSaid {
  id: string;
  at: string;
  tier: string;
  rule: string;
  said: string;
  /** what it is about, by id: the panel's key, the same for the same problem whatever its sentence says */
  about: string;
  /** its clip, and the edge that is cut: what `edge --clip <clip> --edge <edge>` takes */
  clip?: string;
  edge?: "start" | "end";
}

/** The Problems rows after the write, against those before it. */
export interface RowsAfter {
  /** each row the command was given: is its problem gone? `now`: the row that is the same problem still there.
   *  And any other row whose problem only moved with the edit, always `not fixed` */
  asked: { id: string; state: "fixed" | "not fixed" | "ignored"; now?: RowSaid }[];
  /** open rows that were not there before: the write made them */
  new: RowSaid[];
  /** other rows it cleared */
  cleared: { id: string; tier: string }[];
  /** rows still open in the composition */
  open: number;
}

export interface Step {
  run: string;
  why: string;
}

export interface Receipt {
  project: { id: string; name?: string };
  /** where the project stood and stands: the editor's `<seq>:<hash>`, or Descript's own revision */
  head: { before: string; after: string };
  /** false: something changed and is not known to be saved */
  saved: boolean;
  /** the History runs it left, oldest first */
  runs: string[];
  heard: PlaceChange[];
  rows?: RowsAfter;
  /** why the rows could not be looked at again: whether a problem is fixed is not known */
  rowsUnread?: string;
  /** what is owed after it, in order */
  then: Step[];
  /** the command that takes back this write and nothing else */
  undo?: string;
  /** why no command does */
  noUndo?: string;
}

// ── what is heard differently ─────────────────────────────────

const span = (a: number, b: number): string => `${formatTimeHundredths(a)}–${formatTimeHundredths(b)}`;
const wordsIn = (t: string): string[] => t.split(/\s+/).filter(Boolean);

/** More words than this apart, and the whole stretch is given as one change. */
const MAX_EDITS = 400;

/** The stretches where the words differ. */
export function wordsChanged(was: string, now: string): WordsChange[] {
  const a = wordsIn(was), b = wordsIn(now);
  const hunks = diffWords(a, b, MAX_EDITS) ?? [{ a0: 0, a1: a.length, b0: 0, b1: b.length }];
  return hunks.map(({ a0, a1, b0, b1 }) => ({ ...(a1 > a0 ? { lost: a.slice(a0, a1).join(" ") } : {}), ...(b1 > b0 ? { gained: b.slice(b0, b1).join(" ") } : {}) }));
}

/** A clip as it is heard. `sound`: what plays in it, each recording's own stretch: a clip whose sequence
 *  moved under it plays the same, and one with a word silenced in the sequence does not. */
interface Heard { id: string; at: string; source: string; sound: string; text: string }

function heardClips(project: ResolvedProject, taus: readonly Tau[]): Heard[] {
  const tracksOf = new Map<string, Piece[][]>(project.sequences.map((s) => [s.mediaRef.id, s.tracks.map((t) => playing(trackPlaces(t.scene.timeline.superTau.taus)))]));
  return compPlaces(taus).flatMap(({ tau, start, end }) => {
    const a = tau.audioSegment;
    if (!a || !isHeard(tau) || end <= start) return [];
    const from = a.offset, to = a.offset + a.duration;
    const inner = tracksOf.get(a.mediaRefId ?? "");
    const pieces = inner
      ? inner.map((track) => track.filter((p) => p.end > from + EPS && p.start < to - EPS).map((p) => {
          const lo = Math.max(p.start, from), hi = Math.min(p.end, to);
          return `${p.ref}@${(p.offset + (lo - p.start) * p.speed).toFixed(2)}:${(lo - from).toFixed(2)}+${(hi - lo).toFixed(2)}x${p.gain}`;
        }))
      : [`${a.mediaRefId}@${from.toFixed(2)}+${(to - from).toFixed(2)}`];
    return [{ id: tau.id, at: span(start, end), source: span(from, to), sound: JSON.stringify([pieces, a.gain ?? 1, a.speed ?? 1]), text: tau.text.string }];
  });
}

const EPS = 1e-3;
interface Piece { ref?: string; start: number; end: number; offset: number; speed: number; gain: number }
/** What a track plays, clips that run on from each other as one: a split changes nothing heard. */
function playing(places: readonly { tau: Tau; start: number; end: number }[]): Piece[] {
  const out: Piece[] = [];
  for (const { tau, start, end } of places) {
    const a = tau.audioSegment;
    if (!a || !isHeard(tau) || end <= start) continue;
    const speed = a.speed ?? 1, gain = a.gain ?? 1;
    const last = out.at(-1);
    if (last && last.ref === a.mediaRefId && last.speed === speed && last.gain === gain && Math.abs(last.end - start) < EPS && Math.abs(last.offset + (last.end - last.start) * speed - a.offset) < EPS) last.end = end;
    else out.push({ ref: a.mediaRefId, start, end, offset: a.offset, speed, gain });
  }
  return out;
}

function clipChanges(was: Heard[], now: Heard[]): ClipChange[] {
  const old = new Map(was.map((c) => [c.id, c])), cur = new Map(now.map((c) => [c.id, c]));
  const place = ({ at, source }: Heard) => ({ at, source });
  /** the clip before each, among those in both lists */
  const before = (list: Heard[], other: Map<string, Heard>) => {
    const both = list.filter((c) => other.has(c.id));
    return new Map(both.map((c, i) => [c.id, both[i - 1]?.id]));
  };
  const prevWas = before(was, cur), prevNow = before(now, old);
  const out: ClipChange[] = [];
  for (const c of now) {
    const o = old.get(c.id);
    if (!o) out.push({ clip: clipName(c.id), what: "new", now: place(c) });
    else if (o.sound !== c.sound || o.text.trim() !== c.text.trim()) out.push({ clip: clipName(c.id), what: "changed", was: place(o), now: place(c) });
    else if (prevWas.get(c.id) !== prevNow.get(c.id)) out.push({ clip: clipName(c.id), what: "moved", was: place(o), now: place(c) });
  }
  for (const c of was) if (!cur.has(c.id)) out.push({ clip: clipName(c.id), what: "gone", was: place(c) });
  return out;
}

type Span = [number, number];
/** `a` without what `b` covers. Both in order, none overlapping. */
function without(a: readonly Span[], b: readonly Span[]): Span[] {
  const out: Span[] = [];
  for (const [s, e] of a) {
    let from = s;
    for (const [x, y] of b) {
      if (y <= from || x >= e) continue;
      if (x > from) out.push([from, x]);
      from = Math.max(from, y);
    }
    if (from < e) out.push([from, e]);
  }
  return out.filter(([s, e]) => e - s > 1e-3);
}

function sequenceChanges(pre: ResolvedProject, after: ResolvedProject): PlaceChange[] {
  return after.sequences.flatMap((s): PlaceChange[] => {
    const o = pre.sequences.find((x) => x.mediaRef.id === s.mediaRef.id);
    if (!o) return [];
    const text = (x: typeof s) => x.formattedWords.map((w) => w.formatted + w.trailing).join("");
    const plays = (p: ResolvedProject, x: typeof s) => new Map(x.tracks.map((t) => [t.scene.id, {
      track: trackSpeakerName(p, t) ?? t.scene.name ?? clipName(t.scene.id),
      end: trackPlaces(t.scene.timeline.superTau.taus).at(-1)?.end ?? 0,
      on: trackPlaces(t.scene.timeline.superTau.taus).flatMap(({ tau, start, end }): Span[] => (isHeard(tau) ? [[start, end]] : [])),
    }]));
    const was = plays(pre, o), now = plays(after, s);
    const length = (m: typeof was) => Math.max(0, ...[...m.values()].map((t) => t.end));
    const same = Math.abs(length(was) - length(now)) < 1e-3;
    // where the length changed everything after it plays at another time: the lengths say that
    const gone: { track: string; at: string }[] = [], back: typeof gone = [];
    if (same)
      for (const [id, t] of now) {
        const b = was.get(id);
        if (!b) continue;
        for (const [a, z] of without(b.on, t.on)) gone.push({ track: t.track, at: span(a, z) });
        for (const [a, z] of without(t.on, b.on)) back.push({ track: t.track, at: span(a, z) });
      }
    const words = wordsChanged(text(o), text(s));
    if (same && !gone.length && !back.length && !words.length) return [];
    return [{ sequence: sequenceLabel(s), length: [formatTimeHundredths(length(was)), formatTimeHundredths(length(now))], ...(gone.length ? { silenced: gone } : {}), ...(back.length ? { sounding: back } : {}), ...(words.length ? { words } : {}) }];
  });
}

/** Everything that plays differently in `after` than in `pre`: the sequences, then the compositions. */
export function heardChanges(pre: ResolvedProject, after: ResolvedProject): PlaceChange[] {
  const old = new Map(pre.compositions.map((c) => [c.composition.id, c]));
  const kept = new Set(after.compositions.map((c) => c.composition.id));
  const name = (c: (typeof pre.compositions)[number]) => c.composition.name ?? c.composition.id;
  const long = (taus: readonly Tau[]) => formatTimeHundredths(compLength(taus));
  return [
    ...sequenceChanges(pre, after),
    ...after.compositions.flatMap((c): PlaceChange[] => {
      const o = old.get(c.composition.id);
      if (!o) return [{ composition: name(c), length: [long([]), long(c.taus)] }];
      const was = heardClips(pre, o.taus), now = heardClips(after, c.taus);
      const clips = clipChanges(was, now);
      const words = wordsChanged(was.map((x) => x.text).join(" "), now.map((x) => x.text).join(" "));
      return clips.length ? [{ composition: name(c), length: [long(o.taus), long(c.taus)], clips, ...(words.length ? { words } : {}) }] : [];
    }),
    ...pre.compositions.flatMap((c): PlaceChange[] => (kept.has(c.composition.id) ? [] : [{ composition: name(c), length: [long(c.taus), long([])] }])),
  ];
}

// ── what is owed ──────────────────────────────────────────────

/** The commands that carry a saved change into the episode's files. `episode`: its data.toml and the
 *  compositions with a draft; undefined when none is known to name the project. `carried`: what the
 *  command did of it itself. */
export function carrySteps(heard: readonly PlaceChange[], episode?: { dataToml: string; compositions: readonly string[] }, carried: { synced: boolean; pulled: readonly string[] } = { synced: false, pulled: [] }): Step[] {
  const file = episode?.dataToml ?? "<episode>";
  const steps: Step[] = [];
  if (!carried.synced && heard.some((h) => h.sequence !== undefined && (h.words || h.length[0] !== h.length[1]))) steps.push({ run: `descript sync ${file}`, why: "the sequence's words changed: the transcript and the drafts cut from it do not say so yet" });
  for (const h of heard) {
    const { composition: c } = h;
    if (c === undefined || carried.pulled.includes(c) || (episode && !episode.compositions.includes(c))) continue;
    if (h.words) steps.push({ run: `descript pull ${file} --composition "${c}"`, why: "its draft no longer says what it plays" });
  }
  return steps.length ? [...steps, { run: `descript check ${file}`, why: "after the above: do the files and the project agree" }] : [];
}

/** Was the command asked for its receipt as JSON? Then stdout is the receipt's alone. */
export const asJson = (): boolean => process.argv.includes("--json");

// ── as lines ──────────────────────────────────────────────────

/** How many of a list are printed; the JSON has them all. */
const SHOWN = 8;
const few = (all: string[], what: string): string[] => (all.length <= SHOWN ? all : [...all.slice(0, SHOWN), `… and ${all.length - SHOWN} more ${what} (--json lists them)`]);
const short = (t: string): string => (t.length > 60 ? `${t.slice(0, 28)} … ${t.slice(-28)}` : t);
const wordLines = (h: PlaceChange): string[] => (h.words ?? []).map((w) => `  ${[w.lost ? `lost “${short(w.lost)}”` : "", w.gained ? `gained “${short(w.gained)}”` : ""].filter(Boolean).join(", ")}`);

function changeLines(h: PlaceChange): string[] {
  const [was, now] = h.length;
  const long = was === now ? now : `${was} → ${now}`;
  if (h.sequence !== undefined)
    return [`sequence "${h.sequence}" ${long}`, ...few([...(h.silenced ?? []).map((x) => `  ${x.track} silent at seq ${x.at}`), ...(h.sounding ?? []).map((x) => `  ${x.track} heard again at seq ${x.at}`), ...wordLines(h)], "changes")];
  const clip = (c: ClipChange): string => {
    const { was: o, now: n } = c;
    if (!n) return `  ${c.clip} gone: was ${o?.at}, source ${o?.source}`;
    const source = o && o.source !== n.source ? `source ${o.source} → ${n.source}` : `source ${n.source}`;
    return `  ${c.clip} ${c.what}: ${n.at}, ${source}`;
  };
  return [`"${h.composition}" ${long}${h.clips ? "" : was === formatTimeHundredths(0) ? " (new)" : " (gone)"}`, ...few((h.clips ?? []).map(clip), "clips"), ...few(wordLines(h), "changes")];
}
/** `info` rows ask nothing of a reader: the lines count them, the JSON has them. */
const toRead = <R extends { tier: string }>(all: readonly R[]): R[] => all.filter((r) => r.tier !== "info");
const infos = ({ new: made, cleared }: RowsAfter): string => {
  const n = made.length - toRead(made).length, c = cleared.length - toRead(cleared).length;
  return n || c ? ` (info rows: ${n} new, ${c} cleared)` : "";
};
const rowLine = (r: RowSaid): string => `${r.id}  ${r.at}  ${r.rule} (${r.tier})${r.clip ? `  ${[r.edge && `the ${r.edge} of`, "clip", r.clip].filter(Boolean).join(" ")}` : ""}  ${r.said}`;

/** The receipt for a reader: only what there is something to say of. */
export function receiptLines(r: Receipt): string[] {
  const head = (what: string, lines: string[]): string[] => lines.map((l, i) => `  ${(i ? "" : what).padEnd(8)} ${l}`);
  const { rows } = r;
  return [
    `receipt · ${r.project.name ? `"${r.project.name}" ` : ""}${r.project.id}`,
    ...head("head", [`${r.head.before} → ${r.head.after}${r.head.before === r.head.after ? " (nothing changed)" : r.saved ? "" : "  NOT known to be saved"}`]),
    ...head("run", r.runs.length ? [r.runs.join(" ")] : []),
    ...head("heard", r.heard.length ? r.heard.flatMap(changeLines) : r.head.before === r.head.after ? [] : ["nothing plays differently"]),
    ...(rows ? head("rows", [
      ...rows.asked.map((a) => `${a.id} ${a.state}${a.now ? `: still ${a.now.id === a.id ? "" : "there, as "}${rowLine(a.now)}` : ""}`),
      ...few(toRead(rows.new).map((n) => `NEW ${rowLine(n)}`), "new rows"),
      ...(toRead(rows.cleared).length ? [`also cleared: ${few(toRead(rows.cleared).map((c) => c.id), "rows").join(" ")}`] : []),
      `${toRead(rows.new).length ? "" : "no new row; "}${rows.open} open in this composition${infos(rows)}`,
    ]) : []),
    ...head("rows", r.rowsUnread === undefined ? [] : [`NOT rechecked: ${r.rowsUnread}`]),
    ...head("then", r.then.flatMap((s) => [s.run, `  ${s.why}`])),
    ...head("undo", r.undo ? [r.undo] : r.noUndo ? [`none: ${r.noUndo}`] : []),
  ];
}
