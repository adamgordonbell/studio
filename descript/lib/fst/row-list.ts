/**
 * row-list.ts — which Problems rows are on the list, what kind each is filed under, the counts on
 * the chips, and the one batch the list offers.
 *
 * In: the rows of the last `/lint`, the panel's filter, the rows hidden while an edit is on its way,
 * and the hesitation words. Out: rows, counts, labels, and a batch as plain values. It must not know
 * the DOM, the store or the server.
 *
 * The kinds are the server's batch pools seen from the row: a batch posts a pool's NAME and the
 * server picks the rows again (lib/remove-fillers-edits.ts inPool), so `poolOf` has to agree with it
 * or the button cuts rows the list never showed. test/row-list.test.ts holds the two together.
 */

import type { FillerPool, PoolBand } from "../remove-fillers-edits.js";
import type { LintRow } from "./routes.js";
import type { RowQuestion } from "./marks.js";
import type { Tier } from "./tier.js";
import { namedBy } from "../place.js";
import { isSeamRule, reasons } from "./cut-rows.js";
import { rowKey } from "../lint/finding-time.js";
import { identitySpeaker } from "../lint/rule-names.js";

/** What the panel is showing: `ProblemsSlice` (client/store.ts) has these fields. */
export interface ListFilter {
  view: "todo" | "done" | "history";
  tier: Tier | "all";
  /** one kind only ("" = every kind) */
  typeSel: string;
  /** only rows with a question; `qSet` narrows to one set ("" = every set), `qOpen` to unanswered */
  qOnly: boolean;
  qSet: string;
  qOpen: boolean;
  sort: { key: string; dir: 1 | -1 };
}
type Lexicon = ReadonlySet<string>;

// ── one row ───────────────────────────────────────────────────

/** The finding a row is, from one lint to the next, as one string: its rule, speaker and place (a row with
 *  no place: its rule and what it is about). Two rows share one when the same stretch of tape plays twice.
 *  Which row IS a finding is `rowNow`'s to say (row-cursor.ts): a place found again can be a hair off. */
export function probKey(i: LintRow): string {
  const on = i.raw && namedBy(i.raw);
  const [where, s0, s1] = on ? [`${on[0]}:`, ...on[1]] : ["", i.srcStart, i.srcEnd];
  // eslint-disable-next-line studio/rounded-key -- not asked if two lints found one thing: rowNow is
  if (s0 != null && s1 != null) return `${i.rule}|${identitySpeaker(i)}|${where}${s0.toFixed(3)}|${s1.toFixed(3)}`;
  return i.about === undefined ? rowKey(i) : `${i.rule}|${i.about}`;
}

/** A cut through the other speaker's sound with a mute on offer (a "bleed"): its own kind, split out
 *  of the cut-sound rule so the mute candidates can be listed alone. */
export const isRedact = (i: LintRow): boolean => i.rule === "tau-cut-sound" && !!i.redact && !!i.mutes?.length;
/** One rule finds both overlaps; its category is the kind. */
export const isContinuer = (i: LintRow): boolean => i.rule === "tau-crosstalk" && i.category === "continuer";
export const isDone = (i: LintRow): boolean => !!(i.resolved || i.ignored);
export const rowTier = (i: LintRow): Tier => i.tier ?? "check";
/** Word-label confidence. Low already moved the row down a tier (tier.ts), so it is a badge here, not
 *  a filter; rescued = the acoustic match vouched for it. */
export const rowConf = (i: LintRow): "low" | "rescued" | "high" => (i.conf === "low" || i.conf === "rescued" ? i.conf : "high");

const answered = (q: RowQuestion): boolean => q.answer.length > 0 || !!q.answerNote;
/** Every question the row carries, narrowed to one set ("" = all). */
export const questionsOf = (i: LintRow | null | undefined, set: string): RowQuestion[] => (i?.questions ?? []).filter((q) => !set || q.set === set);

const allHesitation = (text: string | undefined, words: Lexicon): boolean => {
  const ws = (text ?? "").toLowerCase().split(/\s+/).map((w) => w.replace(/[^a-z']/g, "")).filter(Boolean);
  return ws.length > 0 && ws.every((w) => words.has(w));
};

/** The batch pool a filler is cut with, or null when no batch takes it: someone is talking over it (a
 *  cut would take their words), or its edges run into speech. free/near is how clean the cut is; a
 *  pure hesitation is a word nobody misses. */
export function poolOf(i: LintRow, words: Lexicon): Exclude<FillerPool, "default"> | null {
  if (i.rule !== "tau-filler" || i.otherTalking) return null;
  const hes = allHesitation(i.text, words);
  if (i.category === "free") return hes ? "auto" : "seam-safe";
  if (i.category === "near") return hes ? "word-safe" : "near-word";
  return null;
}
/** The chip each pool is filed under. Near misses that are real words share the rule's own chip with
 *  the fillers no batch takes. */
const POOL_CHIP: Record<Exclude<FillerPool, "default">, string> = { auto: "auto-filler", "seam-safe": "seam-safe", "word-safe": "word-safe", "near-word": "tau-filler" };
const CHIP_POOL = Object.fromEntries(Object.entries(POOL_CHIP).map(([pool, chip]) => [chip, pool])) as Partial<Record<string, Exclude<FillerPool, "default">>>;

/** The kind a row is filed under in the type chips. Slivers are ONE kind: the verdict (absorb, delete,
 *  keep or listen) already decides the tier, and the row's tag shows it. */
export function typeKey(i: LintRow, words: Lexicon): string {
  // one family: a mute on offer, a seam narrow enough to close (each carries its own fix), and the rest
  if (isSeamRule(i.rule)) return reasons(i).some(isRedact) ? "redact" : reasons(i).some((r) => r.rule === "tau-cut-sound" && r.seamGap != null) ? "closable" : "seam";
  const pool = poolOf(i, words);
  if (pool) return POOL_CHIP[pool];
  if (i.rule === "tau-suspect-sliver") return "sliver";
  if (isContinuer(i)) return "continuer";
  if (i.rule === "tau-suspect-gap") return "tau-silence"; // no words, silent or not: one kind, and the row's tag says which
  if (i.rule === "tau-filler" && i.quiet && i.category === "embedded") return "mute-only";
  return i.rule;
}

/** Chip labels, family · sub-type, so the chips read as one list without groups. The glyphs carry what
 *  the colours do. */
const CHIP_LABEL: Record<string, string> = {
  redact: "seam·bleed", continuer: "◗ continuer", "tau-crosstalk": "⇄ crosstalk", sliver: "sliver",
  "auto-filler": "filler·auto", "seam-safe": "filler·seam", "word-safe": "filler·word", "tau-filler": "filler·near", "mute-only": "filler·mute",
  closable: "seam·⇥ closable",
};
const SLIVER_TAG = { absorb: "⊂ absorb", delete: "✕ stub", keep: "○ keep", listen: "♪ listen" } as const;
/** What each seam rule heard, as the row's tag. */
const SEAM_TAG: Partial<Record<string, string>> = { "tau-cut-sound": "cut-sound", "tau-suspect-seam": "no-breath", "tau-run-on": "run-on", "tau-tight-seam": "tight-turn" };
const ruleName = (rule: string): string => SEAM_TAG[rule] ?? (rule.startsWith("mark-") ? "question" : rule.replace(/^tau-suspect-|^tau-|^alignment-|^anchor-/, ""));

export const chipLabel = (key: string): string => CHIP_LABEL[key] ?? ruleName(key);
/** The tag on the row itself; one with several reasons has one for each (row-model.ts). */
export function typeLabel(i: LintRow, words: Lexicon): string {
  if (i.rule === "tau-suspect-sliver" && i.sliverAction) return SLIVER_TAG[i.sliverAction];
  if (i.rule === "tau-crosstalk") return chipLabel(typeKey(i, words));
  if (isRedact(i)) return "redact";
  const pool = poolOf(i, words);
  return pool && pool !== "near-word" ? POOL_CHIP[pool] : ruleName(i.rule);
}

// ── the list ──────────────────────────────────────────────────

/** In the view and tier, whatever its kind. */
const inView = (i: LintRow, f: ListFilter): boolean => (f.view === "done" ? isDone(i) : !isDone(i) && (f.tier === "all" || rowTier(i) === f.tier));

/** An open row whose edit is on its way: off the list until the next lint says what became of it. */
const isHidden = (i: LintRow, hidden: ReadonlySet<string>): boolean => !i.resolved && hidden.has(probKey(i));

/** When a row was handled. ISO strings, so their order is time order; "" on an open row. */
const when = (i: LintRow): string => i.resolvedAt || i.ignoredAt || "";

function compare(f: ListFilter["sort"], words: Lexicon): (a: LintRow, b: LintRow) => number {
  const by = (key: (i: LintRow) => number | string) => (a: LintRow, b: LintRow): number => {
    const x = key(a), y = key(b);
    return (x < y ? -1 : x > y ? 1 : 0) * f.dir;
  };
  switch (f.key) {
    case "time": return by((i) => i.compTime ?? Infinity);
    case "when": {
      const byWhen = by(when);
      return (a, b) => (when(a) && when(b) ? byWhen(a, b) : Number(!when(a)) - Number(!when(b))); // never handled: last, either way round
    }
    case "type": return by((i) => typeLabel(i, words));
    case "sev": return by((i) => (i.severity === "error" ? 0 : 1));
    default: return by((i) => (i.said ?? i.message ?? "").toLowerCase());
  }
}

/** The rows on the list, in order. */
export function panelRows(rows: readonly LintRow[], f: ListFilter, hidden: ReadonlySet<string>, words: Lexicon): LintRow[] {
  const asked = (i: LintRow): boolean => {
    const qs = questionsOf(i, f.qSet);
    return qs.length > 0 && (!f.qOpen || !qs.every(answered));
  };
  const listed = f.qOnly ? asked : (i: LintRow) => inView(i, f) && (!f.typeSel || typeKey(i, words) === f.typeSel);
  return rows.filter((i) => listed(i) && !isHidden(i, hidden)).sort(compare(f.sort, words));
}

/** Where a row that is not on the list would be: the index of the first listed row after it. */
export function placeOf(row: LintRow, listed: readonly LintRow[], sort: ListFilter["sort"], words: Lexicon): number {
  const order = compare(sort, words), k = listed.findIndex((i) => order(i, row) >= 0);
  return k < 0 ? listed.length : k;
}

export interface ChipModel {
  open: number;
  done: number;
  /** open rows per tier */
  tiers: Record<Tier, number>;
  /** the kinds in this view and tier, most rows first */
  types: { key: string; label: string; count: number }[];
  /** the kind still selected: "" once its last row has gone */
  typeSel: string;
}
export function chipModel(rows: readonly LintRow[], f: ListFilter, words: Lexicon): ChipModel {
  const tiers: Record<Tier, number> = { fix: 0, check: 0, info: 0 };
  const counts = new Map<string, number>();
  let open = 0;
  for (const i of rows) {
    if (!isDone(i)) { open++; tiers[rowTier(i)]++; }
    if (inView(i, f)) counts.set(typeKey(i, words), (counts.get(typeKey(i, words)) ?? 0) + 1);
  }
  const types = [...counts].map(([key, count]) => ({ key, label: chipLabel(key), count })).sort((a, b) => b.count - a.count || (a.key < b.key ? -1 : 1));
  return { open, done: rows.length - open, tiers, types, typeSel: counts.has(f.typeSel) ? f.typeSel : "" };
}

// ── the batch ─────────────────────────────────────────────────

export type BatchWrite =
  | { kind: "resolve-slivers" }
  | { kind: "trim-silence" }
  | { kind: "remove-slivers"; tauIds: string[] }
  | { kind: "remove-pool"; pool: FillerPool; n: number; conf: PoolBand };
export interface BatchOffer {
  /** which batch, and over how many rows: a press armed on one is not a press on another */
  key: string;
  label: string;
  /** the label once armed */
  confirm: string;
  title: string;
  /** null = this kind has a batch and nothing left in it */
  write: BatchWrite | null;
}

/** The batch this list offers, or null. Only on open findings listed as one kind alone, so "all" can
 *  never mean some other kind's rows too. Three of the four send no rows: the server works on every
 *  open one in the composition, so the numbers count those, and say how many the list does not show. */
export function batchOffer(shown: readonly LintRow[], rows: readonly LintRow[], f: ListFilter, hidden: ReadonlySet<string>, words: Lexicon): BatchOffer | null {
  if (f.view !== "todo" || f.qOnly) return null;
  const open = rows.filter((i) => !isDone(i) && !isHidden(i, hidden));
  const only = (rule: string): boolean => shown.length > 0 && shown.every((i) => i.rule === rule);
  const unseen = (n: number, listed: number): string => (n > listed ? ` · ${n - listed} not shown` : "");

  if (only("tau-suspect-sliver")) {
    const verdicts = (of: readonly LintRow[]) => {
      const n = { absorb: 0, delete: 0, keep: 0, listen: 0 };
      for (const i of of) if (i.sliverAction) n[i.sliverAction]++;
      return { ...n, doable: n.absorb + n.delete + n.keep };
    };
    const n = verdicts(open.filter((i) => i.rule === "tau-suspect-sliver")), here = verdicts(shown);
    if (here.doable > 0)
      return {
        key: `resolve-slivers:${n.doable}`,
        label: "Resolve slivers: " + (["absorb", "delete", "keep"] as const).filter((v) => n[v] > 0).map((v) => `${n[v]} ${v}`).join(" · ") + (n.listen ? ` · ${n.listen} to listen` : "") + unseen(n.doable, here.doable),
        confirm: `really resolve ${n.doable}?`,
        title: "every open sliver in this composition, as one commit and one undo: absorb build gaps (length kept), delete orphan trim stubs (<50ms), dismiss harmless silences (they move to Done). ♪ listen rows are left for you. Ignored rows are never touched.",
        write: { kind: "resolve-slivers" },
      };
    // by id: exactly the rows on the list
    const some = shown.filter((i) => i.tauId);
    if (!some.length) return null;
    const kept = shown.length - some.length;
    return {
      key: `sliver:${some.length}`,
      label: `Remove all ${some.length} (${some.reduce((s, i) => s + (i.durationS ?? 0), 0).toFixed(1)}s)${kept ? ` · ${kept} kept` : ""}`,
      confirm: `really remove ${some.length}?`,
      title: "delete every visible sliver as ONE commit (one undo) — Ignore rows first to keep them; clips are sent by id, so nothing shifts underneath the batch",
      write: { kind: "remove-slivers", tauIds: some.map((i) => i.tauId!) },
    };
  }

  const pauses = shown.filter((i) => i.rule === "tau-silence");
  if (pauses.length > 0 && shown.every((i) => typeKey(i, words) === "tau-silence")) {
    const all = open.filter((i) => i.rule === "tau-silence");
    return {
      key: `trim-silence:${all.length}`,
      label: `Trim silences: ${all.length} · −${all.reduce((s, i) => s + (i.savedS ?? 0), 0).toFixed(1)}s${unseen(all.length, pauses.length)}`,
      confirm: `really trim ${all.length}?`,
      title: "every open silence in this composition, as one commit and one undo, shortened as the silence op would. Ignore the beats you want to keep first — ignored rows are never touched, here or by `descript edit silence`. A gap (sound with no words) is never trimmed.",
      write: { kind: "trim-silence" },
    };
  }

  const pool = CHIP_POOL[f.typeSel];
  if (!pool) return null;
  // Low-confidence rows sit a tier down, so a list of nothing else is the supervised low batch: listen,
  // Ignore the keepers, Remove all the rest. Otherwise low stays, here and on the server.
  const conf = shown.length > 0 && shown.every((i) => rowConf(i) === "low") ? "low" : "pool";
  const taken = (i: LintRow): boolean => poolOf(i, words) === pool && (rowConf(i) === "low") === (conf === "low");
  const all = open.filter(taken), here = shown.filter(taken);
  if (!all.length) return { key: "clear", label: "pool clear", confirm: "", title: "nothing batchable in this view", write: null };
  const under = shown.filter((i) => i.otherTalking).length;
  const low = shown.length - here.length - under;
  const n = all.length;
  return {
    key: `${f.typeSel}:${conf}:${n}`,
    label:
      `Remove all ${n} (${all.reduce((s, i) => s + (i.srcStart != null && i.srcEnd != null ? i.srcEnd - i.srcStart : 0), 0).toFixed(1)}s)` +
      (conf === "low" ? " · low only" : "") + unseen(n, here.length) + (low > 0 ? ` · ${low} low-conf stay` : "") + (under > 0 ? ` · ${under} under the other speaker stay` : ""),
    confirm: `really remove ${n}?`,
    title: `every open “${chipLabel(f.typeSel)}” filler in this composition, as ONE commit (one undo) — Ignore rows first to keep them`,
    write: { kind: "remove-pool", pool, n, conf },
  };
}
