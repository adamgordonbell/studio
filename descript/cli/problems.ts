#!/usr/bin/env tsx
/**
 * problems.ts — the editor's Problems panel from the command line, one row at a time.
 *
 *   descript problems [list] [--comp <name>] [--rule crosstalk|continuer|cut-sound|seam|tight-seam|gap|filler|silence] [--tier fix|check|info] [--all]
 *   descript problems next   [--comp <name>] [--rule crosstalk]
 *   descript problems show <id|next> [--comp <name>] [--pad <seconds>] [--near <comp time>]
 *   descript problems show --at <sequence time> [--span <seconds>]      any spot, row or not
 *   descript problems review [--rule <r>] [--tier <t>] [--out <file.md>]   every open row's view + a suggested option, as one sheet
 *   descript problems resolve <id> [<id> …] --spread <speaker>-first | --mute <speaker> | --move-edge | --close-seam | --trim | --cut | --ignore  [--comp <name>]
 *   descript problems resolve <id> --edge-to <seq time|+s|-s|seam> | --edge-to-word "<words>" [--before|--after]  [--comp <name>]
 *   descript problems fix [--rule cut-sound] [--comp <name>] [--list]
 *
 * A client of the running FST server (`fst-serve`, $FST_URL or http://127.0.0.1:8772): the rows
 * are the server's own `/lint` answer for the composition, so they are the panel's rows with its
 * tiers, ignores and resolved log, and `resolve` posts to the routes the panel's buttons use
 * (`/edit/trim`, `/edit/spread`, `/edit/redact`, `/ignore`). Every write lands in History like any
 * other and is undone the same way; the open tab follows it.
 *
 * `--comp` is the composition to look through. Before a draft exists, name the sequence's own
 * full-length composition. The server works on the project it has loaded.
 *
 * `show` prints, for a crosstalk row: the transcript around it, then both tracks on one time
 * axis (the tiler's words where they start, the level under them as blocks, the overlap marked),
 * then what can be done about it as complete commands. For a cut through a sound (`--rule
 * cut-sound`): the clips either side of the edge, the transcript around it with the edge marked
 * ✂, the tiler's word tiles near the edge with their times, the two-track view, then the row's own
 * options and the clean cut points a few words each way (a pause, or a clear dip between touching
 * words, out to the sentence ends) as `descript edge … --to-word` commands: moving the edge N words
 * keeps or drops a phrase, which is the reader's call. It ends with the other open rows within
 * 3 s, and after a change says whether the row is gone (a row it has not seen before near the spot
 * is marked NEW: the change moved the problem). A row no longer in the lint is found again by the
 * spot `problems` last saw it at (kept per project under ~/.cache/studio/descript/problems-seen/),
 * or `--near <comp time>`.
 *
 * `resolve --edge-to` / `--edge-to-word` move the row's clip edge anywhere (the generic `descript
 * edge`, cli/fst-ops.ts); `--close-seam` is `descript edge --to seam`; a mute and a spread are the
 * generic `descript mute` / `descript spread` with the row's span.
 *
 * `fix` applies every open row whose own suggestion is one mechanical step (at a cut through a sound:
 * close the seam, else mute, spread, move the edge), one save each, through the same routes as `resolve`, and prints each;
 * rows with no such step are listed for reading; an overlap or a tight seam is one of those, since
 * who gives way is a choice (`--spread <speaker>-first`). `--list` prints what it would do and writes
 * nothing.
 *
 * An id is five hex characters from the rule and where the row sits on its own track, so it
 * outlives a spread made earlier in the episode. `next` is the first open row.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { commandFlags, type Options } from "./flags.js";
import { asComp, type CompT } from "../lib/clock-types.js";
import { formatTime, formatTimeHundredths, parseTime } from "../lib/utils.js";
import { startLabel } from "../lib/lint/finding-time.js";
import { rawEntries } from "../lib/fst/finding-id.js";
import { identitySpeaker, isRuleName, ruleAsked, RULE_NAMES, storedCategory, type RuleName } from "../lib/lint/rule-names.js";
import type { WriteName } from "../lib/fst/write-request.js";
import { ignoreBody, onSpedClip, rowCommand } from "../lib/fst/row-command.js";
import type { RowActionSpec } from "../lib/fst/row-offer.js";
import { CLI } from "../lib/fst/row-policy.js";
import { edgesAfterSpread, ownEdgeAfterSpread, plainWord, type EdgeTrim, type TrackWords } from "../lib/fst/spread-follow.js";
import { SPED_WHY, type ClipLike } from "../lib/fst/sped-clips.js";
import { loadCompSegments } from "../lib/fst/derive-segments.js";
import { requireComposition } from "../lib/pick-comp.js";
import { get, post, setBatch, forgetClips, compClips, compToEdit, clipAround, trackLabels, trackLevel, type Clip } from "./fst-client.js";
import { make, moveEdge, muteSpan, secondsOf } from "./fst-ops.js";
import { cleanPoints, clipSpeaker, plain, SENTENCE_END, type Lbl } from "../lib/edit-points.js";
import { movesIn } from "../lib/offer.js";
import { suggest, planFix, whyNone, flagOptions, muteFlag, spreadFlag, rowEdge, recheck, saidOf, seenOf, knownBefore, knownOf, stillThere, type Row, type IdRow, type Seen } from "../lib/problem-loop.js";

/** A cut face to draw on the timeline: where the clip's edge is in sequence time and which side plays. */
interface Face { t: number; edge: "start" | "end"; me: Clip; prev?: Clip; next?: Clip }
type Label = Lbl;

const RULES: Record<string, string> = { filler: "tau-filler", silence: "tau-silence", "cut-sound": "tau-cut-sound", seam: "tau-suspect-seam", "tight-seam": "tau-tight-seam", gap: "tau-suspect-gap" };
/** `--rule`: a short name above, a rule's own name, or one kind of overlap (`tau-crosstalk` is both). */
function ruleOf(name: string): { rule: string; category?: string } {
  if (name === "crosstalk" || name === "continuer") return { rule: "tau-crosstalk", category: name };
  const rule = Object.hasOwn(RULES, name) ? RULES[name] : name;
  if (!isRuleName(rule)) throw new Error(`--rule: no rule "${name}". Short names: ${[...Object.keys(RULES), "crosstalk", "continuer"].join(", ")}; or a rule's own: ${RULE_NAMES.join(", ")}`);
  return ruleAsked(rule);
}
const TIERS: readonly string[] = ["fix", "check", "info"];
const short = (r: { rule: string; category?: string }) => (ruleAsked(r.rule).rule === "tau-crosstalk" ? storedCategory(r)! : (Object.entries(RULES).find(([, v]) => v === r.rule)?.[0] ?? r.rule));

/** Where the row sits on its own track when it says so (that does not move when an earlier
 *  spread lengthens the sequence), else its span on the rule's clock. */
function rowId(r: Row): string {
  // an overlap is its span on the recordings: who talks over whom, and so whose mute is the longer,
  // changes with an edit beside it
  const on = r.rule === "tau-crosstalk" && r.raw ? rawEntries(r.raw).sort(([a], [b]) => (a < b ? -1 : 1))[0] : undefined;
  const m = r.rule === "tau-cut-sound" ? undefined : r.mutes?.[0]; // a cut row's identity is its cut, whatever it offers
  const at = on
    ? `${on[0]}:${on[1][0].toFixed(2)}`
    : m
    ? `${m.speaker}:${m.s0.toFixed(2)}`
    : r.srcStart == null && r.tauId
      ? `${r.tauId}:${((r.compTimeEnd ?? r.compTime ?? 0) - (r.compTime ?? 0)).toFixed(1)}` // only a composition time (it moves with every edit upstream): the clip and the stretch's length
      : `${r.spanClock ?? ""}:${(r.srcStart ?? r.compTime ?? 0).toFixed(2)}:${(r.srcEnd ?? 0).toFixed(2)}`;
  return crypto.createHash("sha1").update(`${r.rule}|${at}|${identitySpeaker(r)}`).digest("hex").slice(0, 5);
}

async function rows(comp: string | undefined, opts: { rule?: string; tier?: string; all?: boolean }): Promise<{ comp: string; rows: IdRow[]; every: IdRow[] }> {
  const q = comp ? `?comp=${encodeURIComponent(comp)}` : "";
  await get("/edit-state?settled=1"); // a write still relinting: wait for its rows
  const d = await get<{ comp: string; issues: Row[] }>(`/lint${q}`);
  const asked = opts.rule ? ruleOf(opts.rule) : undefined;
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
  remember(d.comp, every);
  const list = every.filter((r) => (opts.all || (!r.resolved && !r.ignored)) && (!asked || (r.rule === asked.rule && (!asked.category || r.category === asked.category))) && (!opts.tier || (r.tier ?? "check") === opts.tier));
  return { comp: d.comp, rows: list, every };
}

// ── where rows were: found again once a change has made one go ──

let PROJECT = "";
const seenFile = () => path.join(os.homedir(), ".cache", "studio", "descript", "problems-seen", `${PROJECT || "unknown"}.json`);
type SeenStore = Record<string, Record<string, Seen>>;
function loadSeen(): SeenStore {
  try {
    return JSON.parse(fs.readFileSync(seenFile(), "utf8")) as SeenStore;
  } catch {
    return {};
  }
}
/** the ids seen before this run, per comp (rows a change made are the ones not in it) */
let known: SeenStore | undefined;
function remember(comp: string, list: IdRow[]): void {
  const store = loadSeen();
  known ??= structuredClone(store);
  const m = (store[comp] ??= {});
  const now = Date.now();
  for (const r of list) m[r.id] = seenOf(r, m[r.id], now);
  try {
    fs.mkdirSync(path.dirname(seenFile()), { recursive: true });
    fs.writeFileSync(seenFile(), JSON.stringify(store));
  } catch {
    /* a cache: losing it only loses the recheck of a row that is gone */
  }
}

const at = (r: Row) => (r.at ? startLabel(r.at) : r.compTime != null ? formatTime(r.compTime) : r.srcStart != null ? `seq ${formatTime(r.srcStart)}` : "—");

function printList(comp: string, list: IdRow[]): void {
  console.log(`${list.length} row(s) in "${comp}"`);
  for (const r of list) {
    const state = r.resolved ? " (resolved)" : r.ignored ? " (ignored)" : "";
    console.log(`  ${r.id}  ${at(r).padStart(9)}  ${short(r).padEnd(10)} ${(r.tier ?? "check").padEnd(5)} ${saidOf(r)}${state}`);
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

/** A clip of the composition: where it plays, its span of the sequence, and its words (up to ~150
 *  characters, the middle elided). */
const clipLine = (c: Clip | undefined, tag: string) => {
  if (!c) return;
  const t = c.text.replace(/\s+/g, " ").trim();
  console.log(`  ${tag.padEnd(9)} comp ${formatTimeHundredths(c.outStart)}–${formatTimeHundredths(c.outEnd)}  seq ${formatTimeHundredths(c.sourceStart)}–${formatTimeHundredths(c.sourceEnd)}  “${t.length > 150 ? `${t.slice(0, 70)} … ${t.slice(-70)}` : t}”`);
};
async function wordsAround(s0: number, s1: number): Promise<TrackWords> {
  return (await trackLabels(s0, s1)).map((t) => ({ name: t.name, words: t.labels.filter((x) => x.kind === "word" && x.w).map((x) => ({ w: plainWord(x.w ?? ""), start: x.start, end: x.end })) }));
}
/** After a spread: put back the clip edges it left on the wrong audio (lib/fst/spread-follow.ts), by
 *  CLI.afterSpread the cut's own clip or every clip in the turn. An edge left where the spread put it
 *  is printed with the command that moves it. Then every clip whose text changed. */
async function followSpread(comp: string, before: Clip[], tracks: TrackWords, plan: { second: string; pFirst: number; pSecond: number; d: number }, own: { tauId: string; edge: "start" | "end" } | null): Promise<void> {
  const trim = (t: EdgeTrim) => make("trim", { tauId: t.tauId, edge: t.edge, toSrcTime: t.toSrcTime, comp }, `the spread is in, but moving a clip's ${t.edge} was`);
  console.log("  the sequence's words moved: `descript sync <episode>` carries it into the transcript and drafts");
  const mine = own && before.find((c) => c.tauId === own.tauId);
  if (CLI.afterSpread === "own-clip" && own && mine) {
    const next = ownEdgeAfterSpread(own, mine, (await compClips(comp)).clips.find((c) => c.tauId === own.tauId) ?? null, plan.d);
    if ("trim" in next) { await trim(next.trim); console.log(`  this cut's clip: ${own.edge} moved ${next.trim.edge === "start" ? `onto ${plan.second}'s moved word` : "back to where it was"}`); }
    else if ("left" in next) console.log(`  ${next.left}`);
  }
  const edges = edgesAfterSpread(before, (await compClips(comp)).clips, tracks, plan).filter((e) => CLI.afterSpread === "every-clip" || e.clip.tauId !== own?.tauId);
  for (const e of edges) {
    if (!e.trim) console.log(`  ${e.said}`);
    else if (CLI.afterSpread === "every-clip") { await trim(e.trim); console.log(`  ${e.said}`); }
    else {
      const { edge, by } = e.trim;
      console.log(`  NOT moved (only the row's own clip follows a spread now): ${e.said}\n      descript edge --comp "${comp}" --at ${formatTimeHundredths(edge === "start" ? e.clip.outStart : e.clip.outEnd)} --edge ${edge} --to ${by > 0 ? "+" : "-"}${Math.abs(by).toFixed(2)}`);
    }
  }
  if (!edges.length) console.log(own ? "  no other clip had an edge in the turn" : "  no clip had an edge in the turn");
  forgetClips();
  const old = new Map(before.map((c) => [c.tauId, c]));
  const flat = (t: string) => t.replace(/\s+/g, " ").trim();
  for (const c of (await compClips(comp)).clips) {
    const b = old.get(c.tauId);
    if (b && flat(b.text) !== flat(c.text)) console.log(`  text changed at ${formatTime(c.outStart)}:\n    was “${clip60(flat(b.text))}”\n    now “${clip60(flat(c.text))}”`);
  }
}
const clip60 = (t: string) => (t.length > 60 ? `${t.slice(0, 28)} … ${t.slice(-28)}` : t);

/** A cut through a sound: the clip's edge in the composition, then both tracks around
 *  that edge in sequence time with the playing side marked. */
async function showCut(r: IdRow, comp: string, pad: number): Promise<void> {
  const edge = r.cutEdge ?? (/ end /.test(r.message) ? "end" : "start");
  const around = r.tauId ? await clipAround(comp, r.tauId) : undefined;
  if (!around || !r.spanSeq) {
    console.log(`${r.id} · ${at(r)} · ${short(r)} · ${saidOf(r)}`);
    console.log("(the clip this row names is not in the composition any more: list again)");
    return;
  }
  const { me, prev, next } = around;
  const t = edge === "start" ? me.sourceStart : me.sourceEnd;
  console.log(`cut through a sound ${r.id} · "${comp}" at ${at(r)} · the ${edge} of clip ${around.n} of ${around.of} (comp ${formatTimeHundredths(edge === "start" ? me.outStart : me.outEnd)}, sequence ${formatTimeHundredths(t)})`);
  console.log(`  ${saidOf(r)}`);
  console.log(`\nIn the composition`);
  const other = edge === "start" ? prev : next;
  if (edge === "start") { clipLine(prev, "before"); clipLine(me, "THIS ▶"); } else { clipLine(me, "THIS ◀"); clipLine(next, "after"); }
  if (other) {
    const jump = edge === "start" ? me.sourceStart - other.sourceEnd : other.sourceStart - me.sourceEnd;
    console.log(`  across the cut the sequence ${Math.abs(jump) < 0.005 ? "is continuous (a split, nothing removed)" : jump > 0 ? `skips ${jump.toFixed(2)} s` : `jumps back ${(-jump).toFixed(2)} s`}`);
  }
  await show({ ...r, srcStart: r.spanSeq[0], srcEnd: r.spanSeq[1], spanClock: "seq" }, comp, pad, { t, edge, me, prev, next });
}

/** One option: what it does, then the command that does it. */
const opt = (what: string, command: string) => console.log(`  ${what}\n      ${command}`);

/** The tiler's tiles of one track near a time, as one line: each word with its tile times, each
 *  pause ≥ 0.1 s as ‖length‖, the edge as ✂ (or "[✂ inside]" on the tile it cuts through). */
function tileLine(labels: Label[], t: number, reach: number): string {
  const out: string[] = [];
  let cut = false;
  for (const l of labels.filter((x) => x.end > t - reach && x.start < t + reach).sort((a, b) => a.start - b.start)) {
    if (!cut && l.start >= t - 0.005) { out.push("✂"); cut = true; }
    if (l.kind === "word" && l.w) out.push(`${l.w} ${formatTimeHundredths(l.start)}–${formatTimeHundredths(l.end)}`);
    else if (l.kind === "silence" && l.end - l.start >= 0.1) out.push(`‖${(l.end - l.start).toFixed(2)} s‖`);
    else if (l.kind === "noise") out.push(`(noise ${formatTimeHundredths(l.start)}–${formatTimeHundredths(l.end)})`);
    if (!cut && l.end > t + 0.005) { out[out.length - 1] += " [✂ inside]"; cut = true; }
  }
  if (!cut) out.push("✂");
  return out.join(" · ").replace(/ · ✂ · /g, " ✂ ");
}

async function show(r: IdRow, comp: string, pad: number, face?: Face): Promise<void> {
  if (r.rule === "tau-cut-sound" && !face) return showCut(r, comp, pad);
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
    console.log(`${r.id} · ${at(r)} · ${short(r)} · ${saidOf(r)}`);
    console.log("(no two-track view for this kind of row yet)");
    return;
  }
  const s0 = Math.max(0, r.srcStart - pad), s1 = r.srcEnd + pad;
  const per = (s1 - s0) / 110 <= 0.05 ? 0.05 : (s1 - s0) / 110 <= 0.1 ? 0.1 : 0.2;
  const cols = Math.ceil((s1 - s0) / per);
  const tracks = await trackData(s0, s0 + cols * per, cols);
  const turn = r.turn ? `${r.turn}${r.turnSub ? `: ${r.turnSub}` : ""}` : "";
  /** a seam row's two clips (the end of one, the start of the next) */
  let seam: [Clip, Clip] | undefined;
  if (face) {
    /* showCut printed the heading */
  } else if (r.rule === "spot") console.log(`sequence ${formatTime(r.srcStart)} to ${formatTime(r.srcEnd)} (the marked span is the stretch asked for, not a finding)`);
  else {
    const what: Record<string, string> = { "tau-crosstalk": "both voiced", "tau-suspect-seam": "removed between two clips (the marked span is what was cut)", "tau-tight-seam": "around the seam", "tau-suspect-gap": "plays with no words in the transcript", "tau-silence": "silence", "tau-filler": "filler" };
    console.log(`${short(r)} ${r.id} · "${comp}" at ${at(r)} (sequence ${formatTime(r.srcStart)}) · ${(r.srcEnd - r.srcStart).toFixed(2)} s ${what[r.rule] ?? ""}${turn ? ` · ${turn}` : ""}`);
    console.log(`  ${saidOf(r)}`);
    // where it sits in the composition: the clip it is in, or the two clips a seam joins
    const cc = await compClips(comp);
    if (cc && r.rule !== "tau-crosstalk") {
      const { clips } = cc;
      const a = clips.findIndex((c) => Math.abs(c.sourceEnd - r.srcStart!) < 0.01), b = clips.findIndex((c) => Math.abs(c.sourceStart - r.srcEnd!) < 0.01);
      console.log(`\nIn the composition`);
      if (a >= 0 && b === a + 1) { clipLine(clips[a], "ends ◀"); clipLine(clips[b], "starts ▶"); seam = [clips[a], clips[b]]; }
      else {
        const me = inClip?.me ?? (r.compTime != null ? clips.find((c) => c.outStart <= r.compTime! + 0.02 && r.compTime! < c.outEnd) : undefined);
        const i = me ? clips.indexOf(me) : -1;
        if (i > 0 && r.compTime != null && Math.abs(me!.outStart - r.compTime) < 0.05) clipLine(clips[i - 1], "before");
        clipLine(me, "in clip");
      }
    }
  }

  // the transcript around it: each track's tiler words in a wider window, in time order, by speaker
  // run; the edge (a cut row) marked ✂
  const wide = face ? 12 : 6;
  const ctx: { t: number; who: string; w: string }[] = [];
  const wideTracks = await trackLabels(r.srcStart - wide, r.srcEnd + wide);
  for (const tr of wideTracks) for (const x of tr.labels) if (x.kind === "word" && x.w) ctx.push({ t: x.start, who: tr.name, w: x.w });
  ctx.sort((a, b) => a.t - b.t);
  console.log(`\nContext (both tracks' words in time order; ${face ? "✂ = the edge, " : ""}* = inside the marked span)`);
  let line = "", who = "", cutMarked = !face;
  const flush = () => { if (line) console.log(`  ${who.padEnd(6)} ${line.trim()}`); line = ""; };
  for (const c of ctx) {
    if (c.who !== who) { flush(); who = c.who; }
    if (!cutMarked && c.t >= face!.t) { line += " ✂"; cutMarked = true; }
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
  const cq = `--comp "${comp}"`;
  const resolveCmd = (flag: string) => `descript problems resolve ${r.id} ${flag} ${cq}`;
  if (face) {
    const { me, edge } = face;
    const edgeAt = `${cq} --at ${formatTimeHundredths(edge === "start" ? me.outStart : me.outEnd)} --edge ${edge}`;
    console.log(`\nWord tiles at the edge (the tiler's, sequence time; ‖pause‖; ✂ the edge at ${formatTimeHundredths(face.t)})`);
    for (const t of wideTracks) console.log(`  ${t.name.padEnd(6)} ${tileLine(t.labels, face.t, 2)}`);

    console.log(`\nOptions (each with the command that does it)`);
    for (const m of r.mutes ?? []) opt(`mute ${m.speaker}: silences ${(m.s1 - m.s0).toFixed(2)} s of ${m.speaker} on their own track (their sound at the cut), everywhere the sequence is used`, resolveCmd(muteFlag(m.speaker)));
    if (r.moveEdge) {
      const inward = movesIn(r.moveEdge);
      opt(`move the ${r.moveEdge.edge} ${r.moveEdge.why} (${inward ? "−" : "+"}${r.moveEdge.by.toFixed(2)} s): ${inward ? "that sliver of the removed sound no longer plays" : "the sound finishes, with that much more audio"}; no word gained or lost`, resolveCmd("--move-edge"));
    }
    if (r.seamGap != null) opt(`close the seam (+${r.seamGap.toFixed(2)} s): the ${edge} moves out onto its neighbour, the cut is gone and the removed stretch plays again`, `descript edge ${edgeAt} --to seam`);
    if (r.spreadOut) opt(`spread ${r.spreadOut.first} first (+${r.spreadOut.d.toFixed(1)} s): ${r.spreadOut.second}'s sound moves after ${r.spreadOut.first}'s in the sequence, out of this cut; a clip edge in the turn follows its speaker`, resolveCmd(spreadFlag(r.spreadOut.first)));
    const across = wideTracks.map((t) => ({ name: t.name, n: t.labels.filter((l) => l.kind === "word" && l.start < face.t + 0.3 && l.end > face.t - 0.3).length }));
    if (!r.spreadOut && across.length === 2 && across.every((x) => x.n > 0))
      for (const x of across) opt(`spread by hand, ${x.name} first: both speakers have words within 0.3 s of the edge; the clip edge may need re-placing after`, `descript spread --at ${formatTimeHundredths(Math.max(0, face.t - 0.5))} --first "${x.name}" --span 1 ${cq}`);

    // clean points a few words each way: the edge moved N words keeps or drops a phrase
    const cc = await compClips(comp);
    const own = clipSpeaker(me, edge, wideTracks);
    const ownT = wideTracks.find((t) => t.name === own);
    if (cc && ownT && cc.project.sequences.some((s) => s.mediaRef.id === me.sourceId)) {
      const R = 16;
      const near = await trackLabels(face.t - R, face.t + R);
      const ownL = near.find((t) => t.name === own)!.labels;
      const level = await trackLevel(ownT.k, face.t - R, face.t + R);
      const seqWords = cc.project.sequenceWordsById.get(me.sourceId) ?? [];
      const sentenceEnd = (l: Label) => {
        const sw = seqWords.find((w) => Math.abs(w.startTime - l.start) < 0.3 && plain(w.bare ?? "") === plain(l.w ?? ""));
        return !!sw && (SENTENCE_END.test(sw.formatted ?? "") || /\n/.test(sw.trailing ?? ""));
      };
      const nb = edge === "start" ? face.prev : face.next;
      const nbEdge = nb && nb.sourceId === me.sourceId ? (edge === "start" ? (nb.sourceEnd <= face.t + 1e-3 ? nb.sourceEnd : null) : nb.sourceStart >= face.t - 1e-3 ? nb.sourceStart : null) : null;
      const pts = cleanPoints({ own: ownL, others: near.filter((t) => t.name !== own).map((t) => t.labels), edge, x: face.t, clipFar: edge === "start" ? me.sourceEnd : me.sourceStart, nbEdge, level, sentenceEnd });
      if (pts.length) {
        console.log(`\n  Or move the edge to a clean point on ${own}'s track (the clip's words change: keep or drop the phrase if the composition still reads right; then \`descript pull <episode> --composition "${comp}"\`)`);
        for (const p of pts) {
          const where = p.at === "pause" ? `the ${p.pause.toFixed(2)} s pause` : `the dip (${(p.levelDb ?? 0).toFixed(0)} dB, ${(p.dipDb ?? 0).toFixed(0)} dB under the words)`;
          opt(`${p.kind === "extend" ? "keep +" : "drop −"}${p.words.length} “${clip60(p.words.join(" "))}” → into ${where} at seq ${formatTimeHundredths(p.to)}`, `descript edge ${edgeAt} ${p.toWord ?? `--to ${formatTimeHundredths(p.to)}`}`);
        }
      } else console.log(`\n  (no clean cut point on ${own}'s track out to the sentence ends either way)`);
    }
    for (const why of [...(r.refused?.move ?? []), ...(r.refused?.spread ? [`spread: ${r.refused.spread}`] : []), ...(r.refused?.mute ? [`mute: ${r.refused.mute}`] : [])]) console.log(`  refused: ${why}`);
    opt(`any other point: the new edge in sequence time, or a shift (+0.1 later, -0.1 earlier)`, `descript edge ${edgeAt} --to <seq time|+s|-s>`);
    opt(`leave it as cut (inaudible, or the best there is) and drop it from the list`, resolveCmd("--ignore"));
    return;
  }
  console.log(`\nOptions (each with the command that does it)`);
  if (r.moveEdge) opt(`move the clip's ${r.moveEdge.edge} ${r.moveEdge.why} (${movesIn(r.moveEdge) ? "−" : "+"}${r.moveEdge.by.toFixed(2)} s): that much ${movesIn(r.moveEdge) ? "less audio" : "more of the removed audio"} plays`, resolveCmd("--move-edge"));
  const offers = r.spreads ?? [];
  for (const o of offers) {
    const logical = r.turnFirst && o.first === r.turnFirst;
    opt(`spread ${o.first} first (+${o.d.toFixed(1)} s): ${o.second}'s phrase moves after ${o.first}'s${logical ? "   ← turn order" : ""}`, resolveCmd(spreadFlag(o.first)));
  }
  if (!offers.length && (r.rule === "tau-crosstalk" || r.rule === "tau-tight-seam")) console.log(`  (no spread on offer: no phrase edge to move from; by hand: \`descript spread --at ${formatTimeHundredths(r.srcStart)} --first <speaker> --span ${(r.srcEnd - r.srcStart).toFixed(1)} ${cq}\`)`);
  if (r.rule === "tau-silence") opt(`trim (−${(r.savedS ?? 0).toFixed(2)} s): shortens this ${(r.durationS ?? 0).toFixed(2)} s pause (the marked span is what goes)`, resolveCmd("--trim"));
  if (r.rule === "tau-filler" && r.otherTalking && CLI.fillerUnderSpeech === "silence-only") console.log(`  (no cut: someone else is talking over it; ${silenceHint(r)})`);
  else if (r.rule === "tau-filler") opt(`cut (−${(r.srcEnd - r.srcStart).toFixed(2)} s): removes “${r.text ?? "the filler"}” from this composition (${r.category ?? "?"}); the sequence keeps it`, resolveCmd("--cut"));
  if (r.rule === "tau-suspect-gap") {
    // a long pause inside a kept clip usually has a silence row of its own: that row is the fix
    const sil = (await rows(comp, { rule: "silence" })).rows.filter((x) => x.compTime != null && r.compTime != null && x.compTime < (r.compTimeEnd ?? r.compTime) && (x.compTimeEnd ?? x.compTime) > r.compTime);
    for (const x of sil) opt(`the pause in it is silence row ${x.id}: trimming it takes ${(x.savedS ?? 0).toFixed(2)} s out`, `descript problems resolve ${x.id} --trim --rule silence ${cq}`);
  }
  if (seam) {
    const [e, s] = seam;
    opt(`move the end of the clip before the seam (in sequence time, or a shift)`, `descript edge ${cq} --at ${formatTimeHundredths(e.outEnd)} --edge end --to <seq time|+s|-s>`);
    opt(`move the start of the clip after it`, `descript edge ${cq} --at ${formatTimeHundredths(s.outStart)} --edge start --to <seq time|+s|-s>`);
    if (e.sourceId === s.sourceId && s.sourceStart > e.sourceEnd && s.sourceStart - e.sourceEnd <= 1) opt(`close the seam: the removed ${(s.sourceStart - e.sourceEnd).toFixed(2)} s plays again`, `descript edge ${cq} --at ${formatTimeHundredths(e.outEnd)} --edge end --to seam`);
  }
  if (r.rule === "tau-suspect-gap") console.log(`  (no one-step fix: audio with no words is either speech the transcript missed or a pause; \`descript problems show --at ${formatTime(r.srcStart)} --span ${(r.srcEnd - r.srcStart).toFixed(1)}\` is the same view; \`descript cut ${cq} --from <comp time> --to <comp time>\` removes a stretch)`);
  for (const m of r.mutes ?? []) opt(`mute ${m.speaker}: silences ${m.speaker} for ${(m.s1 - m.s0).toFixed(2)} s on their own track`, resolveCmd(muteFlag(m.speaker)));
  opt(`leave it as recorded and drop it from the list`, resolveCmd("--ignore"));
}

// ── review ────────────────────────────────────────────────────

/** Every open row of the filter as one markdown sheet: its view, the suggested option, a line for the verdict. */
async function review(comp: string, list: IdRow[], filterText: string, pad: number): Promise<string> {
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
    let sg = suggest(r, CLI);
    // a gap whose pause has its own silence row: that row's trim is the suggestion
    const sil = r.rule === "tau-suspect-gap" ? buf.map((l) => /silence row (\S+): .* takes ([\d.]+) s/.exec(l)).filter((m): m is RegExpExecArray => !!m) : [];
    if (!sg && sil.length) sg = { flag: `resolve ${sil.map((m) => m[1]).join(" ")} --trim --rule silence`, why: `tighten the pause inside it (−${sil.reduce((x, m) => x + parseFloat(m[2]), 0).toFixed(2)} s); a row of another kind, so it is its own command` };
    out.push(`## ${++n}. ${r.id} · ${at(r)} · ${short(r)}`, "", "```", ...buf, "```", "", `Suggested: ${sg ? `\`${sg.flag}\` — ${sg.why}` : whyNone(r, CLI)}`, "", "Verdict:", "");
  }
  return out.join("\n");
}

// ── resolve ───────────────────────────────────────────────────

async function resolve(r: IdRow, comp: string, options: Options<typeof FLAGS>): Promise<void> {
  if (options["edge-to"] || options["edge-to-word"]) {
    if (CLI.spedClip === "refuse" && onSpedClip(r, await timeline(comp))) throw new Error(SPED_WHY);
    // the row's clip edge, anywhere: the generic edge move with the row's clip
    const e = rowEdge(r);
    if (!e) throw new Error("this row names no clip edge: use `descript edge --comp <name> --at <comp time> --edge start|end --to …`");
    if ("before" in options && "after" in options) throw new Error("--before or --after, not both");
    await moveEdge({ comp, ...e, ...(options["edge-to-word"] ? { toWord: options["edge-to-word"], side: "before" in options ? "before" : "after" in options ? "after" : undefined, speaker: options.speaker } : { to: options["edge-to"] }) });
    return;
  }
  if ("ignore" in options) {
    const body = ignoreBody(r as IdRow & { rule: RuleName }, CLI); // a rule it doesn't know, the server refuses
    if ("refused" in body) throw new Error(body.why);
    const rep = await post<{ ignored: number }>("/ignore", { ...body, comp });
    console.log(`ignored ${r.id} (${rep.ignored} ignored in all)`);
    return;
  }
  const action = askedAction(r, options);
  const { clips } = await compClips(comp);
  const cmd = rowCommand(r, action, await timeline(comp), comp, CLI);
  if ("refused" in cmd) {
    if (cmd.refused === "under-speech") throw new Error(`${cmd.why}; ${silenceHint(r)}`);
    if (!cmd.done) throw new Error(cmd.why);
    console.log(cmd.why);
    return;
  }
  switch (cmd.write) {
    case "trim": {
      const { tauId, edge, toSrcTime } = cmd.body;
      if (r.moveEdge && action.kind === "move-edge") console.log(`${r.id}: the ${edge} ${r.moveEdge.why}`);
      await moveEdge({ comp, tauId, edge, to: action.kind === "close-seam" ? "seam" : toSrcTime });
      return;
    }
    case "redact":
      await muteSpan({ speaker: cmd.body.speaker, s0: cmd.body.s0, s1: cmd.body.s1, comp, clock: "track" });
      return;
    case "spread": {
      const { first, second, s0, s1 } = cmd.body;
      const tracks = await wordsAround(s0 - 6, s1 + 6);
      const last = await make("spread", cmd.body, "spread");
      const plan = last.spread;
      console.log(`spread ${r.id}: ${first} first, ${second} +${(plan?.d ?? (cmd.after.kind === "follow-spread" ? cmd.after.d : 0)).toFixed(1)} s`);
      if (!plan) { console.log("  (the server did not say where the gap went: clips left as the spread put them)"); return; }
      await followSpread(comp, clips, tracks, { ...plan, second }, cmd.after.kind === "follow-spread" ? cmd.after.own : null);
      return;
    }
    case "cut":
    case "merge":
    case "absorb":
    case "delete-range":
    case "trim-silence":
      await make<WriteName>(cmd.write, cmd.body, cmd.write);
      console.log(`${cmd.ok} (${r.id})`);
  }
}

/** The composition as the planner reads it: its clips with the silences between them. */
async function timeline(comp: string): Promise<ClipLike[]> {
  const cc = await compClips(comp);
  return loadCompSegments(requireComposition(cc.project.compositions, cc.comp)).map((s) => (s.kind === "audio" ? { ...s, type: "kept" } : { type: "silence", outStart: s.outStart, outEnd: s.outEnd }));
}
/** The filler silenced on its speaker's own track, everyone else playing on. */
const silenceHint = (r: Row): string =>
  r.speaker && r.seqStart != null && r.seqEnd != null ? `silence it instead: \`descript mute --at ${r.seqStart.toFixed(2)} --span ${(r.seqEnd - r.seqStart).toFixed(2)} --speaker "${r.speaker}"\`` : "silence it in the editor instead (key m)";

/** The row's action the flags name, or an error that says why this row hasn't got it. */
function askedAction(r: Row, options: Options<typeof FLAGS>): RowActionSpec {
  if ("move-edge" in options) return { kind: "move-edge" };
  if ("trim" in options) {
    if (r.rule !== "tau-silence") throw new Error("--trim is for a silence row");
    return { kind: "trim-silence" };
  }
  if ("cut" in options) {
    if (r.rule !== "tau-filler") throw new Error("--cut is for a filler row");
    return { kind: "remove-filler" };
  }
  if (options.spread) {
    const first = options.spread.replace(/-first$/, "");
    if (r.spreadOut) {
      if (first !== r.spreadOut.first) throw new Error(`the spread here is ${r.spreadOut.first}-first`);
      return { kind: "spread-out" };
    }
    const spread = (r.spreads ?? []).find((x) => x.first === first);
    if (!spread) throw new Error(`no spread with ${first} first on this row (offers: ${(r.spreads ?? []).map((x) => `${x.first}-first`).join(", ") || "none"})`);
    return { kind: "spread", spread };
  }
  if ("close-seam" in options) {
    if (r.rule !== "tau-cut-sound" || r.seamGap == null) throw new Error("this row has no seam to close");
    return { kind: "close-seam" };
  }
  if (options.mute) {
    const mute = (r.mutes ?? []).find((x) => x.speaker === options.mute);
    if (!mute) throw new Error(`no mute for ${options.mute} on this row (speakers: ${(r.mutes ?? []).map((x) => x.speaker).join(", ") || "none"})`);
    return { kind: "mute", mute };
  }
  throw new Error("give one of --spread <speaker>-first, --mute <speaker>, --move-edge, --close-seam, --edge-to <seq time|+s|-s|seam>, --edge-to-word \"<words>\" [--before|--after], --trim, --cut, --ignore");
}

const FLAGS = {
  values: ["comp", "rule", "tier", "pad", "spread", "mute", "at", "span", "out", "edge-to", "edge-to-word", "speaker", "near"],
  booleans: ["all", "list", "move-edge", "close-seam", "trim", "cut", "ignore", "before", "after"],
} as const;

export async function main(): Promise<void> {
  const { positional, options } = commandFlags(FLAGS);
  const verb = ["list", "next", "show", "resolve", "review", "fix"].includes(positional[0]) ? positional.shift()! : "list";
  if (options.rule != null) ruleOf(options.rule); // an unknown one is a typo, not an empty list
  if (options.tier != null && !TIERS.includes(options.tier)) throw new Error(`--tier is one of ${TIERS.join(", ")}, not "${options.tier}"`);
  const filter = { rule: options.rule, tier: options.tier };
  const status = await get<{ projectId?: string }>("/status");
  PROJECT = status.projectId ?? "";
  // reading takes the composition the server has open when none is named, and says which; a write needs it named
  const writes = verb === "resolve" || (verb === "fix" && !("list" in options));
  const comp = options.comp ?? (writes ? await compToEdit(undefined) : undefined);
  if (verb === "list") {
    const l = await rows(comp, { ...filter, all: "all" in options });
    printList(l.comp, l.rows);
    return;
  }
  if (verb === "show" && options.at) {
    // any spot, row or not: the same two-track view around a sequence time (as every typed time: seconds, m:ss or h:mm:ss)
    const t = parseTime(options.at);
    const span = options.span != null ? secondsOf("span", options.span) : 2;
    const here: IdRow = { id: "at", rule: "spot", message: `sequence ${options.at}, ${span} s`, srcStart: t, srcEnd: t + span, spanClock: "seq", compTime: null };
    await show(here, comp ?? "(sequence)", options.pad != null ? secondsOf("pad", options.pad) : 1.5);
    return;
  }
  if (verb === "fix") return fix(comp, filter, "list" in options);
  const open = await rows(comp, filter);
  if (verb === "review") {
    const text = await review(open.comp, open.rows, [filter.rule ?? "every rule", filter.tier ? `tier ${filter.tier}` : ""].filter(Boolean).join(", "), options.pad != null ? secondsOf("pad", options.pad) : 1.5);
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
      const todo = picked.filter((r): r is IdRow => !!r && has(r));
      for (const [k, id] of positional.entries()) {
        if (!picked[k]) console.log(`${id}: not an open row, skipped`);
        else if (!has(picked[k])) console.log(`${id}: no ${"move-edge" in options ? "edge move" : "spread"} on offer for this row, skipped`);
      }
      if (options.spread) todo.sort((a, b) => b.spreadOut!.s0 - a.spreadOut!.s0);
      const held: string[] = [];
      let floor = Infinity, done = 0;
      const lostBefore = (await get<{ saveFailures: number }>("/edit-state?settled=1")).saveFailures;
      setBatch(true);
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
        setBatch(false);
      }
      const st = await get<{ last?: { ok?: boolean; error?: string }; saveFailures: number }>("/edit-state?settled=1");
      const lost = st.saveFailures - lostBefore;
      if (lost > 0) console.log(`${lost} save(s) did not reach Descript, and the edits in them were undone (the server's log says why): the rows still listed are not done`);
      if (st.last?.ok === false) console.log(`the last write did not save: ${st.last.error ?? "unknown"}`);
      const after = await rows(comp, filter);
      const still = todo.filter((r) => !held.includes(r.id) && after.rows.some((x) => x.id === r.id)).map((r) => r.id);
      console.log(`batch: ${done} applied, ${lost > 0 ? "not all saved" : "saved"}, relinted once; ${after.rows.length} row(s) now open under this filter`);
      if (still.length) console.log(`  still listed after the edit: ${still.join(" ")}`);
      if (held.length) console.log(`  held back (within 3 s of another spread in this batch, so its span moved): ${held.join(" ")}: list again and resolve`);
      if (done - lost <= 0) process.exitCode = 1;
      return;
    }
    // several rows, one option: each is found again by id after the one before it (ids outlive an edit)
    let done = 0;
    for (const id of positional) {
      const now = await rows(comp, filter);
      const r = now.rows.find((x) => x.id === id);
      if (!r) { console.log(`${id}: not an open row any more, skipped`); continue; }
      try {
        await resolve(r, now.comp, options);
        done++;
      } catch (e) {
        console.log(`${id}: NOT done: ${(e as Error).message}`);
      }
      forgetClips();
    }
    if (!done) process.exitCode = 1;
    return;
  }
  const pick = (id: string | undefined) => {
    if (!id || id === "next") return open.rows[0];
    return open.rows.find((r) => r.id === id);
  };
  const want = verb === "next" ? "next" : positional[0];
  let r = pick(want);
  if (!r && want && want !== "next") r = open.every.find((x) => x.id === want);
  if (verb === "show" && want && want !== "next" && (!r || r.resolved || r.ignored)) {
    // a row a change has fixed (or moved): say so, and what is near its spot now
    const was = known?.[open.comp]?.[want];
    const near = options.near ? parseTime(options.near, asComp) : was ? await spotNow(open.comp, was) : null;
    if (!r && near == null) {
      console.error(`no row ${want} in "${open.comp}" (project ${status.projectId ?? "?"}), and no record of where it was: \`--near <comp time>\` names the spot, \`descript problems\` lists the rows`);
      process.exit(1);
    }
    if (was) console.log(`${want} was: ${short(was)} at comp ${was.compTime != null ? formatTimeHundredths(was.compTime) : "?"} · ${was.message}`);
    for (const l of recheck(want, near, open.every, knownBefore(known?.[open.comp] ?? {}, want), was?.rule ?? r?.rule)) console.log(l);
    return;
  }
  if (!r) {
    console.error(want && want !== "next" ? `no row ${want} in "${open.comp}" (project ${status.projectId ?? "?"}): \`descript problems\` lists them` : `no open rows in "${open.comp}"`);
    process.exit(1);
  }
  if (verb === "resolve") {
    await resolve(r, open.comp, options);
    const after = await rows(comp, { all: true });
    const same = after.rows.find((x) => x.id === r.id);
    console.log(!same ? `after: ${r.id} is no longer a row; \`descript problems show ${r.id} --comp "${open.comp}"\` rechecks the spot` : same.resolved ? `after: ${r.id} is in the resolved log` : same.ignored ? `after: ${r.id} is ignored` : `after: ${r.id} is STILL an open row: ${same.message}`);
    return;
  }
  await show(r, open.comp, options.pad != null ? secondsOf("pad", options.pad) : 1.5);
  // the other open rows around it: a NEW one is what an earlier change here made
  if (r.compTime != null) {
    const near = recheck(r.id, r.compTime, open.every, knownOf(Object.entries(known?.[open.comp] ?? {})));
    console.log(`\nNear it (±3 s)`);
    for (const l of near) console.log(l.startsWith("  ") ? l : `  ${l}`);
  }
}

/** Where a remembered row's spot plays now: its clip edge if the clip is still there, else where it was. */
async function spotNow(comp: string, was: Seen): Promise<CompT | null> {
  if (was.tauId && was.edge) {
    const c = (await compClips(comp))?.clips.find((x) => x.tauId === was.tauId);
    if (c) return asComp(was.edge === "start" ? c.outStart : c.outEnd);
  }
  return was.compTime;
}

// ── fix ───────────────────────────────────────────────────────

/** Every open row whose own suggestion is one mechanical step, applied one save each (found again
 *  by id after each write: an earlier spread moves the spans after it, ids outlive it). */
async function fix(comp: string | undefined, filter: { rule?: string; tier?: string }, list: boolean): Promise<void> {
  const open = await rows(comp, filter);
  const plan = planFix(open.rows, CLI, await timeline(open.comp));
  console.log(`${open.rows.length} open row(s) in "${open.comp}"${filter.rule ? ` (${filter.rule})` : ""}: ${plan.apply.length} with a one-step fix, ${plan.skip.length} to read`);
  const byId = new Map(open.rows.map((r) => [r.id, r]));
  for (const a of plan.apply) console.log(`  ${list ? "would" : "will "}  ${a.id}  ${at(byId.get(a.id)!).padStart(9)}  ${a.flag.padEnd(20)} ${a.why}`);
  if (plan.skip.length > 20) console.log(`  ${plan.skip.length} rows to read: \`descript problems list\` (narrow with --rule / --tier)`);
  else for (const k of plan.skip) console.log(`  read   ${k.id}  ${at(byId.get(k.id)!).padStart(9)}  ${short(byId.get(k.id)!).padEnd(20)} ${k.why}`);
  if (plan.picks) console.log(`  ${plan.picks} of them \`fix\` used to spread by itself; it no longer picks who gives way: \`descript problems resolve <id> --spread <speaker>-first\``);
  if (list || !plan.apply.length) return;
  let done = 0;
  const stuck: string[] = [];
  for (const a of plan.apply) {
    const now = await rows(comp, filter);
    const r = now.rows.find((x) => x.id === a.id);
    const s = r && suggest(r, CLI);
    if (!r) { console.log(`${a.id}: no longer open (an earlier fix took it), skipped`); continue; }
    if (!s || s.flag !== a.flag) { console.log(`${a.id}: its option changed after an earlier fix (${s?.flag ?? "none now"}), skipped: show it`); continue; }
    try {
      console.log(`${a.id}: ${a.flag}`);
      await resolve(r, now.comp, flagOptions(a.flag));
      done++;
      // a move too small to clear the sound leaves the same problem at the same edge under a new id
      const same = stillThere(r.rule, r.compTime ?? null, (await rows(comp, filter)).rows, r.id);
      if (same) {
        stuck.push(same.id);
        console.log(`${a.id}: NOT cleared: ${same.id} is the same problem at this spot now: ${saidOf(same)}`);
      }
    } catch (e) {
      console.log(`${a.id}: NOT done: ${(e as Error).message}`);
    }
    forgetClips();
  }
  const after = await rows(comp, filter);
  const still = [...plan.apply.filter((a) => after.rows.some((x) => x.id === a.id)).map((a) => a.id), ...stuck.filter((id) => after.rows.some((x) => x.id === id))];
  console.log(`fix: ${done} applied, one save each, ${done - stuck.length} cleared; ${after.rows.length} row(s) open now${still.length ? `; still to read: ${still.join(" ")} (show them)` : ""}`);
  if (!done) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error((e as Error).message);
    process.exit(2);
  });
}
