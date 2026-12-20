#!/usr/bin/env tsx
/**
 * problems.ts — the editor's Problems panel from the command line, one row at a time.
 *
 *   descript problems [list] [--comp <name>] [--rule crosstalk] [--tier fix|check|info] [--all]
 *   descript problems next   [--comp <name>] [--rule crosstalk]
 *   descript problems show <id|next> [--comp <name>] [--pad <seconds>]
 *   descript problems show --at <sequence time> [--span <seconds>]      any spot, row or not
 *   descript problems spread --at <sequence time> --first <speaker> [--span <seconds>]   a spread no row offers
 *   descript problems resolve <id> --spread <speaker>-first | --mute <speaker> | --ignore  [--comp <name>]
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
 * marked), then what can be done about it and what each choice costs.
 *
 * An id is five hex characters from the rule and where the row sits on its own track, so it
 * outlives a spread made earlier in the episode. `next` is the first open row.
 */
import crypto from "node:crypto";
import { parseArgs } from "./shared.js";
import { formatTime } from "../lib/utils.js";

const BASE = (process.env.FST_URL ?? `http://127.0.0.1:${process.env.FST_PORT ?? "8772"}`).replace(/\/$/, "");

interface Span { speaker: string; s0: number; s1: number; seq?: [number, number] }
interface Offer { first: string; second: string; d: number }
interface Row {
  rule: string; severity?: string; message: string; tier?: string; ignored?: boolean; resolved?: boolean;
  compTime?: number | null; compTimeEnd?: number | null; srcStart?: number; srcEnd?: number; spanClock?: string;
  speaker?: string; text?: string; mutes?: Span[]; spreads?: Offer[]; turn?: string; turnSub?: string; turnFirst?: string;
  overlap?: number; gap?: number; run?: [number, number];
}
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
async function post<T>(path: string, body: unknown): Promise<T> {
  const r = await fetch(BASE + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${path}: ${r.status} ${text.slice(0, 400)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

const RULES: Record<string, string> = { crosstalk: "tau-crosstalk", filler: "tau-filler", continuer: "tau-continuer", silence: "tau-silence", "loud-cut": "tau-energy-cut", seam: "tau-suspect-seam" };
const ruleName = (r: string | undefined) => (r ? (RULES[r] ?? r) : undefined);
const short = (rule: string) => Object.entries(RULES).find(([, v]) => v === rule)?.[0] ?? rule;

/** Where the row sits on its own track when it says so (that does not move when an earlier
 *  spread lengthens the sequence), else its span on the rule's clock. */
function rowId(r: Row): string {
  const m = r.mutes?.[0];
  const at = m ? `${m.speaker}:${m.s0.toFixed(2)}` : `${r.spanClock ?? ""}:${(r.srcStart ?? r.compTime ?? 0).toFixed(2)}:${(r.srcEnd ?? 0).toFixed(2)}`;
  return crypto.createHash("sha1").update(`${r.rule}|${at}|${r.speaker ?? ""}`).digest("hex").slice(0, 5);
}

async function rows(comp: string | undefined, opts: { rule?: string; tier?: string; all?: boolean }): Promise<{ comp: string; rows: (Row & { id: string })[] }> {
  const q = comp ? `?comp=${encodeURIComponent(comp)}` : "";
  const d = await get<{ comp: string; issues: Row[] }>(`/lint${q}`);
  const rule = ruleName(opts.rule);
  const list = d.issues
    .filter((r) => (opts.all || (!r.resolved && !r.ignored)) && (!rule || r.rule === rule) && (!opts.tier || (r.tier ?? "check") === opts.tier))
    .map((r) => ({ ...r, id: rowId(r) }))
    .sort((a, b) => (a.compTime ?? a.srcStart ?? 0) - (b.compTime ?? b.srcStart ?? 0));
  // the same stretch of tape played twice in a composition is two rows with one identity: number the later ones
  const seen = new Map<string, number>();
  for (const r of list) {
    const n = (seen.get(r.id) ?? 0) + 1;
    seen.set(r.id, n);
    if (n > 1) r.id = `${r.id}-${n}`;
  }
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

async function show(r: Row & { id: string }, comp: string, pad: number): Promise<void> {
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
  if (r.rule === "spot") console.log(`sequence ${formatTime(r.srcStart)} to ${formatTime(r.srcEnd)} (the marked span is the stretch asked for, not a finding)`);
  else {
    console.log(`${short(r.rule)} ${r.id} · "${comp}" at ${at(r)} (sequence ${formatTime(r.srcStart)}) · ${(r.srcEnd - r.srcStart).toFixed(2)} s both voiced${turn ? ` · ${turn}` : ""}`);
    console.log(`  ${r.message.replace(/^\d+:\d+(:\d+)?: /, "")}`);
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
  console.log(head("  span") + mark.join("").trimEnd());
  for (const t of tracks) {
    console.log(head(`  ${t.name} words`) + wordRow(t.labels, s0, per, cols));
    console.log(head(`  ${"".padEnd(t.name.length)} level`) + t.level.map(block).join(""));
    console.log(head(`  ${"".padEnd(t.name.length)} tiler`) + kindRow(t.labels, s0, per, cols));
  }

  // numbers inside the overlap
  console.log(`\nIn the marked span`);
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
  const offers = r.spreads ?? [];
  for (const o of offers) {
    const logical = r.turnFirst && o.first === r.turnFirst;
    console.log(`  --spread ${o.first}-first   +${o.d.toFixed(1)} s   ${o.second}'s phrase moves after ${o.first}'s${logical ? "   ← turn order" : ""}`);
  }
  if (!offers.length) console.log(`  (no spread on offer: no phrase edge to move from)`);
  for (const m of r.mutes ?? []) console.log(`  --mute ${m.speaker}           0 s      silences ${m.speaker} for ${(m.s1 - m.s0).toFixed(2)} s on their own track`);
  console.log(`  --ignore                       leave it as recorded and drop it from the list`);
  console.log(`\nresolve: descript problems resolve ${r.id} <option> --comp "${comp}"`);
}

// ── resolve ───────────────────────────────────────────────────

async function resolve(r: Row & { id: string }, comp: string, options: Record<string, string>): Promise<void> {
  if (r.srcStart == null || r.srcEnd == null) throw new Error("this row has no span to act on");
  if ("ignore" in options) {
    const rep = await post<{ ignored: number }>("/ignore", { rule: r.rule, s0: r.srcStart, s1: r.srcEnd, speaker: r.speaker, run: r.run, text: r.text, comp });
    console.log(`ignored ${r.id} (${rep.ignored} ignored in all)`);
    return;
  }
  if (options.spread) {
    const first = options.spread.replace(/-first$/, "");
    const o = (r.spreads ?? []).find((x) => x.first === first);
    if (!o) throw new Error(`no spread with ${first} first on this row (offers: ${(r.spreads ?? []).map((x) => `${x.first}-first`).join(", ") || "none"})`);
    await post("/edit/spread", { first: o.first, second: o.second, s0: r.srcStart, s1: r.srcEnd, overlap: r.overlap, gap: r.gap, comp });
    console.log(`spread ${r.id}: ${o.first} first, ${o.second} +${o.d.toFixed(1)} s`);
    return;
  }
  if (options.mute) {
    const m = (r.mutes ?? []).find((x) => x.speaker === options.mute);
    if (!m) throw new Error(`no mute for ${options.mute} on this row (speakers: ${(r.mutes ?? []).map((x) => x.speaker).join(", ") || "none"})`);
    await post("/edit/redact", { speaker: m.speaker, s0: m.s0, s1: m.s1, comp });
    console.log(`muted ${m.speaker} for ${(m.s1 - m.s0).toFixed(2)} s (${r.id})`);
    return;
  }
  throw new Error("give one of --spread <speaker>-first, --mute <speaker>, --ignore");
}

async function main(): Promise<void> {
  const { positional, options } = parseArgs(process.argv.slice(2), ["comp", "rule", "tier", "pad", "spread", "mute", "at", "span", "first"]);
  const verb = ["list", "next", "show", "resolve", "spread"].includes(positional[0]) ? positional.shift()! : "list";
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
