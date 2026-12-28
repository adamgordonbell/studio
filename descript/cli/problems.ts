#!/usr/bin/env tsx
/**
 * problems.ts — the editor's Problems panel from the command line, one row at a time.
 *
 *   descript problems list --tier fix --comp <name>        start here: what the panel lists first
 *   descript problems [list] --comp <name> [--rule crosstalk|continuer|cut-sound|seam|run-on|tight-seam|gap|filler|silence] [--tier fix|check|info] [--all]
 *   descript problems list --rule filler --dense --comp <name>       where each speaker's fillers are thickest, and which to take out
 *   descript problems list --rule filler --mutes --comp <name>       the fillers with real quiet around them: um and uh as one command, like and right to read
 *   descript problems next   --comp <name> [--rule crosstalk]
 *   descript problems show <id|next> --comp <name> [--pad <seconds>] [--near <comp time>]
 *   descript problems show --at <sequence time> [--span <seconds>] [--comp <name>]      any spot, row or not
 *   descript problems review --comp <name> [--rule <r>] [--tier <t>] [--out <file.md>]   every open row's view + a suggested option, as one sheet
 *   descript problems resolve <id> [<id> …] --spread <speaker>-first | --mute [<speaker>] | --move-edge | --close-seam | --trim | --cut | --ignore | --unignore  --comp <name> --project <id>
 *   descript problems resolve <id> --edge-to <seq time|+s|-s|seam> | --edge-to-word "<words>" [--before|--after] [--word-at <seq time>]  --comp <name> --project <id>
 *   descript problems fix [--rule cut-sound] --comp <name> --project <id> | --list
 *
 * `resolve` and `fix` write, so they need `--project <id>`, the project meant: the server has one loaded,
 * `descript open` says which, and one that names another is refused there. The rest only read: `--project` is
 * checked the same way when given, and without it the first line says which project was read.
 *
 * A client of the running FST server (`fst-serve`, $FST_URL or http://127.0.0.1:8772): the rows
 * are the server's own `/lint` answer for the composition, so they are the panel's rows with its
 * tiers, ignores and resolved log, and `resolve` posts to the routes the panel's buttons use
 * (`/edit/trim`, `/edit/spread`, `/edit/redact`, `/ignore`). Every write lands in History like any
 * other and is undone the same way; the open tab follows it.
 *
 * `--comp` is the composition to look through. Before a draft exists, name the sequence's own
 * full-length composition. Only a spot (`show --at`) can do without it: it is a place in the sequence.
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
 * A cut listed for more than one reason (a sound at the edge, no breath, a tight turn: lib/fst/cut-rows.ts)
 * is one row with an id for each. Either id shows it; `--move-edge` makes that finding's own move when it
 * has one, `--ignore` dismisses the row, and `fix` leaves it alone when its findings point at different moves.
 *
 * An id is five hex characters from the rule and where the row sits on its own track, so it
 * outlives a spread made earlier in the episode. `next` is the first open row.
 *
 * A filler is taken out with `--mute` (no speaker to name: it is its own speaker's): the word goes silent on
 * their track and its time stays, so the pause around it is a natural one and `--rule silence … --trim` shortens
 * it where it is too long. `--cut` takes the time out as well, from this composition only.
 *
 * `list --rule filler --dense` counts um, uh, like and right within 10 s of each one, speaker by speaker, and prints the
 * stretches far over that speaker's normal, worst first, in context (cli/filler-dense.ts). The fillers it marks are
 * suggestions to read; the command under them mutes the ums and uhs. It changes nothing itself.
 * `list --rule filler --mutes` is all of them that are free to mute (lib/filler-mutes.ts).
 *
 * A filler is muted from the quiet before it to the quiet after it. Of several ids, one with no quiet beside it is left
 * out and named, and so is one whose mute would take any other word; alone, one with no quiet is muted with a warning.
 *
 * Several ids take one option. Trims, and mutes of fillers, are one write: one save, one line in History, a row in it for
 * each. An edge move, a cut, another mute or a cut's spread is made for all of them as one batch: saved together, one
 * relint after the last, and each row its own run in History.
 *
 * Before `--cut` is made, the joins it would leave on a sound are listed, by the same check that makes the
 * cut-sound rows. It is a warning: the cuts are made all the same. With `--list` nothing is written.
 *
 * `resolve` and `fix` end in a receipt (lib/receipt.ts, cli/acting.ts): each row asked for, fixed or not
 * fixed (and as which row it is still there); the NEW rows the change made; what is heard differently;
 * what is to be carried into the episode's files; the command that undoes it. `--json` prints that as one
 * value (`fix --list` too: the commands it would run). `list --json` is the rows: `state` says which are open,
 * resolved or ignored (without `--all`, only open ones), `also` holds the other findings at the same cut. `--if-head <head>` (the `after` of the last receipt)
 * refuses when the project has moved since. An ignore is no edit: `--unignore` takes it back.
 * Exit codes: cli/exit.ts (3: some of the rows were done and some not).
 */
import { episodeOf } from "./open-episode.js";
import { advice, EPISODE } from "../lib/command-line.js";
import { pieceIn } from "../lib/fst/layout.js";
import { srcOf } from "../lib/coordinate-clock.js";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { asJson, commandFlags, type Options } from "./flags.js";
import { asComp, asSeq, refAsSeq, asTrack, type TrackT } from "../lib/clock-types.js";
import { seqSpan, type SeqSpan } from "../lib/lint/finding-span.js";
import type { FindingRow } from "../lib/fst/routes.js";
import { formatTime, formatTimeHundredths, formatTimeTenths, parseTime } from "../lib/utils.js";
import { isGoneRule, isRuleName, ruleAsked, RULE_NAMES, storedCategory } from "../lib/lint/rule-names.js";
import type { WriteName } from "../lib/fst/write-request.js";
import { ignoreBody, onSpedClip, rowCommand } from "../lib/fst/row-command.js";
import type { RowActionSpec } from "../lib/fst/row-offer.js";
import { CLI } from "../lib/fst/row-policy.js";
import { headed, joinCuts, movesCompete, movesOf, reasons } from "../lib/fst/cut-rows.js";
import { edgesAfterSpread, ownEdgeAfterSpread, plainWord, type EdgeTrim, type TrackWords } from "../lib/fst/spread-follow.js";
import { SPED_WHY, type ClipLike } from "../lib/fst/sped-clips.js";
import { loadCompSegments } from "../lib/fst/derive-segments.js";
import { requireComposition } from "../lib/pick-comp.js";
import { clipName } from "../lib/clip-name.js";
import { get, post, inBatch, forgetClips, compClips, clipAround, editorLine, inComp, onProject, theProject, trackLabels, trackLevel, trackNames, headAsked, type Clip } from "./fst-client.js";
import { keepingStdout } from "./say-receipt.js";
import { acting, planned, RECEIPT_FLAGS, type Did } from "./acting.js";
import { mutesLines, mutesOf } from "../lib/filler-mutes.js";
import { joinedOn, whyNotTogether } from "../lib/filler-quiet.js";
import { muteTogether, type TrackSaid } from "../lib/mute-together.js";
import { thickLines, thickReport } from "./filler-dense.js";
import { idsIn } from "./ids-file.js";
import { heardIn } from "../lib/plays.js";
import { trackMeta } from "../lib/audio/resolve-energy.js";
import { newRoughJoins } from "./rough-joins.js";
import { HURRIED, hurriedCuts } from "../lib/lint/rough-joins.js";
import { buildFstEdits } from "../lib/fst/edits.js";
import { readCut, refused } from "../lib/fst/read-body.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { runMain } from "./exit.js";
import { edgeToOf, make, moveEdge, muteSpan, secondsOf } from "./fst-ops.js";
import { knownRows, listRows, rowAt, spotNow } from "./problem-rows.js";
import { Refused } from "../lib/refused.js";
import { cleanPoints, clipSpeaker, plain, SENTENCE_END, wordsOf, type Lbl } from "../lib/edit-points.js";
import { movesIn } from "../lib/offer.js";
import { suggest, planFix, whyNone, noRow, muteFlag, spreadFlag, rowEdge, recheck, saidOf, knownBefore, knownOf, type IdRow } from "../lib/problem-loop.js";
import { mustGet } from "../lib/maps.js";

/** A cut face to draw on the timeline: where the clip's edge is in sequence time and which side plays. */
interface Face { t: number; edge: "start" | "end"; me: Clip; prev?: Clip; next?: Clip }
type Label = Lbl;

const RULES: Record<string, string> = { filler: "tau-filler", silence: "tau-silence", "cut-sound": "tau-cut-sound", seam: "tau-suspect-seam", "run-on": "tau-run-on", "tight-seam": "tau-tight-seam", gap: "tau-suspect-gap", hole: "tau-room-hole", noise: "tau-room-noise" };
/** `--rule`: a short name above, a rule's own name, or one kind of overlap (`tau-crosstalk` is both).
 *  `silence` is every stretch with no words, and `gap` those of them with sound. */
function ruleOf(name: string): { rule: string; also?: string; category?: string } {
  if (name === "silence") return { rule: "tau-silence", also: "tau-suspect-gap" }; // a stretch with no words, silent or not
  if (name === "crosstalk" || name === "continuer") return { rule: "tau-crosstalk", category: name };
  const rule = Object.hasOwn(RULES, name) ? RULES[name] : name;
  if (!isRuleName(rule) || isGoneRule(rule)) throw new Error(`--rule: no rule "${name}". Short names: ${[...Object.keys(RULES), "crosstalk", "continuer"].join(", ")}; or a rule's own: ${RULE_NAMES.join(", ")}`);
  return ruleAsked(rule);
}
const TIERS: readonly string[] = ["fix", "check", "info"];
const short = (r: { rule: string; category?: string }) => (ruleAsked(r.rule).rule === "tau-crosstalk" ? (storedCategory(r) ?? r.rule) : (Object.entries(RULES).find(([, v]) => v === r.rule)?.[0] ?? r.rule));

/** Is the finding one `--rule` asks for? */
function ofRule(name: string | undefined): (r: FindingRow) => boolean {
  const asked = name ? ruleOf(name) : undefined;
  return (r) => !asked || ((r.rule === asked.rule || r.rule === asked.also) && (!asked.category || r.category === asked.category));
}
/** `every`: each finding. `rows`: the list, where the findings at one cut are one row (lib/fst/cut-rows.ts);
 *  a row is listed when any of its findings is asked for. */
async function rows(comp: string, opts: { rule?: string; tier?: string; all?: boolean }): Promise<{ comp: string; rows: IdRow[]; every: IdRow[]; notRun: string[] }> {
  const listed = await listRows(comp);
  const asked = opts.rule ? ruleOf(opts.rule) : undefined, meant = ofRule(opts.rule);
  const list = joinCuts(listed.every).filter((r) => (opts.all || (!r.resolved && !r.ignored)) && reasons(r).some(meant) && (!opts.tier || (r.tier ?? "check") === opts.tier));
  return { ...listed, rows: list, notRun: listed.notRun.filter((l) => !asked || [asked.rule, asked.also].some((n) => l.includes(` ${n}: `))) };
}
/** The row that has this finding, with it at the head: a cut listed for two reasons answers to either id. */
const byIdIn = (list: readonly IdRow[], id: string): IdRow | undefined => {
  const row = list.find((r) => reasons(r).some((x) => x.id === id));
  return row && headed(row, (x) => x.id === id);
};


/** A row of `list --json`: what the text line says, then the finding as the server gives it, with the offers it has.
 *  `also`: the other findings at the same cut. `state`: open, resolved or ignored. */
const asListed = (r: IdRow) => {
  const of = (x: IdRow) => ({ ...x, kind: short(x), said: saidOf(x) });
  return { ...of(r), tier: r.tier ?? "check", time: rowAt(r), state: r.resolved ? "resolved" : r.ignored ? "ignored" : "open", also: reasons(r).slice(1).map(of) };
};

function printList(comp: string, list: IdRow[], notRun: readonly string[]): void {
  console.log(`${list.length} row(s) in "${comp}"`);
  for (const r of list) {
    const state = r.resolved ? " (resolved)" : r.ignored ? " (ignored)" : "";
    console.log(`  ${r.id}  ${rowAt(r).padStart(9)}  ${short(r).padEnd(10)} ${(r.tier ?? "check").padEnd(5)} ${saidOf(r)}${state}`);
    for (const a of reasons(r).slice(1)) console.log(`    and ${a.id}  ${short(a)}: ${saidOf(a)}`);
  }
  for (const l of notRun) console.log(`  ${l}`); // no row of theirs is not "clean"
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

async function trackData(comp: string, s0: number, s1: number, cols: number): Promise<{ name: string; labels: Label[]; level: number[] }[]> {
  const out: { name: string; labels: Label[]; level: number[] }[] = [];
  for (let k = 0; k < 8; k++) {
    const l = await get<{ name: string | null; labels: Label[] }>(`/labels?track=${k}&s0=${s0}&s1=${s1}${inComp(comp)}`);
    if (!l.name) break;
    const p = await get<[number, number][]>(`/peaks?track=${k}&s0=${s0}&s1=${s1}&n=${cols}&mode=rms${inComp(comp)}`);
    out.push({ name: l.name, labels: l.labels, level: p.map(([, hi]) => hi) });
  }
  return out;
}

/** The words of a track laid on the axis at the column each starts in. A word that would run
 *  into the next keeps what fits; one with no room at all shows as "·". */
function wordRow(labels: Label[], s0: number, per: number, cols: number): string {
  const row = Array<string>(cols).fill(" ");
  const words = wordsOf(labels);
  let free = 0;
  for (let i = 0; i < words.length; i++) {
    const c = Math.max(free, Math.round((words[i].start - s0) / per));
    if (c >= cols || c < 0) continue;
    const nextC = i + 1 < words.length ? Math.max(c + 1, Math.round((words[i + 1].start - s0) / per)) : cols;
    const room = Math.max(1, Math.min(cols, nextC) - c - 1);
    const { w } = words[i];
    const text = w.length <= room ? w : room >= 2 ? w.slice(0, room - 1) + "…" : "·";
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
  console.log(`  ${tag.padEnd(9)} ${clipName(c.tauId)}  comp ${formatTimeHundredths(c.outStart)}–${formatTimeHundredths(c.outEnd)}  seq ${formatTimeHundredths(c.sourceStart)}–${formatTimeHundredths(c.sourceEnd)}  “${t.length > 150 ? `${t.slice(0, 70)} … ${t.slice(-70)}` : t}”`);
};
async function wordsAround(comp: string, s0: number, s1: number): Promise<TrackWords> {
  return (await trackLabels(comp, s0, s1)).map((t) => ({ name: t.name, words: t.labels.filter((x) => x.kind === "word" && x.w).map((x) => ({ w: plainWord(x.w ?? ""), start: x.start, end: x.end })) }));
}
/** After a spread: put back the clip edges it left on the wrong audio (lib/fst/spread-follow.ts), by
 *  CLI.afterSpread the cut's own clip or every clip in the turn. An edge left where the spread put it
 *  is printed with the command that moves it. */
async function followSpread(comp: string, before: Clip[], tracks: TrackWords, plan: { second: string; pFirst: number; pSecond: number; d: number }, own: { tauId: string; edge: "start" | "end" } | null): Promise<void> {
  const trim = (t: EdgeTrim) => make("trim", { tauId: t.tauId, edge: t.edge, toSrcTime: t.toSrcTime, comp }, `the spread is in, but moving a clip's ${t.edge} was`);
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
      console.log(`  NOT moved (only the row's own clip follows a spread now): ${e.said}\n      ${editorLine("edge", { flags: { comp, clip: clipName(e.clip.tauId), edge, to: `${by > 0 ? "+" : "-"}${Math.abs(by).toFixed(2)}` } })}`);
    }
  }
  if (!edges.length) console.log(own ? "  no other clip had an edge in the turn" : "  no clip had an edge in the turn");
}
const clip60 = (t: string) => (t.length > 60 ? `${t.slice(0, 28)} … ${t.slice(-28)}` : t);

/** A cut through a sound: the clip's edge in the composition, then both tracks around
 *  that edge in sequence time with the playing side marked. */
async function showCut(r: IdRow, comp: string, pad: number): Promise<void> {
  const edge = r.cutEdge;
  const around = r.tauId ? await clipAround(comp, r.tauId) : undefined;
  if (!around || !r.spanSeq || !edge) {
    console.log(`${r.id} · ${rowAt(r)} · ${short(r)} · ${saidOf(r)}`);
    console.log("(the clip this row names is not in the composition any more: list again)");
    return;
  }
  const { me, prev, next } = around;
  const t = edge === "start" ? me.sourceStart : me.sourceEnd;
  console.log(`cut through a sound ${r.id} · "${comp}" at ${rowAt(r)} · the ${edge} of clip ${clipName(me.tauId)} (${around.n} of ${around.of}; comp ${formatTimeHundredths(edge === "start" ? me.outStart : me.outEnd)}, sequence ${formatTimeHundredths(t)})`);
  console.log(`  ${saidOf(r)}`);
  console.log(`\nIn the composition`);
  const other = edge === "start" ? prev : next;
  if (edge === "start") { clipLine(prev, "before"); clipLine(me, "THIS ▶"); } else { clipLine(me, "THIS ◀"); clipLine(next, "after"); }
  if (other) {
    const jump = edge === "start" ? me.sourceStart - other.sourceEnd : other.sourceStart - me.sourceEnd;
    console.log(`  across the cut the sequence ${Math.abs(jump) < 0.005 ? "is continuous (a split, nothing removed)" : jump > 0 ? `skips ${jump.toFixed(2)} s` : `jumps back ${(-jump).toFixed(2)} s`}`);
  }
  await show({ ...r, ...seqSpan(...r.spanSeq) }, comp, pad, { t, edge, me, prev, next });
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

/** A stretch of the sequence someone asked to see: no finding, only a place. */
type Spot = { id: string; rule: "spot"; message: string } & SeqSpan & { [K in Exclude<keyof FindingRow, "rule" | "message" | keyof SeqSpan>]?: undefined };

async function show(r: IdRow | Spot, comp: string, pad: number, face?: Face): Promise<void> {
  if (r.rule === "tau-cut-sound" && !face) return showCut(r, comp, pad);
  if (r.spanClock !== "seq" && r.spanSeq) r = { ...r, ...seqSpan(...r.spanSeq) }; // a span on a track's own clock, with its sequence twin
  let inClip: Awaited<ReturnType<typeof clipAround>>;
  if (r.spanClock !== "seq" && r.tauId && r.compTime != null) {
    // a stretch of composition time inside one clip (a suspect gap): the same stretch of the sequence
    inClip = await clipAround(comp, r.tauId);
    if (inClip) {
      const { me } = inClip;
      const q = (ct: number) => refAsSeq(srcOf(pieceIn(me), asComp(ct)));
      r = { ...r, ...seqSpan(q(r.compTime), q(r.compTimeEnd ?? r.compTime + 1)) };
    }
  }
  if (r.spanClock !== "seq") {
    console.log(`${r.id} · ${rowAt(r)} · ${short(r)} · ${saidOf(r)}`);
    console.log("(no two-track view for this kind of row yet)");
    return;
  }
  const { srcStart, srcEnd } = r;
  const s0 = Math.max(0, srcStart - pad), s1 = srcEnd + pad;
  const per = (s1 - s0) / 110 <= 0.05 ? 0.05 : (s1 - s0) / 110 <= 0.1 ? 0.1 : 0.2;
  const cols = Math.ceil((s1 - s0) / per);
  const tracks = await trackData(comp, s0, s0 + cols * per, cols);
  const turn = r.turn ? `${r.turn}${r.turnSub ? `: ${r.turnSub}` : ""}` : "";
  /** a seam row's two clips (the end of one, the start of the next) */
  let seam: [Clip, Clip] | undefined;
  if (face) {
    /* showCut printed the heading */
  } else if (r.rule === "spot") console.log(`sequence ${formatTime(r.srcStart)} to ${formatTime(r.srcEnd)} (the marked span is the stretch asked for, not a finding)`);
  else {
    const what: Record<string, string> = { "tau-crosstalk": "both voiced", "tau-suspect-seam": "removed between two clips (the marked span is what was cut)", "tau-run-on": "removed between two sentences (the marked span is what was cut)", "tau-tight-seam": "around the seam", "tau-suspect-gap": "plays with no words in the transcript", "tau-silence": "silence", "tau-room-hole": "where the room stops", "tau-room-noise": "steady noise", "tau-filler": "filler" };
    console.log(`${short(r)} ${r.id} · "${comp}" at ${rowAt(r)} (sequence ${formatTime(r.srcStart)}) · ${(r.srcEnd - r.srcStart).toFixed(2)} s ${what[r.rule] ?? ""}${turn ? ` · ${turn}` : ""}`);
    console.log(`  ${saidOf(r)}`);
    // where it sits in the composition: the clip it is in, or the two clips a seam joins
    const cc = await compClips(comp);
    if (cc && r.rule !== "tau-crosstalk") {
      const { clips } = cc;
      const a = clips.findIndex((c) => Math.abs(c.sourceEnd - srcStart) < 0.01), b = clips.findIndex((c) => Math.abs(c.sourceStart - srcEnd) < 0.01);
      console.log(`\nIn the composition`);
      if (a >= 0 && b === a + 1) { clipLine(clips[a], "ends ◀"); clipLine(clips[b], "starts ▶"); seam = [clips[a], clips[b]]; }
      else {
        const { compTime } = r;
        const me = inClip?.me ?? (compTime != null ? clips.find((c) => c.outStart <= compTime + 0.02 && compTime < c.outEnd) : undefined);
        const i = me ? clips.indexOf(me) : -1;
        if (me && i > 0 && compTime != null && Math.abs(me.outStart - compTime) < 0.05) clipLine(clips[i - 1], "before");
        clipLine(me, "in clip");
      }
    }
  }

  // the transcript around it: each track's tiler words in a wider window, in time order, by speaker
  // run; the edge (a cut row) marked ✂
  const wide = face ? 12 : 6;
  const ctx: { t: number; who: string; w: string }[] = [];
  const wideTracks = await trackLabels(comp, r.srcStart - wide, r.srcEnd + wide);
  for (const tr of wideTracks) for (const x of tr.labels) if (x.kind === "word" && x.w) ctx.push({ t: x.start, who: tr.name, w: x.w });
  ctx.sort((a, b) => a.t - b.t);
  console.log(`\nContext (both tracks' words in time order; ${face ? "✂ = the edge, " : ""}* = inside the marked span)`);
  let line = "", who = "", cutMarked = !face;
  const flush = () => { if (line) console.log(`  ${who.padEnd(6)} ${line.trim()}`); line = ""; };
  for (const c of ctx) {
    if (c.who !== who) { flush(); who = c.who; }
    if (face && !cutMarked && c.t >= face.t) { line += " ✂"; cutMarked = true; }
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
    const ws = t.labels.filter((l) => l.kind === "word" && l.w && l.start < srcEnd && l.end > srcStart).map((l) => l.w);
    const pause = t.labels.filter((l) => l.kind === "silence" && l.end - l.start >= 0.25).map((l) => `${formatTime(l.start)} (${(l.end - l.start).toFixed(2)} s)`);
    const inSpan = t.labels.filter((l) => l.kind !== "word" && l.start < srcEnd && l.end > srcStart).map((l) => `${l.kind} ${(Math.min(l.end, srcEnd) - Math.max(l.start, srcStart)).toFixed(2)} s`);
    console.log(`  ${t.name.padEnd(6)} ${dbOf(rms).padStart(7)}  ${ws.length} word(s)${ws.length ? `: ${ws.join(" ")}` : ""}${inSpan.length ? `   tiler: ${inSpan.join(", ")}` : ""}${pause.length ? `   pauses in view: ${pause.slice(0, 4).join(", ")}` : ""}`);
  }

  if (r.rule === "spot") return;
  const resolveCmd = (flag: string, id = r.id) => editorLine("problems", { more: ["resolve", id], typed: flag, flags: { comp } });
  if (face) {
    const { me, edge } = face;
    const edgeCmd = (typed: string) => editorLine("edge", { typed: `--clip ${clipName(me.tauId)} --edge ${edge} ${typed}`, flags: { comp } });
    console.log(`\nWord tiles at the edge (the tiler's, sequence time; ‖pause‖; ✂ the edge at ${formatTimeHundredths(face.t)})`);
    for (const t of wideTracks) console.log(`  ${t.name.padEnd(6)} ${tileLine(t.labels, face.t, 2)}`);

    console.log(`\nOptions (each with the command that does it)`);
    for (const m of r.mutes ?? []) opt(`mute ${m.speaker}: silences ${(m.s1 - m.s0).toFixed(2)} s of ${m.speaker} on their own track (their sound at the cut), everywhere the sequence is used`, resolveCmd(muteFlag(m.speaker)));
    if (r.moveEdge) {
      const inward = movesIn(r.moveEdge);
      opt(`move the ${r.moveEdge.edge} ${r.moveEdge.why} (${inward ? "−" : "+"}${r.moveEdge.by.toFixed(2)} s): ${inward ? "that sliver of the removed sound no longer plays" : "the sound finishes, with that much more audio"}; no word gained or lost`, resolveCmd("--move-edge"));
    }
    if (r.seamGap != null) opt(`close the seam (+${r.seamGap.toFixed(2)} s): the ${edge} moves out onto its neighbour, the cut is gone and the removed ${r.seamWords ? `“${r.seamWords}” is said again` : "stretch plays again"}`, edgeCmd("--to seam"));
    if (r.spreadOut) opt(`spread ${r.spreadOut.first} first (+${r.spreadOut.d.toFixed(1)} s): ${r.spreadOut.second}'s sound moves after ${r.spreadOut.first}'s in the sequence, out of this cut; a clip edge in the turn follows its speaker`, resolveCmd(spreadFlag(r.spreadOut.first)));
    const across = wideTracks.map((t) => ({ name: t.name, n: t.labels.filter((l) => l.kind === "word" && l.start < face.t + 0.3 && l.end > face.t - 0.3).length }));
    if (!r.spreadOut && across.length === 2 && across.every((x) => x.n > 0))
      for (const x of across) opt(`spread by hand, ${x.name} first: both speakers have words within 0.3 s of the edge; the clip edge may need re-placing after`, editorLine("spread", { flags: { at: formatTimeHundredths(Math.max(0, face.t - 0.5)), first: x.name, span: "1", comp } }));

    // clean points a few words each way: the edge moved N words keeps or drops a phrase
    const cc = await compClips(comp);
    const own = clipSpeaker(me, edge, wideTracks);
    const ownT = wideTracks.find((t) => t.name === own);
    if (cc && ownT && cc.project.sequences.some((s) => s.mediaRef.id === me.sourceId)) {
      const R = 16;
      const near = await trackLabels(comp, face.t - R, face.t + R);
      const ownL = near.find((t) => t.name === own)?.labels ?? [];
      const level = await trackLevel(comp, ownT, face.t - R, face.t + R);
      const seqWords = cc.project.sequenceWordsById.get(me.sourceId) ?? [];
      const sentenceEnd = (l: Label) => {
        const sw = seqWords.find((w) => Math.abs(w.startTime - l.start) < 0.3 && plain(w.bare ?? "") === plain(l.w ?? ""));
        return !!sw && (SENTENCE_END.test(sw.formatted ?? "") || /\n/.test(sw.trailing ?? ""));
      };
      const nb = edge === "start" ? face.prev : face.next;
      const nbEdge = nb && nb.sourceId === me.sourceId ? (edge === "start" ? (nb.sourceEnd <= face.t + 1e-3 ? nb.sourceEnd : null) : nb.sourceStart >= face.t - 1e-3 ? nb.sourceStart : null) : null;
      const pts = cleanPoints({ own: ownL, others: near.filter((t) => t.name !== own).map((t) => t.labels), edge, x: face.t, clipFar: edge === "start" ? me.sourceEnd : me.sourceStart, nbEdge, level, sentenceEnd });
      if (pts.length) {
        console.log(`\n  Or move the edge to a clean point on ${own}'s track (the clip's words change: keep or drop the phrase if the composition still reads right; then ${advice("pull", episodeOf(theProject().id)?.dataToml ?? EPISODE, { flags: { composition: comp } })})`);
        for (const p of pts) {
          const where = p.at === "pause" ? `the ${p.pause.toFixed(2)} s pause` : `the dip (${(p.levelDb ?? 0).toFixed(0)} dB, ${(p.dipDb ?? 0).toFixed(0)} dB under the words)`;
          opt(`${p.kind === "extend" ? "keep +" : "drop −"}${p.words.length} “${clip60(p.words.join(" "))}” → into ${where} at seq ${formatTimeHundredths(p.to)}`, edgeCmd(p.toWord ?? `--to ${formatTimeHundredths(p.to)}`));
        }
      } else console.log(`\n  (no clean cut point on ${own}'s track out to the sentence ends either way)`);
    }
    for (const why of [...(r.refused?.move ?? []), ...(r.refused?.spread ? [`spread: ${r.refused.spread}`] : []), ...(r.refused?.mute ? [`mute: ${r.refused.mute}`] : [])]) console.log(`  refused: ${why}`);
    opt(`any other point: the new edge in sequence time, or a shift (+0.1 later, -0.1 earlier)`, edgeCmd("--to <seq time|+s|-s>"));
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
  if (!offers.length && (r.rule === "tau-crosstalk" || r.rule === "tau-tight-seam")) console.log(`  (no spread on offer: no phrase edge to move from; by hand: \`${editorLine("spread", { flags: { at: formatTimeHundredths(r.srcStart), first: "<speaker>", span: (r.srcEnd - r.srcStart).toFixed(1), comp } })}\`)`);
  if (r.rule === "tau-silence") opt(`trim (−${(r.savedS ?? 0).toFixed(2)} s): shortens this ${(r.durationS ?? 0).toFixed(2)} s pause (the marked span is what goes)`, resolveCmd("--trim"));
  if (r.rule === "tau-filler") opt(`mute (${whyNotTogether(r) ? `⚠ ${whyNotTogether(r)}: listen first` : `${joinedOn(r) ? "from its own edge, joined to the word before: listen to it after" : r.noQuiet ? "from the quiet before it to the dip before the next word" : "from quiet to quiet"}; nothing gets shorter`}): silences “${r.text ?? "the filler"}” on ${r.speaker ?? "its speaker"}'s own track, everywhere the sequence is used; the pause stays, and a silence trim shortens it where it is long`, resolveCmd("--mute"));
  if (r.rule === "tau-filler" && r.otherTalking && CLI.fillerUnderSpeech === "silence-only") console.log(`  (no cut: someone else is talking over it)`);
  else if (r.rule === "tau-filler" && r.category === "embedded") console.log(`  (no cut: it would land on a sound)`);
  else if (r.rule === "tau-filler") opt(`cut (−${(r.srcEnd - r.srcStart).toFixed(2)} s): removes “${r.text ?? "the filler"}” from this composition (${r.category ?? "?"}); the sequence keeps it`, resolveCmd("--cut"));
  if (seam) {
    const [e, s] = seam;
    const edgeOf = (c: Clip, edge: "start" | "end", to: string) => editorLine("edge", { flags: { comp, clip: clipName(c.tauId), edge, to } });
    opt(`move the end of the clip before the seam (in sequence time, or a shift)`, edgeOf(e, "end", "<seq time|+s|-s>"));
    opt(`move the start of the clip after it`, edgeOf(s, "start", "<seq time|+s|-s>"));
    if (e.sourceId === s.sourceId && s.sourceStart > e.sourceEnd && s.sourceStart - e.sourceEnd <= 1) opt(`close the seam: the removed ${(s.sourceStart - e.sourceEnd).toFixed(2)} s plays again`, edgeOf(e, "end", "seam"));
  }
  if (r.rule === "tau-suspect-gap") console.log(`  (no one-step fix: sound with no words: speech the transcript missed, a laugh, music, or a clip that runs on; \`${editorLine("problems", { more: ["show"], flags: { at: formatTime(r.srcStart), span: (r.srcEnd - r.srcStart).toFixed(1), comp } })}\` is the same view; \`${editorLine("cut", { flags: { comp, from: "<comp time>", to: "<comp time>" } })}\` removes a stretch)`);
  for (const m of r.mutes ?? []) opt(`mute ${m.speaker}: silences ${m.speaker} for ${(m.s1 - m.s0).toFixed(2)} s on their own track`, resolveCmd(muteFlag(m.speaker)));
  opt(`leave it as recorded and drop it from the list`, resolveCmd("--ignore"));
}

/** The other findings at the row's cut, and the edge move each offers. */
function alsoHere(r: IdRow, comp: string): void {
  for (const a of reasons(r).slice(1)) {
    console.log(`\nAlso at this cut: ${a.id} ${short(a)}: ${saidOf(a)}`);
    if (movesOf(r).some((m) => m.of.id === a.id) && a.moveEdge) opt(`move the clip's ${a.moveEdge.edge} ${a.moveEdge.why} (${movesIn(a.moveEdge) ? "−" : "+"}${a.moveEdge.by.toFixed(2)} s)`, editorLine("problems", { more: ["resolve", a.id], typed: "--move-edge", flags: { comp } }));
    else console.log(`  \`${editorLine("problems", { more: ["show", a.id], flags: { comp } })}\` lists its options`);
  }
}

// ── review ────────────────────────────────────────────────────

/** Every open row of the filter as one markdown sheet: its view, the suggested option, a line for the verdict. */
async function review(comp: string, list: IdRow[], every: readonly IdRow[], filterText: string, pad: number): Promise<string> {
  const out: string[] = [`# Problems to review: ${filterText} in "${comp}"`, "", `${list.length} open row(s). For each: the view, a suggested option, and a verdict line. Apply with \`${editorLine("problems", { more: ["resolve", "<id>"], typed: "<option>", flags: { comp } })}\` (several ids at once too).`, ""];
  const log = console.log;
  let n = 0;
  for (const r of list) {
    const buf: string[] = [];
    console.log = (...a: unknown[]) => { buf.push(a.map(String).join(" ")); };
    try {
      await show(r, comp, pad);
      alsoHere(r, comp);
    } catch (e) {
      buf.push(`(view failed: ${(e as Error).message})`);
    } finally {
      console.log = log;
    }
    const sg = movesCompete(r) ? undefined : suggest(r, CLI);
    out.push(`## ${++n}. ${r.id} · ${rowAt(r)} · ${short(r)}`, "", "```", ...buf, "```", "", `Suggested: ${sg ? `\`${sg.flag}\` — ${sg.why}` : whyNone(r, CLI)}`, "", "Verdict:", "");
  }
  return out.join("\n");
}

// ── resolve ───────────────────────────────────────────────────

/** The finding of the row whose offer the flags name: the one asked about if it has it, else the other at
 *  the same cut that does. */
function offering(r: IdRow, options: Options<typeof FLAGS>): IdRow {
  const all = reasons(r);
  const has = "move-edge" in options ? (x: IdRow) => !!x.moveEdge
    : "close-seam" in options ? (x: IdRow) => x.seamGap != null
    : options.mute ? (x: IdRow) => !!x.mutes?.some((m) => m.speaker === options.mute)
    : options.spread ? (x: IdRow) => !!x.spreadOut || !!x.spreads?.length
    : () => true;
  return all.find(has) ?? r;
}

/** Does it, and says which of the row's findings it was done for. */
async function resolve(row: IdRow, comp: string, options: Options<typeof FLAGS>): Promise<IdRow[]> {
  if ("ignore" in options || "unignore" in options) {
    for (const r of reasons(row)) await resolveOne(r, comp, options);
    return reasons(row);
  }
  const r = offering(row, options);
  if (r.id !== row.id) console.log(`${row.id}: done as ${r.id}, the finding at this cut that offers it`);
  await resolveOne(r, comp, options);
  return [r];
}
async function resolveOne(r: IdRow, comp: string, options: Options<typeof FLAGS>): Promise<void> {
  if (options["edge-to"] || options["edge-to-word"]) {
    if (CLI.spedClip === "refuse" && onSpedClip(r, await timeline(comp))) throw new Refused(SPED_WHY);
    // the row's clip edge, anywhere: the generic edge move with the row's clip
    const e = rowEdge(r);
    if (!e) throw new Refused(`this row names no clip edge: use \`${editorLine("edge", { flags: { comp, at: "<comp time>", edge: "<start|end>", to: "<seq time|+s|-s>" } })}\``);
    await moveEdge({ comp, clip: e.tauId, edge: e.edge, ...edgeToOf(options["edge-to"], options["edge-to-word"], options) });
    return;
  }
  const path = "ignore" in options ? "/ignore" : "unignore" in options ? "/unignore" : undefined;
  if (path) {
    if (!!r.ignored === (path === "/ignore")) throw new Refused(`${r.id} is ${r.ignored ? "ignored already" : "not ignored"}`);
    const body = ignoreBody(r, CLI);
    if ("refused" in body) throw new Refused(body.why);
    const rep = await post<{ ignored: number }>(path, { ...body, comp, ...headAsked() });
    console.log(`${path === "/ignore" ? "ignored" : "no longer ignored:"} ${r.id} (${rep.ignored} ignored in all)`);
    return;
  }
  const action = askedAction(r, options);
  const { clips } = await compClips(comp);
  const cmd = rowCommand(r, action, await timeline(comp), comp, CLI);
  if ("refused" in cmd) {
    if (cmd.refused === "under-speech") throw new Refused(`${cmd.why}; --mute silences it on its speaker's own track instead`);
    if (!cmd.done) throw new Refused(cmd.why);
    console.log(cmd.why);
    return;
  }
  switch (cmd.write) {
    case "trim": {
      const { tauId, edge, toSrcTime } = cmd.body;
      if (r.moveEdge && action.kind === "move-edge") console.log(`${r.id}: the ${edge} ${r.moveEdge.why}`);
      await moveEdge({ comp, clip: tauId, edge, to: action.kind === "close-seam" ? "seam" : toSrcTime });
      return;
    }
    case "redact":
      if (r.rule === "tau-filler") await mayMute(r, comp, { speaker: cmd.body.track.name, t0: asTrack(cmd.body.s0), t1: asTrack(cmd.body.s1) });
      await muteSpan({ speaker: cmd.body.track.name, s0: cmd.body.s0, s1: cmd.body.s1, comp, clock: "track" });
      return;
    case "spread": {
      const { first, second, s0, s1 } = cmd.body;
      const tracks = await wordsAround(comp, s0 - 6, s1 + 6);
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

/** The words a track says, by its speaker's name. */
async function saidOn(comp: string): Promise<(speaker: string) => readonly TrackSaid[]> {
  const { project } = await compClips(comp);
  return (speaker) => project.tracks.flatMap((t, k) => (trackMeta(project, t, k)?.name === speaker ? t.formattedWords : []));
}
const takesMore = (words: readonly string[]): string => `a mute here would also take ${words.map((w) => `“${w}”`).join(", ")}`;
/** Before one filler is muted: a mute that takes another word is refused, and one with no quiet before it is warned of. */
async function mayMute(r: IdRow, comp: string, span: { speaker: string; t0: TrackT; t1: TrackT }): Promise<void> {
  const { not } = muteTogether(await saidOn(comp), [{ text: r.text, ...span }]);
  if (not.length > 0) throw new Refused(takesMore(not[0].takes));
  const why = whyNotTogether(r);
  if (why) console.log(`${r.id}: ⚠ ${why}: listen for a clipped edge`);
}

/** Several fillers muted as one write: one save, one relint, and a row in History for each. One that may not go unheard, or
 *  would take another word with the rest made, is left out (`not`). Gives back those done, with their rows. */
async function muteFillers(rows: readonly IdRow[], comp: string, options: Options<typeof FLAGS>, not: (id: string, why: string) => void): Promise<Map<string, string | undefined>> {
  const done = new Map<string, string | undefined>(), clips = await timeline(comp), names = await trackNames(comp);
  const wanted = rows.flatMap((r) => {
    try {
      const why = whyNotTogether(r);
      if (why) throw new Refused(`${why}: listen to it, and mute it by itself`);
      const cmd = rowCommand(r, askedAction(r, options), clips, comp, CLI);
      if ("refused" in cmd) throw new Refused(cmd.why);
      if (cmd.write !== "redact") throw new Refused("it is no mute");
      const { track, s0, s1 } = cmd.body;
      if (!names.includes(track.name)) throw new Refused(`no track of ${track.name}'s (tracks: ${names.join(", ")})`);
      return [{ id: r.id, text: r.text, speaker: track.name, track, t0: asTrack(s0), t1: asTrack(s1) }];
    } catch (e) {
      not(r.id, (e as Error).message);
      return [];
    }
  });
  const { go, not: more } = muteTogether(await saidOn(comp), wanted);
  for (const { mute, takes } of more) not(mute.id, takesMore(takes));
  if (go.length === 0) return done;
  const last = await make("silence-fillers", { comp, spans: go.map(({ track, t0, t1 }) => ({ track, s0: t0, s1: t1 })) }, "mute").catch((e: unknown) => {
    if (!(e instanceof Refused)) throw e;
    for (const m of go) not(m.id, e.message);
  });
  if (!last) return done;
  for (const [i, m] of go.entries()) {
    const { left, row } = last.fillers?.[i] ?? {};
    if (left !== undefined) { not(m.id, left); continue; }
    done.set(m.id, row);
    console.log(`${m.id}: muted ${m.speaker} for ${(m.t1 - m.t0).toFixed(2)} s (track ${formatTimeHundredths(m.t0)}–${formatTimeHundredths(m.t1)})`);
  }
  return done;
}

/** Several pauses shortened as one write, as `muteFillers` mutes. */
async function trimSilences(rows: readonly IdRow[], comp: string, options: Options<typeof FLAGS>, not: (id: string, why: string) => void): Promise<Map<string, string | undefined>> {
  const done = new Map<string, string | undefined>(), clips = await timeline(comp);
  const go = rows.flatMap((r) => {
    try {
      const cmd = rowCommand(r, askedAction(r, options), clips, comp, CLI);
      if ("refused" in cmd) throw new Refused(cmd.why);
      if (cmd.write !== "trim-silence") throw new Refused("it is no trim");
      const { s0, s1, run, raw } = cmd.body;
      return [{ id: r.id, ok: cmd.ok, gap: { s0, s1, run, raw } }];
    } catch (e) {
      not(r.id, (e as Error).message);
      return [];
    }
  });
  if (go.length === 0) return done;
  const last = await make("trim-silence", { comp, scope: "list", gaps: go.map((g) => g.gap) }, "trim-silence").catch((e: unknown) => {
    if (!(e instanceof Refused)) throw e;
    for (const g of go) not(g.id, e.message);
  });
  if (!last) return done;
  for (const [i, { id, ok }] of go.entries()) {
    const { left, row } = last.gaps?.[i] ?? {};
    if (left !== undefined) { not(id, left); continue; }
    done.set(id, row);
    console.log(`${id}: ${ok}`);
  }
  return done;
}

/** The composition as the planner reads it: its clips with the silences between them. */
async function timeline(comp: string): Promise<ClipLike[]> {
  const cc = await compClips(comp);
  return loadCompSegments(requireComposition(cc.project.compositions, cc.comp)).map((s) => (s.kind === "audio" ? { ...s, type: "kept" } : s.kind === "struck" ? { type: "struck" } : { type: "silence", outStart: s.outStart, outEnd: s.outEnd }));
}
/** The row's action the flags name, or an error that says why this row hasn't got it. */
function askedAction(r: FindingRow, options: Options<typeof FLAGS>): RowActionSpec {
  if ("move-edge" in options) return { kind: "move-edge" };
  if ("trim" in options) {
    if (r.rule !== "tau-silence") throw new Refused("--trim is for a silence row");
    return { kind: "trim-silence" };
  }
  if ("cut" in options) {
    if (r.rule !== "tau-filler") throw new Refused("--cut is for a filler row");
    return { kind: "remove-filler" };
  }
  if (options.spread) {
    const first = options.spread.replace(/-first$/, "");
    if (r.spreadOut) {
      if (first !== r.spreadOut.first) throw new Refused(`the spread here is ${r.spreadOut.first}-first`);
      return { kind: "spread-out" };
    }
    const spread = (r.spreads ?? []).find((x) => x.first === first);
    if (!spread) throw new Refused(`no spread with ${first} first on this row (offers: ${(r.spreads ?? []).map((x) => `${x.first}-first`).join(", ") || "none"})`);
    return { kind: "spread", spread };
  }
  if ("close-seam" in options) {
    if (r.rule !== "tau-cut-sound" || r.seamGap == null) throw new Refused("this row has no seam to close");
    return { kind: "close-seam" };
  }
  if (options.mute !== undefined && r.rule === "tau-filler") {
    if (options.mute && options.mute !== r.speaker) throw new Refused(`this filler is ${r.speaker ?? "nobody"}'s, not ${options.mute}'s`);
    return { kind: "silence-filler" };
  }
  if (options.mute === "") throw new Refused(`--mute whom? This row has a mute for ${(r.mutes ?? []).map((x) => x.speaker).join(", ") || "nobody"}`);
  if (options.mute) {
    const mute = (r.mutes ?? []).find((x) => x.speaker === options.mute);
    if (!mute) throw new Refused(`no mute for ${options.mute} on this row (speakers: ${(r.mutes ?? []).map((x) => x.speaker).join(", ") || "none"})`);
    return { kind: "mute", mute };
  }
  throw new Error("give one of --spread <speaker>-first, --mute [<speaker>], --move-edge, --close-seam, --edge-to <seq time|+s|-s|seam>, --edge-to-word \"<words>\" [--before|--after], --trim, --cut, --ignore, --unignore");
}

const FLAGS = {
  values: ["project", "comp", "rule", "tier", "pad", "spread", "at", "span", "edge-to", "edge-to-word", "word-at", "speaker", "near", ...RECEIPT_FLAGS.values], optional: ["mute"], writes: ["out"], reads: ["ids"],
  booleans: [...RECEIPT_FLAGS.booleans, "all", "dense", "mutes", "list", "move-edge", "close-seam", "trim", "cut", "ignore", "unignore", "before", "after"],
} as const;

export async function main(): Promise<void> {
  const { positional, options } = commandFlags("problems", FLAGS);
  const verb = (["list", "next", "show", "resolve", "review", "fix"].includes(positional[0]) ? positional.shift() : undefined) ?? "list";
  if (options.rule != null) ruleOf(options.rule); // an unknown one is a typo, not an empty list
  if ("dense" in options && (verb !== "list" || options.rule !== "filler")) throw new Error("--dense goes with `list --rule filler`: where the fillers are thickest");
  if ("mutes" in options && (verb !== "list" || options.rule !== "filler" || "dense" in options)) throw new Error("--mutes goes with `list --rule filler`, without --dense: the fillers that are free to mute");
  if ("ids" in options && verb !== "resolve") throw new Error("--ids goes with `resolve`: a file of the ids to resolve");
  if (options.tier != null && !TIERS.includes(options.tier)) throw new Error(`--tier is one of ${TIERS.join(", ")}, not "${options.tier}"`);
  const filter = { rule: options.rule, tier: options.tier };
  const writes = verb === "resolve" || (verb === "fix" && !("list" in options));
  if (!writes && options["if-head"]) throw new Error("--if-head goes with a write: this only reads");
  if (asJson() && !writes && verb !== "list" && verb !== "fix") throw new Error(`--json goes with list, resolve and fix: ${verb} prints a page to read`);
  const spot = verb === "show" && options.at !== undefined;
  await onProject("problems", options, { doing: verb === "fix" && !writes ? "fix --list" : verb, comp: !spot });
  const comp = options.comp ?? ""; // none only for a spot
  if (options.ids !== undefined) {
    positional.push(...idsIn(options.ids, "--ids"));
    // with no id `resolve` takes the first open row, which nobody here asked for
    if (positional.length === 0) { console.log(`no ids in ${options.ids}: nothing to do`); return planned([]); }
  }
  const listCmd = editorLine("problems", { more: ["list"], flags: { comp } });
  if (verb === "list") {
    const l = await rows(comp, { ...filter, all: "all" in options });
    if ("dense" in options || "mutes" in options) {
      if (l.notRun.length > 0) for (const n of l.notRun) console.log(n); // no row to suggest is not "nothing to thin"
      const { words } = heardIn((await compClips(l.comp)).project, l.comp);
      const mute = (ids: string[]) => editorLine("problems", { more: ["resolve", ...ids], typed: "--mute", flags: { comp: l.comp } });
      const report = "dense" in options ? thickReport(words, l.rows) : mutesOf(words, l.rows);
      if (asJson()) console.log(JSON.stringify({ project: theProject(), comp: l.comp, ...report }, null, 2));
      else for (const line of "stretches" in report ? thickLines(report, words, mute, "all" in options) : mutesLines(report, mute, editorLine("problems", { more: ["resolve"], typed: "--ids <file.json> --mute", flags: { comp: l.comp } }))) console.log(line);
    } else if (asJson()) console.log(JSON.stringify({ project: theProject(), comp: l.comp, rows: l.rows.map(asListed), notRun: l.notRun }, null, 2));
    else printList(l.comp, l.rows, l.notRun);
    return;
  }
  if (verb === "show" && options.at) {
    // any spot, row or not: the same two-track view around a sequence time (as every typed time: seconds, m:ss or h:mm:ss)
    const t = parseTime(options.at);
    const span = options.span != null ? secondsOf("span", options.span) : 2;
    const here: Spot = { id: "at", rule: "spot", message: `sequence ${options.at}, ${span} s`, ...seqSpan(asSeq(t), asSeq(t + span)) };
    await show(here, comp, options.pad != null ? secondsOf("pad", options.pad) : 1.5);
    return;
  }
  if (verb === "fix") return "list" in options ? keepingStdout(() => fix(comp, filter, options)) : fix(comp, filter, options);
  const open = await rows(comp, filter);
  if (verb === "review") {
    const text = await review(open.comp, open.rows, open.every, [filter.rule ?? "every rule", filter.tier ? `tier ${filter.tier}` : ""].filter(Boolean).join(", "), options.pad != null ? secondsOf("pad", options.pad) : 1.5);
    if (options.out) {
      fs.writeFileSync(options.out, text);
      console.log(`${open.rows.length} row(s) → ${options.out}`);
    } else console.log(text);
    return;
  }
  /** An ignore is no edit of the project, and is not in History: the other command takes it back. */
  const back = (done: readonly IdRow[]): Pick<Did, "undo"> => {
    const other = "ignore" in options ? "--unignore" : "unignore" in options ? "--ignore" : undefined;
    return other && done.length ? { undo: editorLine("problems", { more: ["resolve", ...done.map((r) => r.id)], typed: other, flags: { comp: open.comp } }) } : {};
  };
  if ("list" in options && verb === "resolve" && !("cut" in options)) throw new Error("--list goes with `fix`, or with `resolve <id> … --cut`: it says what would be done, and writes nothing");
  if (verb === "resolve" && "cut" in options) {
    const asked = [...new Set(positional)].map((id) => byIdIn(open.rows, id)).filter((r) => r !== undefined);
    await sayNewJoins(asked, open.comp);
    if ("list" in options) return planned(asked.map((r) => ({ run: editorLine("problems", { more: ["resolve", r.id], typed: "--cut", flags: { comp: open.comp } }), why: saidOf(r) })));
  }
  if (verb === "resolve" && (positional.length > 1 || options.ids !== undefined)) return acting(open.comp, options, async () => { const did = await resolveSeveral(positional, open, filter, options); return { ...did, ...back(did.rows ?? []) }; });
  const pick = (id: string | undefined) => {
    if (!id || id === "next") return open.rows[0];
    return byIdIn(open.rows, id);
  };
  const want = verb === "next" ? "next" : positional[0];
  let r = pick(want);
  if (!r && want && want !== "next") r = byIdIn(joinCuts(open.every), want);
  if (verb === "show" && want && want !== "next" && (!r || r.resolved || r.ignored)) {
    // a row a change has fixed (or moved): say so, and what is near its spot now
    const was = knownRows(open.comp)[want];
    const near = options.near ? parseTime(options.near, asComp) : was ? await spotNow(open.comp, was) : null;
    if (!r && near == null) {
      throw new Refused(`${noRow(want, open.every)} in "${open.comp}" (project ${theProject().id}), and no record of where it was: \`--near <comp time>\` names the spot, \`${listCmd}\` lists the rows`);
    }
    if (was) console.log(`${want} was: ${short(was)} at comp ${was.compTime != null ? formatTimeHundredths(was.compTime) : "?"} · ${was.message}`);
    for (const l of recheck(want, near, open.every, knownBefore(knownRows(open.comp), want), was?.rule ?? r?.rule)) console.log(l);
    return;
  }
  if (!r) {
    throw new Refused(want && want !== "next" ? `${noRow(want, open.every)} in "${open.comp}" (project ${theProject().id}): \`${listCmd}\` lists them` : `no open rows in "${open.comp}"`);
  }
  if (verb === "resolve") {
    const row = r;
    return acting(open.comp, options, async () => {
      const did = await resolve(row, open.comp, options);
      return { rows: did, ...back(did) };
    });
  }
  await show(r, open.comp, options.pad != null ? secondsOf("pad", options.pad) : 1.5);
  alsoHere(r, open.comp);
  // the other open rows around it: a NEW one is what an earlier change here made
  if (r.compTime != null) {
    const near = recheck(r.id, r.compTime, open.every, knownOf(Object.entries(knownRows(open.comp))));
    console.log(`\nNear it (±3 s)`);
    for (const l of near) console.log(l.startsWith("  ") ? l : `  ${l}`);
  }
}

// ── fix ───────────────────────────────────────────────────────

type Listed = Awaited<ReturnType<typeof rows>>;
type Filter = { rule?: string; tier?: string };

/** Before fillers are cut: the joins that would land on a sound, each with the row whose cut makes it. The cuts are
 *  made in memory, as the server will make them, on the document it has. */
async function sayNewJoins(asked: readonly IdRow[], comp: string): Promise<void> {
  const { project } = await compClips(comp), clips = await timeline(comp);
  let after = project;
  const made: { id: string; s0: number; s1: number }[] = [];
  for (const r of asked) {
    const cmd = r.rule === "tau-filler" ? rowCommand(r, { kind: "remove-filler" }, clips, comp, CLI) : undefined;
    if (!cmd || "refused" in cmd || cmd.write !== "cut") continue; // the write itself says why not
    const body = readCut(cmd.body);
    if (refused(body) || body.kind !== "edit") continue;
    try {
      after = applyEdits(after, buildFstEdits(after, body.edit), { share: true });
      made.push({ id: r.id, s0: cmd.body.s0, s1: cmd.body.s1 });
    } catch { /* as above */ }
  }
  if (made.length === 0) return;
  const { lines, joins, tracks } = await newRoughJoins(project, after, comp, theProject().id);
  for (const l of lines) console.log(l);
  const taus = new Map(requireComposition(after.compositions, comp).taus.map((t) => [t.id, t.audioSegment]));
  const of = made.filter(({ s0, s1 }) => joins.some((j) => {
    const a = taus.get(j.tauId), at = a && (j.edge === "start" ? a.offset : a.offset + a.duration);
    return at !== undefined && at > s0 - NEAR_CUT && at < s1 + NEAR_CUT;
  }));
  if (of.length > 0) console.log(`  the cuts that make them: ${of.map((m) => m.id).join(" ")}`);
  const hurried = hurriedCuts(project, after, comp, { tracks }, made, NEAR_CUT);
  if (hurried.length === 0) return;
  console.log(`tight pauses: ⚠ ${hurried.length} of these cuts leave under ${HURRIED} s between the words on either side. --mute keeps the word's time as the pause:`);
  for (const h of hurried) console.log(`  ${formatTimeTenths(h.at).padStart(8)}  ${h.cut.id}  ${h.pause.toFixed(2)} s left`);
}
/** s — a cut's edges are moved this far at most to a word's end */
const NEAR_CUT = 0.3;

/** The options that several rows take as one batch: saved together, with one relint after the last. Each names
 *  its place by recording or by clip, which no other of them moves (a spread does: below). */
const TOGETHER = ["move-edge", "cut", "trim", "mute"] as const;

/** Several rows, one option. In a batch or not, each row can be taken back without the others: it is its own run in
 *  History, or (fillers muted, pauses trimmed) its own row of one run. */
async function resolveSeveral(asked: string[], open: Listed, filter: Filter, options: Options<typeof FLAGS>): Promise<Did> {
  const ids = [...new Set(asked)];
  const notDone: string[] = [];
  const not = (id: string, why: string) => { notDone.push(`${id}: ${why}`); console.log(`${id}: NOT done: ${why}`); };
  // a move or a spread is the finding's own, so here each id stands for itself alone
  const picked = ids.map((id) => { const r = byIdIn(open.rows, id); return r && offering(r, options); });
  // A cut's spread is in sequence time: read once too, but made last to first, so one never shifts a span
  // still to come; a row within a few seconds of the spread just applied is held back (its span may have moved).
  const spreads = !!options.spread && picked.some((r) => r?.spreadOut);
  if (spreads || TOGETHER.some((o) => o in options)) {
    const lacks = (r: FindingRow) => ("move-edge" in options ? !r.moveEdge && "no edge move on offer for this row" : spreads && !r.spreadOut && "no spread on offer for this row");
    const todo: IdRow[] = [];
    for (const [k, id] of ids.entries()) {
      const r = picked[k], why = r ? lacks(r) : `${noRow(id, open.rows)}: not an open one`;
      if (why) not(id, why);
      else if (r) todo.push(r);
    }
    if (spreads) todo.sort((a, b) => (b.spreadOut?.s0 ?? 0) - (a.spreadOut?.s0 ?? 0));
    // fillers are one write between them, and so are pauses; a mute of another kind goes with the batch
    const fillers = "mute" in options ? todo.filter((r) => r.rule === "tau-filler") : [], others = "trim" in options ? [] : todo.filter((r) => !fillers.includes(r));
    const asOne = fillers.length > 0 ? await muteFillers(fillers, open.comp, options, not) : "trim" in options && todo.length > 0 ? await trimSilences(todo, open.comp, options, not) : new Map<string, string | undefined>();
    const held: string[] = [];
    let floor = Infinity;
    const went = others.length === 0 ? [] : await inBatch(others, async (r) => {
      if (spreads && r.spreadOut && r.spreadOut.s1 > floor - 3) return void held.push(r.id);
      await resolve(r, open.comp, spreads && r.spreadOut ? { ...options, spread: `${r.spreadOut.first}-first` } : options);
      if (spreads && r.spreadOut) floor = Math.min(floor, r.spreadOut.s0 - 1);
    });
    for (const [i, { refused, lost }] of went.entries()) {
      if (refused !== undefined || lost !== undefined) not(others[i].id, refused ?? `not saved: ${lost}`);
    }
    for (const id of held) not(id, "within 3 s of another spread in this batch, so its span moved: list again and resolve");
    const made = new Set([...asOne.keys(), ...others.filter((r, i) => went[i].refused === undefined && went[i].lost === undefined && !held.includes(r.id)).map((r) => r.id)]);
    const done = todo.filter((r) => made.has(r.id));
    return { rows: done, done: done.length, notDone, rowOf: new Map([...asOne].flatMap(([id, row]) => (row === undefined ? [] : [[id, row] as const]))) };
  }
  // each is found again by id after the one before it (ids outlive an edit)
  const done: IdRow[] = [];
  for (const id of ids) {
    if (done.some((d) => d.id === id)) continue; // dismissed with the row it shares
    const now = await rows(open.comp, filter);
    const r = byIdIn("unignore" in options ? joinCuts(now.every) : now.rows, id);
    if (!r) { not(id, `${noRow(id, now.rows)}: not an open one any more`); continue; }
    try {
      done.push(...await resolve(r, now.comp, options));
    } catch (e) {
      not(id, (e as Error).message);
    }
    forgetClips();
  }
  return { rows: done, done: done.length, notDone };
}

/** Every open row whose own suggestion is one mechanical step, applied one save each (found again
 *  by id after each write: an earlier spread moves the spans after it, ids outlive it). */
async function fix(comp: string, filter: Filter, options: Options<typeof FLAGS>): Promise<void> {
  const list = "list" in options;
  const open = await rows(comp, filter);
  const plan = planFix(open.rows, CLI, await timeline(open.comp), ofRule(filter.rule));
  console.log(`${open.rows.length} open row(s) in "${open.comp}"${filter.rule ? ` (${filter.rule})` : ""}: ${plan.apply.length} with a one-step fix, ${plan.skip.length} to read`);
  const byId = new Map(open.rows.flatMap((r) => reasons(r)).map((r) => [r.id, r]));
  const row = (id: string) => mustGet(byId, id, "open row");
  for (const a of plan.apply) console.log(`  ${list ? "would" : "will "}  ${a.id}  ${rowAt(row(a.id)).padStart(9)}  ${a.flag.padEnd(20)} ${a.why}`);
  if (plan.skip.length > 20) console.log(`  ${plan.skip.length} rows to read: \`${editorLine("problems", { more: ["list"], flags: { comp } })}\` (narrow with --rule / --tier)`);
  else for (const k of plan.skip) console.log(`  read   ${k.id}  ${rowAt(row(k.id)).padStart(9)}  ${short(row(k.id)).padEnd(20)} ${k.why}`);
  if (plan.picks) console.log(`  ${plan.picks} of them \`fix\` used to spread by itself; it no longer picks who gives way: \`${editorLine("problems", { more: ["resolve", "<id>"], typed: "--spread <speaker>-first", flags: { comp } })}\``);
  if (list || !plan.apply.length) return planned(plan.apply.map((a) => ({ run: editorLine("problems", { more: ["resolve", a.id], typed: a.flag, flags: { comp: open.comp } }), why: a.why })));
  await acting(open.comp, options, async () => {
    const done: IdRow[] = [];
    const notDone: string[] = [];
    const not = (id: string, why: string) => { notDone.push(`${id}: ${why}`); console.log(`${id}: NOT done: ${why}`); };
    for (const a of plan.apply) {
      const now = await rows(comp, filter);
      const r = now.rows.flatMap((x) => reasons(x)).find((x) => x.id === a.id);
      const s = r && suggest(r, CLI);
      if (!r) { console.log(`${a.id}: no longer open (an earlier fix took it), skipped`); continue; }
      if (!s || s.flag !== a.flag) { not(a.id, `its option changed after an earlier fix (${s?.flag ?? "none now"}): show it`); continue; }
      try {
        console.log(`${a.id}: ${a.flag}`);
        await resolve(r, now.comp, a.option);
        done.push(r);
      } catch (e) {
        not(a.id, (e as Error).message);
      }
      forgetClips();
    }
    return { rows: done, done: done.length, notDone };
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) runMain(main);
