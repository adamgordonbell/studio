#!/usr/bin/env tsx
/**
 * problems.ts — the editor's Problems panel from the command line, one row at a time.
 *
 *   descript problems [list] [--comp <name>] [--rule crosstalk|loud-cut|seam|tight-seam|gap|continuer|filler|silence] [--tier fix|check|info] [--all]
 *   descript problems next   [--comp <name>] [--rule crosstalk]
 *   descript problems show <id|next> [--comp <name>] [--pad <seconds>]
 *   descript problems show --at <sequence time> [--span <seconds>]      any spot, row or not
 *   descript problems review [--rule <r>] [--tier <t>] [--out <file.md>]   every open row's view + a suggested option, as one sheet
 *   descript problems spread --at <sequence time> --first <speaker> [--span <seconds>]   a spread no row offers
 *   descript problems resolve <id> [<id> …] --spread <speaker>-first | --mute <speaker> | --move-edge | --close-seam | --trim | --cut | --ignore  [--comp <name>]
 *
 * A client of the running FST server (`fst-serve`, $FST_URL or http://127.0.0.1:8772): the rows
 * are the server's own `/lint` answer for the composition, so they are the panel's rows with its
 * tiers, ignores and resolved log, and `resolve` posts to the routes the panel's buttons use
 * (`/edit/spread`, `/edit/redact`, `/ignore`). A spread or mute lands in History like any other
 * and is undone the same way; the open tab follows it.
 *
 * `--comp` is the composition to look through. Before a draft exists, name the sequence's own
 * full-length composition. The server works on the project it has loaded.
 *
 * `show` prints, for a crosstalk row: the transcript around it, then both tracks on one time
 * axis (the labelled words where they start, the level under them as blocks, the overlap
 * marked), then what can be done about it and what each choice costs. For a loud cut or a bleed
 * at a cut (`--rule loud-cut`): the clips either side of the edge in the composition first, then
 * the same two-track view around the edge with the playing side marked.
 *
 * An id is five hex characters from the rule and where the row sits on its own track, so it
 * outlives a spread made earlier in the episode. `next` is the first open row.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { parseArgs } from "./shared.js";
import { formatTime } from "../lib/utils.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { loadCompSegments } from "../lib/fst/derive-segments.js";
import type { DescriptDocument } from "../lib/types.js";
import type { SequenceScope } from "../lib/types.js";

const BASE = (process.env.FST_URL ?? `http://127.0.0.1:${process.env.FST_PORT ?? "8772"}`).replace(/\/$/, "");

interface Span { speaker: string; s0: number; s1: number; seq?: [number, number] }
interface Offer { first: string; second: string; d: number }
interface Row {
  rule: string; severity?: string; message: string; tier?: string; ignored?: boolean; resolved?: boolean;
  compTime?: number | null; compTimeEnd?: number | null; srcStart?: number; srcEnd?: number; spanClock?: string;
  speaker?: string; text?: string; mutes?: Span[]; spreads?: Offer[]; turn?: string; turnSub?: string; turnFirst?: string;
  overlap?: number; gap?: number; run?: [number, number];
  // loud cuts (tau-energy-cut): the span is on the flagged speaker's own track, `spanSeq` the same in sequence time
  spanSeq?: [number, number]; tauId?: string; redact?: boolean; cutDb?: number;
  seamGap?: number; seamEdge?: "start" | "end";
  // tau-silence: the whole quiet run and what trimming it saves; tau-filler: the cut span on the clip's clock
  runStart?: number; runEnd?: number; savedS?: number; durationS?: number; seqStart?: number; seqEnd?: number; refId?: string; category?: string;
  /** a ready-made trim that fixes the row (out to the breath / the dip) */
  moveEdge?: { tauId: string; edge: "start" | "end"; toSrcTime: number; by: number; why: string };
  /** a bleed at a clip's start: the spread that clears it (the clip's start then moves on by the same amount) */
  bleedSpread?: { first: string; second: string; s0: number; s1: number; overlap: number; d: number };
  /** tau-cut-sound: the spread that takes the other speaker's sound out of the cut */
  spreadOut?: { first: string; second: string; s0: number; s1: number; overlap: number; d: number };
}
/** A cut face to draw on the timeline: where the clip's edge is in sequence time and which side plays. */
interface Face { t: number; edge: "start" | "end"; spread?: { first: string; second: string; d: number } }
interface Label { kind: string; w?: string; start: number; end: number }

async function get<T>(path: string): Promise<T> {
  // The server restarts itself onto new code at idle moments and is back within seconds: wait for it once.
  let r: Response | undefined;
  for (let attempt = 0; attempt < 12 && !r; attempt++) {
    try {
      r = await fetch(BASE + path);
    } catch {
      if (attempt === 0) console.error(`waiting for the FST server at ${BASE}…`);
      await new Promise((ok) => setTimeout(ok, 5000));
    }
  }
  if (!r) throw new Error(`no FST server at ${BASE} (start fst-serve, or set FST_URL)`);
  if (!r.ok) throw new Error(`${path}: ${r.status} ${(await r.text()).slice(0, 200)}`);
  return (await r.json()) as T;
}
/** Inside a batch (several rows, one option): each write is sent with `defer`, so the server
 *  skips its relint, and the CLI waits only for the write to apply. One relint and one wait
 *  for the save close the batch. */
let BATCH = false;
const settled = () => (BATCH ? "/edit-state" : "/edit-state?settled=1");
async function post<T>(path: string, body: unknown): Promise<T> {
  if (BATCH && path.startsWith("/edit/") && body && typeof body === "object") body = { ...(body), defer: true };
  const r = await fetch(BASE + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${path}: ${r.status} ${text.slice(0, 400)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

const RULES: Record<string, string> = { crosstalk: "tau-crosstalk", filler: "tau-filler", continuer: "tau-continuer", silence: "tau-silence", "loud-cut": "tau-energy-cut", "cut-sound": "tau-cut-sound", seam: "tau-suspect-seam", "tight-seam": "tau-tight-seam", gap: "tau-suspect-gap" };
const ruleName = (r: string | undefined) => (r ? (RULES[r] ?? r) : undefined);
const short = (rule: string) => Object.entries(RULES).find(([, v]) => v === rule)?.[0] ?? rule;

/** Where the row sits on its own track when it says so (that does not move when an earlier
 *  spread lengthens the sequence), else its span on the rule's clock. */
function rowId(r: Row): string {
  const m = r.mutes?.[0];
  const at = m
    ? `${m.speaker}:${m.s0.toFixed(2)}`
    : r.srcStart == null && r.tauId
      ? `${r.tauId}:${((r.compTimeEnd ?? r.compTime ?? 0) - (r.compTime ?? 0)).toFixed(1)}` // only a composition time (it moves with every edit upstream): the clip and the stretch's length
      : `${r.spanClock ?? ""}:${(r.srcStart ?? r.compTime ?? 0).toFixed(2)}:${(r.srcEnd ?? 0).toFixed(2)}`;
  return crypto.createHash("sha1").update(`${r.rule}|${at}|${r.speaker ?? ""}`).digest("hex").slice(0, 5);
}

async function rows(comp: string | undefined, opts: { rule?: string; tier?: string; all?: boolean }): Promise<{ comp: string; rows: (Row & { id: string })[] }> {
  const q = comp ? `?comp=${encodeURIComponent(comp)}` : "";
  const d = await get<{ comp: string; issues: Row[] }>(`/lint${q}`);
  const rule = ruleName(opts.rule);
  // Ids are numbered over EVERY row before any filter: the same stretch of tape played twice in
  // a composition is two rows with one identity, the later ones get -2, -3. Numbered after the
  // filter, an id named a different row under `--tier fix` than in the full list.
  const every = d.issues.map((r) => ({ ...r, id: rowId(r) })).sort((a, b) => (a.compTime ?? a.srcStart ?? 0) - (b.compTime ?? b.srcStart ?? 0));
  const seen = new Map<string, number>();
  for (const r of every) {
    const n = (seen.get(r.id) ?? 0) + 1;
    seen.set(r.id, n);
    if (n > 1) r.id = `${r.id}-${n}`;
  }
  const list = every.filter((r) => (opts.all || (!r.resolved && !r.ignored)) && (!rule || r.rule === rule) && (!opts.tier || (r.tier ?? "check") === opts.tier));
  return { comp: d.comp, rows: list };
}

const at = (r: Row) => (r.compTime != null ? formatTime(r.compTime) : r.srcStart != null ? `seq ${formatTime(r.srcStart)}` : "—");

function printList(comp: string, list: (Row & { id: string })[]): void {
  console.log(`${list.length} row(s) in "${comp}"`);
  for (const r of list) {
    const state = r.resolved ? " (resolved)" : r.ignored ? " (ignored)" : "";
    console.log(`  ${r.id}  ${at(r).padStart(9)}  ${short(r.rule).padEnd(10)} ${(r.tier ?? "check").padEnd(5)} ${r.message.replace(/^\d+:\d+(:\d+)?: /, "")}${state}`);
  }
}

// ── show ──────────────────────────────────────────────────────

const BLOCKS = " ▁▂▃▄▅▆▇█";
/** A level in dB below full scale as one block: −60 dB and under is blank, −6 dB is full. */
function block(v: number): string {
  if (!(v > 0)) return BLOCKS[0];
  const db = 20 * Math.log10(v);
  const k = Math.round(((Math.max(-60, Math.min(-6, db)) + 60) / 54) * 8);
  return BLOCKS[k];
}

async function trackData(s0: number, s1: number, cols: number): Promise<{ name: string; labels: Label[]; level: number[] }[]> {
  const out: { name: string; labels: Label[]; level: number[] }[] = [];
  for (let k = 0; k < 8; k++) {
    const l = await get<{ name: string | null; labels: Label[] }>(`/labels?track=${k}&s0=${s0}&s1=${s1}`);
    if (!l.name) break;
    const p = await get<[number, number][]>(`/peaks?track=${k}&s0=${s0}&s1=${s1}&n=${cols}&mode=rms`);
    out.push({ name: l.name, labels: l.labels, level: p.map(([, hi]) => hi) });
  }
  return out;
}

/** The words of a track laid on the axis at the column each starts in. A word that would run
 *  into the next keeps what fits; one with no room at all shows as "·". */
function wordRow(labels: Label[], s0: number, per: number, cols: number): string {
  const row = Array<string>(cols).fill(" ");
  const words = labels.filter((l) => l.kind === "word" && l.w).sort((a, b) => a.start - b.start);
  let free = 0;
  for (let i = 0; i < words.length; i++) {
    const c = Math.max(free, Math.round((words[i].start - s0) / per));
    if (c >= cols || c < 0) continue;
    const nextC = i + 1 < words.length ? Math.max(c + 1, Math.round((words[i + 1].start - s0) / per)) : cols;
    const room = Math.max(1, Math.min(cols, nextC) - c - 1);
    const text = words[i].w!.length <= room ? words[i].w! : room >= 2 ? words[i].w!.slice(0, room - 1) + "…" : "·";
    for (let j = 0; j < text.length && c + j < cols; j++) row[c + j] = text[j];
    free = c + text.length + 1;
  }
  return row.join("").trimEnd();
}

/** What the tiler called each column of a track: w a word, n noise (voiced but not a word:
 *  a laugh, a breath, a knock), · silence, blank where it has no label. */
function kindRow(labels: Label[], s0: number, per: number, cols: number): string {
  const row = Array<string>(cols).fill(" ");
  const glyph: Record<string, string> = { word: "w", noise: "n", silence: "·" };
  for (let c = 0; c < cols; c++) {
    const t = s0 + (c + 0.5) * per;
    const l = labels.find((x) => x.start <= t && t < x.end);
    if (l) row[c] = glyph[l.kind] ?? "?";
  }
  return row.join("").trimEnd();
}

const dbOf = (v: number) => (v > 0 ? `${(20 * Math.log10(v)).toFixed(0)} dB` : "silent");

/** The composition's clips around one of them, from the server's document. */
/** The composition's clips, from the server's document; kept for the run until an edit is made
 *  (`forgetClips`), so a sheet of many rows reads the document once. */
let clipsMemo: { comp: string; clips: Clip[]; project: ReturnType<typeof resolveProject> } | undefined;
const forgetClips = () => { clipsMemo = undefined; };
async function compClips(comp: string): Promise<{ clips: Clip[]; project: ReturnType<typeof resolveProject> } | undefined> {
  if (clipsMemo?.comp === comp) return clipsMemo;
  const d = await get<{ doc: DescriptDocument; scope?: SequenceScope }>(`/doc?comp=${encodeURIComponent(comp)}`);
  const project = resolveProject(d.doc, d.scope ? { scope: d.scope } : undefined);
  const c = project.compositions.find((x) => x.composition.name === comp);
  if (!c) return undefined;
  clipsMemo = { comp, clips: loadCompSegments(c).filter((x): x is Clip => x.kind === "audio"), project };
  return clipsMemo;
}
const clipLine = (c: Clip | undefined, tag: string) => c && console.log(`  ${tag.padEnd(9)} ${formatTime(c.outStart).padStart(8)}  seq ${formatTime(c.sourceStart)}–${formatTime(c.sourceEnd)}  “${clip60(c.text.replace(/\s+/g, " "))}”`);
async function clipAround(comp: string, tauId: string): Promise<{ me: Clip; prev?: Clip; next?: Clip; n: number; of: number; project: ReturnType<typeof resolveProject> } | undefined> {
  const cc = await compClips(comp);
  if (!cc) return undefined;
  const { clips, project } = cc;
  const i = clips.findIndex((x) => x.tauId === tauId);
  return i < 0 ? undefined : { me: clips[i], prev: clips[i - 1], next: clips[i + 1], n: i + 1, of: clips.length, project };
}
/** After a spread: put the composition's clip edges that sat in the parted turn back on the audio
 *  they had. A spread moves the SECOND speaker's phrase `d` later from `pSecond`, and the first
 *  speaker's track (and every composition clip, which is pinned to sequence time by value) from
 *  `pFirst`; so an edge between the two that belonged to the second speaker is left `d` early, and a
 *  clip that crossed `pFirst` is stretched over the new gap. Whose edge it is comes from the word at
 *  it: the clip's first (or last) word, found on one track's labels as they were before the spread.
 *  An edge no one track owns is left alone and said so. Prints every clip whose text changed. */
type TrackWords = { name: string; words: { w: string; start: number; end: number }[] }[];
const norm = (w: string) => w.toLowerCase().replace(/[^a-z0-9']/g, "");
async function wordsAround(s0: number, s1: number): Promise<TrackWords> {
  const out: TrackWords = [];
  for (let k = 0; k < 8; k++) {
    const l = await get<{ name: string | null; labels: Label[] }>(`/labels?track=${k}&s0=${Math.max(0, s0)}&s1=${s1}`);
    if (!l.name) break;
    out.push({ name: l.name, words: l.labels.filter((x) => x.kind === "word" && x.w).map((x) => ({ w: norm(x.w ?? ""), start: x.start, end: x.end })) });
  }
  return out;
}
async function followSpread(comp: string, before: Clip[], tracks: TrackWords, plan: { second: string; pFirst: number; pSecond: number; d: number }): Promise<void> {
  const { pFirst, pSecond, d, second } = plan;
  const old = new Map(before.map((c) => [c.tauId, c]));
  /** the one speaker with this word at this edge, before the spread */
  const owner = (c: Clip, edge: "start" | "end"): string | undefined => {
    const toks = c.text.split(/\s+/).map(norm).filter(Boolean);
    const tok = edge === "start" ? toks[0] : toks[toks.length - 1], x = edge === "start" ? c.sourceStart : c.sourceEnd;
    const has = tracks.filter((t) => t.words.some((w) => w.w === tok && Math.abs((edge === "start" ? w.start : w.end) - x) < 0.35));
    return has.length === 1 ? has[0].name : undefined;
  };
  const trim = async (tauId: string, edge: "start" | "end", to: number) => {
    await post("/edit/trim", { tauId, edge, toSrcTime: to, comp });
    const st = await get<{ last?: { ok?: boolean; error?: string } }>(settled());
    if (st.last?.ok === false) throw new Error(`the spread is in, but moving a clip's ${edge} was refused: ${st.last.error ?? "unknown"}`);
  };
  const said: string[] = [];
  for (const c of (await compClips(comp))?.clips ?? []) {
    const b = old.get(c.tauId);
    if (!b) continue;
    const at = `  clip at ${formatTime(c.outStart)}`;
    const stretched = Math.abs(c.sourceEnd - c.sourceStart - (b.sourceEnd - b.sourceStart) - d) < 0.01;
    const startIn = b.sourceStart >= pSecond - d - 0.05 && b.sourceStart < pFirst, endIn = b.sourceEnd > pSecond && b.sourceEnd <= pFirst + 1e-6;
    if (!stretched && !startIn && !endIn) continue;
    if (endIn) {
      // not stretched (it ends before the gap): if it ends on the second speaker's word, that word moved on without it
      const o = owner(b, "end");
      if (o === second) { await trim(c.tauId, "end", c.sourceEnd + d); said.push(`${at}: end moved +${d.toFixed(2)} s, after ${second}'s moved word`); }
      else if (!o) said.push(`${at}: ends in the turn, and its last word is on both tracks or neither: left alone, listen`);
    } else if (stretched && !startIn) {
      if (b.sourceEnd - pFirst <= 0.3) { await trim(c.tauId, "end", c.sourceEnd - d); said.push(`${at}: end moved back −${d.toFixed(2)} s, to where it was`); }
      else said.push(`${at}: holds both phrases, so it plays ${d.toFixed(2)} s longer`);
    }
    if (startIn) {
      const o = owner(b, "start");
      if (o === second) { await trim(c.tauId, "start", c.sourceStart + d); said.push(`${at}: start moved +${d.toFixed(2)} s, onto ${second}'s moved word`); }
      else if (!o) said.push(`${at}: starts in the turn, and its first word is on both tracks or neither: left alone, listen`);
      else if (stretched) said.push(`${at}: starts on ${o}'s word and runs over the gap, so it plays ${d.toFixed(2)} s longer`);
    }
  }
  forgetClips();
  for (const m of said) console.log(m);
  if (!said.length) console.log("  no clip had an edge in the turn: nothing to move");
  const flat = (t: string) => t.replace(/\s+/g, " ").trim();
  for (const c of (await compClips(comp))?.clips ?? []) {
    const b = old.get(c.tauId);
    if (b && flat(b.text) !== flat(c.text)) console.log(`  text changed at ${formatTime(c.outStart)}:\n    was “${clip60(flat(b.text))}”\n    now “${clip60(flat(c.text))}”`);
  }
}
type Clip = Extract<ReturnType<typeof loadCompSegments>[number], { kind: "audio" }>;
/** m:ss.ss, for spans too short for whole seconds to tell apart. */
const fine = (t: number) => `${Math.floor(t / 60)}:${(t % 60).toFixed(2).padStart(5, "0")}`;
const clip60 = (t: string) => (t.length > 60 ? `${t.slice(0, 28)} … ${t.slice(-28)}` : t);

/** A loud cut or a bleed at a cut: the clip's edge in the composition, then both tracks around
 *  that edge in sequence time with the playing side marked. */
async function showCut(r: Row & { id: string }, comp: string, pad: number): Promise<void> {
  const edge = / end /.test(r.message) ? "end" : "start";
  const around = r.tauId ? await clipAround(comp, r.tauId) : undefined;
  if (!around || !r.spanSeq) {
    console.log(`${r.id} · ${at(r)} · ${short(r.rule)} · ${r.message}`);
    console.log("(the clip this row names is not in the composition any more: list again)");
    return;
  }
  const { me, prev, next } = around;
  const t = edge === "start" ? me.sourceStart : me.sourceEnd;
  const kind = r.rule === "tau-cut-sound" ? "cut through a sound" : r.redact ? "bleed at a cut" : "loud cut";
  console.log(`${kind} ${r.id} · "${comp}" at ${at(r)} · the ${edge} of clip ${around.n} of ${around.of} (sequence ${formatTime(t)})`);
  console.log(`  ${r.message.replace(/^\d+:\d+(:\d+)?: /, "")}`);
  console.log(`\nIn the composition`);
  const other = edge === "start" ? prev : next;
  const line = clipLine;
  if (edge === "start") { line(prev, "before"); line(me, "THIS ▶"); } else { line(me, "THIS ◀"); line(next, "after"); }
  if (other) {
    const jump = edge === "start" ? me.sourceStart - other.sourceEnd : other.sourceStart - me.sourceEnd;
    console.log(`  across the cut the sequence ${Math.abs(jump) < 0.005 ? "is continuous (a split, nothing removed)" : jump > 0 ? `skips ${jump.toFixed(2)} s` : `jumps back ${(-jump).toFixed(2)} s`}`);
  }
  await show({ ...r, srcStart: r.spanSeq[0], srcEnd: r.spanSeq[1], spanClock: "seq" }, comp, pad, { t, edge, spread: r.bleedSpread });
}

async function show(r: Row & { id: string }, comp: string, pad: number, face?: Face): Promise<void> {
  if ((r.rule === "tau-energy-cut" || r.rule === "tau-cut-sound") && !face) return showCut(r, comp, pad);
  if (r.spanClock !== "seq" && r.spanSeq) r = { ...r, srcStart: r.spanSeq[0], srcEnd: r.spanSeq[1], spanClock: "seq" }; // a span on a track's own clock, with its sequence twin
  let inClip: Awaited<ReturnType<typeof clipAround>>;
  if (r.spanClock !== "seq" && r.tauId && r.compTime != null) {
    // a stretch of composition time inside one clip (a suspect gap): the same stretch of the sequence
    inClip = await clipAround(comp, r.tauId);
    if (inClip) {
      const q = (ct: number) => inClip!.me.sourceStart + (ct - inClip!.me.outStart) * inClip!.me.speed;
      r = { ...r, srcStart: q(r.compTime), srcEnd: q(r.compTimeEnd ?? r.compTime + 1), spanClock: "seq" };
    }
  }
  if (r.srcStart == null || r.srcEnd == null || r.spanClock !== "seq") {
    console.log(`${r.id} · ${at(r)} · ${short(r.rule)} · ${r.message}`);
    console.log("(no two-track view for this kind of row yet)");
    return;
  }
  const s0 = Math.max(0, r.srcStart - pad), s1 = r.srcEnd + pad;
  const per = (s1 - s0) / 110 <= 0.05 ? 0.05 : (s1 - s0) / 110 <= 0.1 ? 0.1 : 0.2;
  const cols = Math.ceil((s1 - s0) / per);
  const tracks = await trackData(s0, s0 + cols * per, cols);
  const turn = r.turn ? `${r.turn}${r.turnSub ? `: ${r.turnSub}` : ""}` : "";
  if (face) {
    /* showCut printed the heading */
  } else if (r.rule === "spot") console.log(`sequence ${formatTime(r.srcStart)} to ${formatTime(r.srcEnd)} (the marked span is the stretch asked for, not a finding)`);
  else {
    const what: Record<string, string> = { "tau-crosstalk": "both voiced", "tau-continuer": "both voiced", "tau-suspect-seam": "removed between two clips (the marked span is what was cut)", "tau-tight-seam": "around the seam", "tau-suspect-gap": "plays with no words in the transcript", "tau-silence": "silence", "tau-filler": "filler" };
    console.log(`${short(r.rule)} ${r.id} · "${comp}" at ${at(r)} (sequence ${formatTime(r.srcStart)}) · ${(r.srcEnd - r.srcStart).toFixed(2)} s ${what[r.rule] ?? ""}${turn ? ` · ${turn}` : ""}`);
    console.log(`  ${r.message.replace(/^\d+:\d+(:\d+)?(\.\d+)?(–[\d:.]+)?:? (— )?/, "")}`);
    // where it sits in the composition: the clip it is in, or the two clips a seam joins
    const cc = await compClips(comp);
    if (cc && r.rule !== "tau-crosstalk" && r.rule !== "tau-continuer") {
      const { clips } = cc;
      const a = clips.findIndex((c) => Math.abs(c.sourceEnd - r.srcStart!) < 0.01), b = clips.findIndex((c) => Math.abs(c.sourceStart - r.srcEnd!) < 0.01);
      console.log(`\nIn the composition`);
      if (a >= 0 && b === a + 1) { clipLine(clips[a], "ends ◀"); clipLine(clips[b], "starts ▶"); }
      else {
        const me = inClip?.me ?? (r.compTime != null ? clips.find((c) => c.outStart <= r.compTime! + 0.02 && r.compTime! < c.outEnd) : undefined);
        const i = me ? clips.indexOf(me) : -1;
        if (i > 0 && r.compTime != null && Math.abs(me!.outStart - r.compTime) < 0.05) clipLine(clips[i - 1], "before");
        clipLine(me, "in clip");
      }
    }
  }

  // the transcript around it: each track's labelled words in a wider window, in time order, by speaker run
  const wide = 6;
  const ctx: { t: number; who: string; w: string }[] = [];
  for (let k = 0; k < tracks.length; k++) {
    const l = await get<{ name: string | null; labels: Label[] }>(`/labels?track=${k}&s0=${Math.max(0, r.srcStart - wide)}&s1=${r.srcEnd + wide}`);
    for (const x of l.labels) if (x.kind === "word" && x.w) ctx.push({ t: x.start, who: tracks[k].name, w: x.w });
  }
  ctx.sort((a, b) => a.t - b.t);
  console.log(`\nContext (both tracks' words in time order; * = inside the marked span)`);
  let line = "", who = "";
  const flush = () => { if (line) console.log(`  ${who.padEnd(6)} ${line.trim()}`); line = ""; };
  for (const c of ctx) {
    if (c.who !== who) { flush(); who = c.who; }
    line += ` ${c.t >= r.srcStart && c.t < r.srcEnd ? "*" : ""}${c.w}`;
  }
  flush();

  // the two tracks on one axis
  const mark = Array<string>(cols).fill(" ");
  const a = Math.round((r.srcStart - s0) / per), b = Math.min(cols - 1, Math.round((r.srcEnd - s0) / per));
  for (let c = a; c <= b; c++) mark[c] = c === a ? "├" : c === b ? "┤" : "─";
  const axis = Array<string>(cols).fill(" ");
  for (let t = Math.ceil(s0); t < s0 + cols * per; t++) {
    const c = Math.round((t - s0) / per), lab = formatTime(t).replace(/\.\d+$/, "");
    if (c + lab.length < cols && axis.slice(c, c + lab.length + 1).every((x) => x === " ")) for (let j = 0; j < lab.length; j++) axis[c + j] = lab[j];
  }
  const head = (s: string) => s.padEnd(13);
  console.log(`\nTimeline (1 column = ${per * 1000} ms, sequence time; tiler: w word, n noise, · silence)`);
  console.log(head("") + axis.join("").trimEnd());
  console.log(head(face ? "  word" : "  span") + mark.join("").trimEnd());
  if (face) {
    // the side of the edge the composition plays, and the edge itself
    const row = Array<string>(cols).fill(" ");
    const c = Math.max(0, Math.min(cols - 1, Math.round((face.t - s0) / per)));
    for (let k = 0; k < cols; k++) if (face.edge === "start" ? k > c : k < c) row[k] = "═";
    row[c] = "✂";
    console.log(head("  plays") + row.join("").trimEnd());
  }
  for (const t of tracks) {
    console.log(head(`  ${t.name} words`) + wordRow(t.labels, s0, per, cols));
    console.log(head(`  ${"".padEnd(t.name.length)} level`) + t.level.map(block).join(""));
    console.log(head(`  ${"".padEnd(t.name.length)} tiler`) + kindRow(t.labels, s0, per, cols));
  }

  // numbers inside the overlap
  console.log(face ? `\nIn the flagged word's span (${r.speaker ?? "?"}, ${(r.srcEnd - r.srcStart).toFixed(2)} s)` : `\nIn the marked span`);
  for (const t of tracks) {
    const lv = t.level.slice(a, b + 1);
    const rms = lv.length ? Math.sqrt(lv.reduce((x, v) => x + v * v, 0) / lv.length) : 0;
    const ws = t.labels.filter((l) => l.kind === "word" && l.w && l.start < r.srcEnd! && l.end > r.srcStart!).map((l) => l.w);
    const pause = t.labels.filter((l) => l.kind === "silence" && l.end - l.start >= 0.25).map((l) => `${formatTime(l.start)} (${(l.end - l.start).toFixed(2)} s)`);
    const inSpan = t.labels.filter((l) => l.kind !== "word" && l.start < r.srcEnd! && l.end > r.srcStart!).map((l) => `${l.kind} ${(Math.min(l.end, r.srcEnd!) - Math.max(l.start, r.srcStart!)).toFixed(2)} s`);
    console.log(`  ${t.name.padEnd(6)} ${dbOf(rms).padStart(7)}  ${ws.length} word(s)${ws.length ? `: ${ws.join(" ")}` : ""}${inSpan.length ? `   tiler: ${inSpan.join(", ")}` : ""}${pause.length ? `   pauses in view: ${pause.slice(0, 4).join(", ")}` : ""}`);
  }

  if (r.rule === "spot") return;
  console.log(`\nOptions`);
  if (face) {
    // both tracks' words that sit across the edge: what a cut here slices, and what a spread would have to part
    const across = tracks.map((t) => ({ name: t.name, w: t.labels.filter((l) => l.kind === "word" && l.w && l.start < face.t + 0.3 && l.end > face.t - 0.3).map((l) => `${l.w} ${fine(l.start)}–${fine(l.end)}`) }));
    for (const x of across) console.log(`  (within 0.3 s of the edge, ${x.name}: ${x.w.join(", ") || "no words"})`);
    if (r.redact) console.log(`  --mute ${r.speaker}           0 s      silences ${(r.srcEnd - r.srcStart).toFixed(2)} s of ${r.speaker} on their own track (the part past the edge), everywhere the sequence is used`);
    if (r.moveEdge) {
      const inward = /^in /.test(r.moveEdge.why);
      console.log(`  --move-edge           ${inward ? "−" : "+"}${r.moveEdge.by.toFixed(2)} s   moves this clip's ${r.moveEdge.edge} ${r.moveEdge.why}: ${inward ? "that sliver of the removed sound no longer plays" : r.rule === "tau-cut-sound" ? "the sound finishes, with that much more audio" : "the word plays whole, with that much more of the removed audio"}`);
    }
    if (r.seamGap != null) console.log(`  --close-seam          +${r.seamGap.toFixed(2)} s   moves this clip's ${face.edge} out to meet its neighbour: the cut is gone, the removed ${r.seamGap.toFixed(2)} s plays again`);
    if (r.spreadOut) console.log(`  --spread ${r.spreadOut.first}-first   +${r.spreadOut.d.toFixed(1)} s   ${r.spreadOut.second}'s sound moves after ${r.spreadOut.first}'s in the sequence, out of this cut; a clip edge that sat in the turn follows its speaker`);
    if (face.spread) console.log(`  --spread ${face.spread.first}-first   +${face.spread.d.toFixed(1)} s   ${face.spread.second}'s phrase moves after ${face.spread.first}'s word in the sequence, and this clip's start moves with it: both stay whole`);
    else if (across.every((x) => x.w.length > 0)) console.log(`  spread (by hand)               both speakers have words at this edge: \`descript problems spread --at ${formatTime(Math.max(0, face.t - 0.5))} --first <speaker> --span 1\` parts them in the sequence; the clip edge then needs re-placing`);
    if (!r.redact && r.seamGap == null && !r.moveEdge) console.log(`  (no one-step fix: the edge sits inside ${r.speaker}'s word${r.category ? `, ${r.category}` : ""}; move it in the editor, or change the draft's cut)`);
    console.log(`  --ignore                       leave it as cut and drop it from the list`);
    console.log(`\nresolve: descript problems resolve ${r.id} <option> --comp "${comp}"`);
    return;
  }
  if (r.moveEdge) console.log(`  --move-edge           +${r.moveEdge.by.toFixed(2)} s   moves the clip's ${r.moveEdge.edge} ${r.moveEdge.why}: that much more of the removed audio plays`);
  const offers = r.spreads ?? [];
  for (const o of offers) {
    const logical = r.turnFirst && o.first === r.turnFirst;
    console.log(`  --spread ${o.first}-first   +${o.d.toFixed(1)} s   ${o.second}'s phrase moves after ${o.first}'s${logical ? "   ← turn order" : ""}`);
  }
  if (!offers.length && (r.rule === "tau-crosstalk" || r.rule === "tau-continuer" || r.rule === "tau-tight-seam")) console.log(`  (no spread on offer: no phrase edge to move from)`);
  if (r.rule === "tau-silence") console.log(`  --trim                −${(r.savedS ?? 0).toFixed(2)} s   shortens this ${(r.durationS ?? 0).toFixed(2)} s pause (the marked span is what goes); undoable from History`);
  if (r.rule === "tau-filler") console.log(`  --cut                 −${(r.srcEnd - r.srcStart).toFixed(2)} s   removes “${r.text ?? "the filler"}” from this composition (${r.category ?? "?"}); the sequence keeps it`);
  if (r.rule === "tau-suspect-gap") {
    // a long pause inside a kept clip usually has a silence row of its own: that row is the fix
    const sil = (await rows(comp, { rule: "silence" })).rows.filter((x) => x.compTime != null && r.compTime != null && x.compTime < (r.compTimeEnd ?? r.compTime) && (x.compTimeEnd ?? x.compTime) > r.compTime);
    for (const x of sil) console.log(`  the pause in it is silence row ${x.id}: \`descript problems resolve ${x.id} --trim --rule silence --comp "${comp}"\` takes ${(x.savedS ?? 0).toFixed(2)} s out of it`);
  }
  if (r.rule === "tau-suspect-seam" && !r.moveEdge) console.log(`  (no breath within reach of the cut: listen; if it is choppy, the cut point is the draft's to move)`);
  if (r.rule === "tau-suspect-gap") console.log(`  (no one-step fix: listen first. Audio with no words is either speech the transcript missed or a pause; \`show --at ${formatTime(r.srcStart)} --span ${(r.srcEnd - r.srcStart).toFixed(1)}\` is the same view)`);
  for (const m of r.mutes ?? []) console.log(`  --mute ${m.speaker}           0 s      silences ${m.speaker} for ${(m.s1 - m.s0).toFixed(2)} s on their own track`);
  console.log(`  --ignore                       leave it as recorded and drop it from the list`);
  console.log(`\nresolve: descript problems resolve ${r.id} <option> --comp "${comp}"`);
}

// ── review ────────────────────────────────────────────────────

/** The option the row itself points at, as the flag `resolve` takes; undefined = listen and judge. */
function suggest(r: Row): { flag: string; why: string } | undefined {
  if (r.spreadOut) return { flag: `--spread ${r.spreadOut.first}-first`, why: `the other speaker's sound leaves the cut (+${r.spreadOut.d.toFixed(1)} s)` };
  if (r.bleedSpread) return { flag: `--spread ${r.bleedSpread.first}-first`, why: `both speakers stay whole (+${r.bleedSpread.d.toFixed(1)} s)` };
  if (r.moveEdge) return { flag: "--move-edge", why: `${r.moveEdge.why} (+${r.moveEdge.by.toFixed(2)} s)` };
  if (r.rule === "tau-energy-cut" && r.seamGap != null) return { flag: "--close-seam", why: `the ${r.seamGap.toFixed(2)} s between the clips plays again and the cut is gone` };
  const offers = r.spreads ?? [];
  if (r.rule === "tau-tight-seam" && offers.length) {
    const o = [...offers].sort((a, b) => a.d - b.d)[0];
    return { flag: `--spread ${o.first}-first`, why: `the smaller move (+${o.d.toFixed(1)} s)` };
  }
  const turn = offers.find((o) => r.turnFirst && o.first === r.turnFirst);
  if (r.rule === "tau-crosstalk" && turn && (r.mutes ?? []).length === 2 && !/\b0w under/.test(r.message)) return { flag: `--spread ${turn.first}-first`, why: `turn order (+${turn.d.toFixed(1)} s)` };
  return undefined;
}

/** Every open row of the filter as one markdown sheet: its view, the suggested option, a line for the verdict. */
async function review(comp: string, list: (Row & { id: string })[], filterText: string, pad: number): Promise<string> {
  const out: string[] = [`# Problems to review: ${filterText} in "${comp}"`, "", `${list.length} open row(s). For each: the view, a suggested option, and a verdict line. Apply with \`descript problems resolve <id> [<id> …] <option> --comp "${comp}"\`.`, ""];
  const log = console.log;
  let n = 0;
  for (const r of list) {
    const buf: string[] = [];
    console.log = (...a: unknown[]) => { buf.push(a.map(String).join(" ")); };
    try {
      await show(r, comp, pad);
    } catch (e) {
      buf.push(`(view failed: ${(e as Error).message})`);
    } finally {
      console.log = log;
    }
    let sg = suggest(r);
    // a gap whose pause has its own silence row: that row's trim is the suggestion
    const sil = r.rule === "tau-suspect-gap" ? buf.map((l) => /silence row (\S+): .* takes ([\d.]+) s/.exec(l)).filter((m): m is RegExpExecArray => !!m) : [];
    if (!sg && sil.length) sg = { flag: `resolve ${sil.map((m) => m[1]).join(" ")} --trim --rule silence`, why: `tighten the pause inside it (−${sil.reduce((x, m) => x + parseFloat(m[2]), 0).toFixed(2)} s); a row of another kind, so it is its own command` };
    out.push(`## ${++n}. ${r.id} · ${at(r)} · ${short(r.rule)}`, "", "```", ...buf, "```", "", `Suggested: ${sg ? `\`${sg.flag}\` — ${sg.why}` : "listen and judge (nothing one-step on offer)"}`, "", "Verdict:", "");
  }
  return out.join("\n");
}

// ── resolve ───────────────────────────────────────────────────

async function resolve(r: Row & { id: string }, comp: string, options: Record<string, string>): Promise<void> {
  if ("move-edge" in options) {
    const m = r.moveEdge;
    if (!m) throw new Error("this row has no edge move on offer");
    await post("/edit/trim", { tauId: m.tauId, edge: m.edge, toSrcTime: m.toSrcTime, comp });
    const st = await get<{ last?: { ok?: boolean; error?: string } }>(settled());
    if (st.last?.ok === false) throw new Error(`move refused: ${st.last.error ?? "unknown"}`);
    forgetClips();
    console.log(`moved the clip's ${m.edge} ${m.why} (${/^in /.test(m.why) ? "−" : "+"}${m.by.toFixed(2)} s) (${r.id})`);
    return;
  }
  if (r.srcStart == null || r.srcEnd == null) throw new Error("this row has no span to act on");
  if ("trim" in options) {
    if (r.rule !== "tau-silence") throw new Error("--trim is for a silence row");
    await post("/edit/trim-silence", { s0: r.srcStart, s1: r.srcEnd, ...(r.runStart != null && r.runEnd != null ? { run: [r.runStart, r.runEnd] } : {}), comp });
    const st = await get<{ last?: { ok?: boolean; error?: string } }>(settled());
    if (st.last?.ok === false) throw new Error(`trim refused: ${st.last.error ?? "unknown"}`);
    forgetClips();
    console.log(`trimmed the pause (−${(r.savedS ?? 0).toFixed(2)} s) (${r.id})`);
    return;
  }
  if ("cut" in options) {
    if (r.rule !== "tau-filler" || r.seqStart == null || r.seqEnd == null) throw new Error("--cut is for a filler row");
    await post("/edit/cut", { tauId: r.tauId, refId: r.refId, s0: r.seqStart, s1: r.seqEnd, comp });
    const st = await get<{ last?: { ok?: boolean; error?: string } }>(settled());
    if (st.last?.ok === false) throw new Error(`cut refused: ${st.last.error ?? "unknown"}`);
    forgetClips();
    console.log(`cut “${r.text ?? "filler"}” (−${(r.seqEnd - r.seqStart).toFixed(2)} s) (${r.id})`);
    return;
  }
  if ("ignore" in options) {
    const rep = await post<{ ignored: number }>("/ignore", { rule: r.rule, s0: r.srcStart, s1: r.srcEnd, speaker: r.speaker, run: r.run, text: r.text, comp });
    console.log(`ignored ${r.id} (${rep.ignored} ignored in all)`);
    return;
  }
  if (options.spread && r.spreadOut) {
    const sp = r.spreadOut;
    if (options.spread.replace(/-first$/, "") !== sp.first) throw new Error(`the spread here is ${sp.first}-first`);
    const before = (await compClips(comp))?.clips ?? [];
    const tracks = await wordsAround(sp.s0 - 6, sp.s1 + 6);
    await post("/edit/spread", { first: sp.first, second: sp.second, s0: sp.s0, s1: sp.s1, overlap: sp.overlap, comp });
    const st = await get<{ last?: { ok?: boolean; error?: string; spread?: { pFirst: number; pSecond: number; d: number } } }>(settled());
    if (!st.last?.ok) throw new Error(`spread refused: ${st.last?.error ?? "unknown"}`);
    console.log(`spread ${r.id}: ${sp.first} first, ${sp.second} +${(st.last.spread?.d ?? sp.d).toFixed(1)} s`);
    forgetClips();
    if (!st.last.spread) { console.log("  (the server did not say where the gap went: clips left as the spread put them)"); return; }
    await followSpread(comp, before, tracks, { ...st.last.spread, second: sp.second });
    return;
  }
  if (options.spread && r.rule === "tau-energy-cut") {
    const a = r.tauId ? await clipAround(comp, r.tauId) : undefined;
    const sp = r.bleedSpread;
    if (!a || !sp || options.spread.replace(/-first$/, "") !== sp.first) throw new Error(sp ? `the spread here is ${sp.first}-first` : "no spread fits this row");
    await post("/edit/spread", { first: sp.first, second: sp.second, s0: sp.s0, s1: sp.s1, overlap: sp.overlap, comp });
    const st = await get<{ last?: { ok?: boolean; seconds?: number; error?: string } }>(settled());
    if (!st.last?.ok) throw new Error(`spread refused: ${st.last?.error ?? "unknown"}`);
    // the spread stretched this clip over the new gap: where is its start now, and where should it be
    const after = await clipAround(comp, r.tauId!);
    if (!after) throw new Error("the spread is in, but the clip is not in the composition any more: its start was NOT moved");
    const grew = after.me.sourceEnd - after.me.sourceStart - (a.me.sourceEnd - a.me.sourceStart);
    if (Math.abs(grew - sp.d) > 0.06 || Math.abs(after.me.sourceStart - a.me.sourceStart) > 0.005) throw new Error(`the spread is in (+${(st.last.seconds ?? sp.d).toFixed(1)} s), but the clip did not stretch as planned (grew ${grew.toFixed(2)} s, planned ${sp.d.toFixed(2)} s): its start was NOT moved; look at it in the editor`);
    await post("/edit/trim", { tauId: r.tauId, edge: "start", toSrcTime: after.me.sourceStart + grew, comp });
    console.log(`spread ${r.id}: ${sp.first} first, ${sp.second} +${grew.toFixed(1)} s, and the clip's start moved onto ${sp.second}'s word (two History rows: undo both to take it back)`);
    return;
  }
  if (options.spread) {
    const first = options.spread.replace(/-first$/, "");
    const o = (r.spreads ?? []).find((x) => x.first === first);
    if (!o) throw new Error(`no spread with ${first} first on this row (offers: ${(r.spreads ?? []).map((x) => `${x.first}-first`).join(", ") || "none"})`);
    const before = (await compClips(comp))?.clips ?? [];
    const tracks = await wordsAround(r.srcStart - 6, r.srcEnd + 6);
    await post("/edit/spread", { first: o.first, second: o.second, s0: r.srcStart, s1: r.srcEnd, overlap: r.overlap, gap: r.gap, comp });
    const st = await get<{ last?: { ok?: boolean; error?: string; spread?: { pFirst: number; pSecond: number; d: number } } }>(settled());
    if (!st.last?.ok) throw new Error(`spread refused: ${st.last?.error ?? "unknown"}`);
    console.log(`spread ${r.id}: ${o.first} first, ${o.second} +${o.d.toFixed(1)} s`);
    forgetClips();
    const plan = st.last.spread;
    if (!plan) { console.log("  (the server did not say where the gap went: clips left as the spread put them)"); return; }
    await followSpread(comp, before, tracks, { ...plan, second: o.second });
    return;
  }
  if ("close-seam" in options) {
    if (r.rule !== "tau-energy-cut" || r.seamGap == null || !r.tauId) throw new Error("this row has no seam to close");
    const edge = r.seamEdge === "end" ? "end" : "start";
    const a = await clipAround(comp, r.tauId);
    const nb = a && (edge === "start" ? a.prev : a.next);
    if (!a || !nb) throw new Error("the clip or its neighbour is not in the composition any more: list again");
    const target = edge === "start" ? nb.sourceEnd : nb.sourceStart;
    const gap = edge === "start" ? a.me.sourceStart - target : target - a.me.sourceEnd;
    if (gap <= 0.001) { console.log("that seam is already closed"); return; }
    if (gap > 1) throw new Error(`that seam is ${gap.toFixed(2)} s now: wider than a close`);
    await post("/edit/trim", { tauId: r.tauId, edge, toSrcTime: target, comp });
    console.log(`closed the seam at the ${edge} of the clip (+${gap.toFixed(2)} s) (${r.id})`);
    return;
  }
  if (options.mute && r.rule === "tau-energy-cut") {
    if (!r.redact || options.mute !== r.speaker) throw new Error(r.redact ? `this row's bleed is ${r.speaker}'s` : "this row is the kept speaker's own word: muting it would delete speech");
    await post("/edit/redact", { speaker: r.speaker, s0: r.srcStart, s1: r.srcEnd, comp });
    console.log(`muted ${r.speaker} for ${(r.srcEnd - r.srcStart).toFixed(2)} s (${r.id})`);
    return;
  }
  if (options.mute) {
    const m = (r.mutes ?? []).find((x) => x.speaker === options.mute);
    if (!m) throw new Error(`no mute for ${options.mute} on this row (speakers: ${(r.mutes ?? []).map((x) => x.speaker).join(", ") || "none"})`);
    await post("/edit/redact", { speaker: m.speaker, s0: m.s0, s1: m.s1, comp });
    console.log(`muted ${m.speaker} for ${(m.s1 - m.s0).toFixed(2)} s (${r.id})`);
    return;
  }
  throw new Error("give one of --spread <speaker>-first, --mute <speaker>, --move-edge, --close-seam, --trim, --cut, --ignore");
}

async function main(): Promise<void> {
  const { positional, options } = parseArgs(process.argv.slice(2), ["comp", "rule", "tier", "pad", "spread", "mute", "at", "span", "first", "out"]);
  const verb = ["list", "next", "show", "resolve", "spread", "review"].includes(positional[0]) ? positional.shift()! : "list";
  const comp = options.comp as string | undefined;
  const filter = { rule: options.rule as string | undefined, tier: options.tier as string | undefined };
  const status = await get<{ projectId?: string }>("/status");
  if (verb === "list") {
    const l = await rows(comp, { ...filter, all: "all" in options });
    printList(l.comp, l.rows);
    return;
  }
  if (verb === "show" && options.at) {
    // any spot, row or not: the same two-track view around a sequence time (m:ss or seconds)
    const parts = options.at.split(":").map(Number);
    const t = parts.reduce((acc, x) => acc * 60 + x, 0);
    const span = options.span ? parseFloat(options.span) : 2;
    const here: Row & { id: string } = { id: "at", rule: "spot", message: `sequence ${options.at}, ${span} s`, srcStart: t, srcEnd: t + span, spanClock: "seq", compTime: null };
    await show(here, comp ?? "(sequence)", options.pad ? parseFloat(options.pad) : 1.5);
    return;
  }
  if (verb === "spread") {
    // A spread where no row offers one: the stretch and who goes first are yours; the server
    // still plans it (phrase edges from the labels) and refuses what it cannot place.
    if (!options.at || !options.first) throw new Error("spread: give --at <sequence time>, --first <speaker> and optionally --span <seconds> (default 1)");
    const t = options.at.split(":").map(Number).reduce((acc, x) => acc * 60 + x, 0);
    const span = options.span ? parseFloat(options.span) : 1;
    const names: string[] = [];
    for (let k = 0; k < 8; k++) { const l = await get<{ name: string | null }>(`/labels?track=${k}&s0=${t}&s1=${t + 0.1}`); if (!l.name) break; names.push(l.name); }
    const second = names.find((n) => n !== options.first);
    if (!names.includes(options.first) || !second || names.length !== 2) throw new Error(`spread: --first must be one of ${names.join(", ")} (two tracks)`);
    const rep = await post<{ seconds?: number; did?: boolean; error?: string }>("/edit/spread", { first: options.first, second, s0: t, s1: t + span, ...(comp ? { comp } : {}) });
    const st = await get<{ last?: { ok?: boolean; op?: string; seconds?: number; error?: string } }>("/edit-state");
    console.log(st.last?.ok ? `spread at ${options.at}: ${options.first} first, ${second} +${(st.last.seconds ?? rep.seconds ?? 0).toFixed(1)} s` : `spread refused: ${st.last?.error ?? rep.error ?? "unknown"}`);
    return;
  }
  const open = await rows(comp, filter);
  if (verb === "review") {
    const text = await review(open.comp, open.rows, [filter.rule ?? "every rule", filter.tier ? `tier ${filter.tier}` : ""].filter(Boolean).join(", "), options.pad ? parseFloat(options.pad) : 1.5);
    if (options.out) {
      fs.writeFileSync(options.out, text);
      console.log(`${open.rows.length} row(s) → ${options.out}`);
    } else console.log(text);
    return;
  }
  if (verb === "resolve" && positional.length > 1) {
    // An edge move is planned in clip-and-recording terms and a cut's spread in sequence time:
    // both can be read once, from this listing, and applied as a batch with one relint at the
    // end. Spreads go last to first, so one never shifts a span still to come; a row within a
    // few seconds of the spread just applied is held back (its span may have moved).
    const picked = positional.map((id) => open.rows.find((x) => x.id === id));
    const has = (r: Row) => ("move-edge" in options ? !!r.moveEdge : !!r.spreadOut);
    const batchable = "move-edge" in options || (!!options.spread && picked.some((r) => r?.spreadOut));
    if (batchable) {
      const todo = picked.filter((r): r is Row & { id: string } => !!r && has(r));
      for (const [k, id] of positional.entries()) {
        if (!picked[k]) console.log(`${id}: not an open row, skipped`);
        else if (!has(picked[k])) console.log(`${id}: no ${"move-edge" in options ? "edge move" : "spread"} on offer for this row, skipped`);
      }
      if (options.spread) todo.sort((a, b) => b.spreadOut!.s0 - a.spreadOut!.s0);
      const held: string[] = [];
      let floor = Infinity, done = 0;
      BATCH = true;
      try {
        for (const r of todo) {
          if (options.spread && r.spreadOut && r.spreadOut.s1 > floor - 3) { held.push(r.id); continue; }
          try {
            await resolve(r, open.comp, options.spread && r.spreadOut ? { ...options, spread: `${r.spreadOut.first}-first` } : options);
            done++;
            if (options.spread && r.spreadOut) floor = Math.min(floor, r.spreadOut.s0 - 1);
          } catch (e) {
            console.log(`${r.id}: NOT done: ${(e as Error).message}`);
          }
          forgetClips();
        }
      } finally {
        BATCH = false;
      }
      const st = await get<{ last?: { ok?: boolean; error?: string } }>("/edit-state?settled=1");
      if (st.last?.ok === false) console.log(`the last write did not save: ${st.last.error ?? "unknown"}`);
      const after = await rows(comp, filter);
      const still = todo.filter((r) => !held.includes(r.id) && after.rows.some((x) => x.id === r.id)).map((r) => r.id);
      console.log(`batch: ${done} applied, saved, relinted once; ${after.rows.length} row(s) now open under this filter`);
      if (still.length) console.log(`  still listed after the edit: ${still.join(" ")}`);
      if (held.length) console.log(`  held back (within 3 s of another spread in this batch, so its span moved): ${held.join(" ")}: list again and resolve`);
      return;
    }
    // several rows, one option: each is found again by id after the one before it (ids outlive an edit)
    for (const id of positional) {
      const now = await rows(comp, filter);
      const r = now.rows.find((x) => x.id === id);
      if (!r) { console.log(`${id}: not an open row any more, skipped`); continue; }
      try {
        await resolve(r, now.comp, options);
      } catch (e) {
        console.log(`${id}: NOT done: ${(e as Error).message}`);
      }
      forgetClips();
    }
    return;
  }
  const pick = (id: string | undefined) => {
    if (!id || id === "next") return open.rows[0];
    return open.rows.find((r) => r.id === id);
  };
  const want = verb === "next" ? "next" : positional[0];
  let r = pick(want);
  if (!r && want && want !== "next") r = (await rows(comp, { all: true })).rows.find((x) => x.id === want);
  if (!r) {
    console.error(want && want !== "next" ? `no row ${want} in "${open.comp}" (project ${status.projectId ?? "?"}): \`descript problems\` lists them` : `no open rows in "${open.comp}"`);
    process.exit(1);
  }
  if (verb === "resolve") {
    await resolve(r, open.comp, options);
    const after = await rows(comp, { all: true });
    const same = after.rows.find((x) => x.id === r.id);
    console.log(!same ? `after: ${r.id} is no longer an open row (the resolved log and History hold it; \`show --at ${formatTime(r.srcStart ?? 0)}\` looks at the spot again)` : same.resolved ? `after: ${r.id} is in the resolved log` : same.ignored ? `after: ${r.id} is ignored` : `after: ${r.id} is STILL an open row: ${same.message}`);
    return;
  }
  await show(r, open.comp, options.pad ? parseFloat(options.pad) : 1.5);
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(2);
});
