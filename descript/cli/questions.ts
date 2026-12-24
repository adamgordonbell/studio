/**
 * questions — ask the owner something about lint rows or moments, inside the FST editor, and
 * read the answers back. Local review state only (`.fst-marks/<projectId>/`): no Descript call,
 * no document write. Format and behaviour: lib/fst/marks.ts header, docs/questions.md.
 *
 *   descript questions list    <project>
 *   descript questions add     <project> <set> [--rows <file|->] [--at <track>@<t0>[-<t1>][=<text>]]…
 *                              [--choices "a|b|c"] [--single] [--title T] [--ask A]
 *                              [--rule <rule>] [--first N]
 *   descript questions answers <project> <set> [--json]
 *   descript questions clear   <project> <set>
 *
 * <project> is a project id (or a URL holding one), or a unique prefix of a project that
 * already has question sets.
 *
 * `add` takes rows as JSON (a file, or - for stdin): a GET /lint?comp=… reply, or an array.
 * Each element is one of
 *   - a /lint row ({rule, speaker, srcStart, srcEnd, runStart?, runEnd?, message, …}) — the
 *     item anchors to that finding (the same identity an ignore uses), so the choices appear
 *     ON that row in the Problems panel and follow it through relints and edits;
 *   - {track, start, end?, text} — a point/range on the track's raw clock, a row of its own;
 *   - a full item ({id, text, finding?|track+start, choices?, multi?, note?}).
 * Any element may carry its own `id`, `text`, `note`, `choices`, `multi`; otherwise choices
 * come from --choices (else the set's), text from the row's message. --rule / --first filter
 * and cap lint rows. Adding to an existing set replaces items with the same id and appends
 * the rest; the answers file is left alone.
 *
 * In the editor: the Problems panel's "? a/n" chip shows only the rows with a question; deep
 * link `#project=<id>&comp=<comp>&q=<set>` opens it on one set. `answers` prints what was
 * ticked; `clear` archives the set and its answers (archive/ beside them) when done.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  archiveSet,
  answerOf,
  isAnswered,
  listMarkSets,
  marksDir,
  readFeedback,
  readMarkSet,
  rowQuestion,
  writeMarkSet,
  type Mark,
  type MarkSet,
  type MarkFinding,
} from "../lib/fst/marks.js";
import { asTrack } from "../lib/clock-types.js";
import { asTrackName } from "../lib/id-types.js";
import { Place } from "../lib/place.js";
import { parseTime } from "../lib/utils.js";
import { currentRule, ruleAsked } from "../lib/lint/rule-names.js";
import { numFlag, orFlagExit } from "./flags.js";
import { inputPath } from "./typed-path.js";
import { runMain } from "./exit.js";

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

/** A project id from an id/URL, or a unique prefix of a project folder that has sets. */
export function resolveLocalProject(input: string): string {
  const m = input.match(UUID);
  if (m) return m[0];
  const root = path.dirname(marksDir("x"));
  const hits = fs.existsSync(root) ? fs.readdirSync(root).filter((d) => d.startsWith(input)) : [];
  if (hits.length === 1) return hits[0];
  throw new Error(hits.length ? `"${input}" matches ${hits.join(", ")} — give more of the id` : `"${input}" is not a project id (no question sets start with it)`);
}

type Loose = Record<string, unknown>;
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** One input element → an item (without an id yet). Null for an element that is neither. */
export function itemFrom(e: Loose, defaults: { choices?: string[]; multi?: boolean }): Omit<Mark, "id"> & { id?: string } | null {
  const own = {
    ...(str(e.id) ? { id: str(e.id) } : {}),
    ...(str(e.note) ? { note: str(e.note) } : {}),
    ...(str(e.group) ? { group: str(e.group) } : {}),
  };
  const choices = Array.isArray(e.choices) ? (e.choices as unknown[]).filter((c): c is string => typeof c === "string") : defaults.choices;
  const multi = typeof e.multi === "boolean" ? e.multi : defaults.multi;
  const tail = { ...(choices?.length ? { choices } : {}), ...(multi != null ? { multi } : {}) };
  // a full item, already in the set format
  if (e.finding && typeof e.finding === "object") {
    return { ...(e as unknown as Mark), ...own, text: str(e.text) ?? "?", ...tail };
  }
  // a /lint row
  const rule = str(e.rule);
  const s0 = num(e.srcStart), s1 = num(e.srcEnd);
  if (rule && s0 != null && s1 != null) {
    const r0 = num(e.runStart), r1 = num(e.runEnd);
    const speaker = str(e.speaker);
    const finding: MarkFinding = {
      rule,
      ...(speaker ? { speaker } : {}),
      s0,
      s1,
      ...(r0 != null && r1 != null ? { run: [r0, r1] as [number, number] } : {}),
      ...(e.raw && typeof e.raw === "object" ? { raw: e.raw as Place } : {}),
      ...(str(e.tauId) ? { tauId: str(e.tauId) } : {}),
      ...(e.cutEdge === "start" || e.cutEdge === "end" ? { cutEdge: e.cutEdge } : {}),
    };
    // a track-clock finding's span is a place on its speaker's track: keep it as the fallback
    // row for when the finding is no longer in the comp
    const place = e.spanClock === "track" && speaker ? { track: asTrackName(speaker), start: asTrack(s0), end: asTrack(s1) } : {};
    return { ...own, finding, ...place, text: str(e.message) ?? str(e.text) ?? rule, ...tail };
  }
  // a point / range
  const track = str(e.track), start = num(e.start);
  if (track && start != null) {
    const end = num(e.end);
    return { ...own, track: asTrackName(track), start: asTrack(start), ...(end != null ? { end: asTrack(end) } : {}), text: str(e.text) ?? `${track} @ ${start}`, ...tail };
  }
  return null;
}

/** `host@12.5`, `host@1:02:12.5-1:02:13`, `host@12.5=text` */
export function parseAt(spec: string): Loose {
  const m = spec.match(/^([^@]+)@([\d:.]+)(?:-([\d:.]+))?(?:=(.*))?$/);
  if (!m) throw new Error(`--at "${spec}": want <track>@<t0>[-<t1>][=<text>]`);
  return { track: m[1], start: parseTime(m[2]), ...(m[3] ? { end: parseTime(m[3]) } : {}), ...(m[4] ? { text: m[4] } : {}) };
}

/** Merge new items into a set (same id replaces), numbering the ones without an id. */
export function mergeItems(base: MarkSet, items: (Omit<Mark, "id"> & { id?: string })[]): MarkSet {
  const marks = [...base.marks];
  let n = marks.length;
  const used = new Set(marks.map((m) => m.id));
  for (const it of items) {
    let id = it.id;
    if (!id) {
      do id = `q${String(n++).padStart(3, "0")}`;
      while (used.has(id));
    }
    used.add(id);
    const m = { ...it, id } as Mark;
    const k = marks.findIndex((x) => x.id === id);
    if (k >= 0) marks[k] = m;
    else marks.push(m);
  }
  return { ...base, marks };
}

/** The value of a flag, taken out of `args`; undefined when the flag is not there. */
export function flag(args: string[], name: string): string | undefined {
  const k = args.indexOf(name);
  if (k < 0) return undefined;
  const v = args[k + 1] as string | undefined;
  if (v === undefined || v.startsWith("--")) throw new Error(`${name} needs a value`);
  args.splice(k, 2);
  return v;
}
function flags(args: string[], name: string): string[] {
  const out: string[] = [];
  for (let v = flag(args, name); v !== undefined; v = flag(args, name)) out.push(v);
  return out;
}
function bool(args: string[], name: string): boolean {
  const k = args.indexOf(name);
  if (k < 0) return false;
  args.splice(k, 1);
  return true;
}

function main(argv: string[]): void {
  const args = [...argv];
  const sub = args.shift();
  const usage = "usage: descript questions list|add|answers|clear <project> [<set>] … (descript help questions)";
  if (!sub || !["list", "add", "answers", "clear"].includes(sub)) throw new Error(usage);
  const pid = resolveLocalProject(args.shift() ?? "");
  const noMore = () => { if (args.length) throw new Error(`unknown arguments: ${args.join(" ")}`); };
  if (sub === "list") {
    noMore();
    const sets = listMarkSets(pid);
    if (!sets.length) console.log("no question sets");
    for (const ms of sets) {
      const fb = readFeedback(pid, ms.set);
      console.log(`${ms.set}  ${ms.marks.filter((m) => isAnswered(fb[m.id])).length}/${ms.marks.length} answered  ${ms.title}`);
    }
    return;
  }
  const set = args.shift();
  if (!set) throw new Error(usage);
  if (sub === "clear") {
    noMore();
    for (const p of archiveSet(pid, set)) console.log(`archived ${p}`);
    return;
  }
  if (sub === "answers") {
    const json = bool(args, "--json");
    noMore();
    const ms = readMarkSet(pid, set);
    if (!ms) throw new Error(`no set "${set}"`);
    const fb = readFeedback(pid, set);
    const rows = ms.marks.map((m) => {
      const q = rowQuestion(ms, m, fb[m.id]);
      return { id: m.id, text: m.text, choices: answerOf(fb[m.id]), note: fb[m.id]?.note, at: fb[m.id]?.at, offered: q.choices, multi: q.multi, finding: m.finding, track: m.track, start: m.start };
    });
    if (json) {
      console.log(JSON.stringify({ project: pid, set, title: ms.title, answered: rows.filter((r) => r.choices.length || r.note).length, items: rows }, null, 2));
      return;
    }
    for (const r of rows) {
      const a = r.choices.length ? r.choices.join(" + ") : r.note ? "(note only)" : "— unanswered";
      console.log(`${r.id}  ${a}${r.note ? `  · note: ${r.note}` : ""}\n      ${r.text}`);
    }
    console.log(`${rows.filter((r) => r.choices.length || r.note).length}/${rows.length} answered`);
    return;
  }
  // add
  const rowsFile = flag(args, "--rows");
  const at = flags(args, "--at");
  const choices = flag(args, "--choices")?.split("|").map((c) => c.trim()).filter(Boolean);
  const single = bool(args, "--single");
  const title = flag(args, "--title");
  const ask = flag(args, "--ask");
  const rule = flag(args, "--rule");
  const firstText = flag(args, "--first");
  noMore();
  const first = orFlagExit(() => numFlag({ first: firstText }, "first", { min: 1, int: true }));
  let input: Loose[] = [];
  if (rowsFile) {
    const j = JSON.parse(fs.readFileSync(rowsFile === "-" ? 0 : inputPath(rowsFile), "utf8")) as unknown;
    input = (Array.isArray(j) ? j : (j as { issues?: unknown[] }).issues ?? []) as Loose[];
    // a /lint reply's own question rows and resolved/ignored history are not things to ask about
    input = input.filter((e) => !e.mark && !e.resolved);
    const asked = rule ? ruleAsked(rule) : undefined;
    if (asked) input = input.filter((e) => typeof e.rule === "string" && currentRule(e.rule) === asked.rule && (!asked.category || e.category === asked.category));
    if (first) input = input.slice(0, first);
  }
  input.push(...at.map(parseAt));
  const defaults = { choices, multi: single ? false : undefined };
  const items = input.map((e) => itemFrom(e, defaults));
  const bad = items.findIndex((x) => x == null);
  if (bad >= 0) throw new Error(`element ${bad} is neither a lint row, a {track,start} point nor an item: ${JSON.stringify(input[bad]).slice(0, 200)}`);
  if (!items.length) throw new Error("nothing to add (--rows and/or --at)");
  const base: MarkSet = readMarkSet(pid, set) ?? { set, title: title ?? set, marks: [] };
  const merged = mergeItems({ ...base, ...(title ? { title } : {}), ...(ask ? { ask } : {}) }, items as NonNullable<(typeof items)[number]>[]);
  const p = writeMarkSet(pid, merged);
  console.log(`${p}: ${merged.marks.length} item(s) (${items.length} added/replaced)`);
  console.log(`open: #project=${pid}&q=${set}   ·   read back: descript questions answers ${pid} ${set}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runMain(async () => main(process.argv.slice(2)));
}
