/**
 * row-model.ts — what one Problems row, or one History row, says and offers, as plain values.
 *
 * In: the row, what it lets you do (row-offer.ts), and the page's state that shows on it. Out: a
 * `RowModel` that one renderer draws (client/widgets/problems.ts renderRow). It must not know the DOM,
 * the store, or what pressing a button does.
 *
 * Every state is a glyph first and a colour second: the owner is red-green colourblind.
 */
import type { LintRow, HistoryRow } from "./routes.js";
import type { RunLine } from "./history-lines.js";
import type { RowAction, RowOffer } from "./row-offer.js";
import { reasons } from "./cut-rows.js";
import { SPED_WHY } from "./sped-clips.js";
import { isContinuer, isRedact, probKey, questionsOf, rowConf, rowTier, typeLabel } from "./row-list.js";
import { formatTimeHundredths } from "../utils.js";

export interface Tag { cls: string; text: string; title?: string }
export interface RowModel {
  cls: string;
  /** hover over the whole row */
  title?: string;
  /** data-* handles: a test finds a row by what it is, never by its position */
  data: Record<string, string>;
  sev: { glyph: string; color: string; title: string } | null;
  time: { text: string; title?: string };
  tags: Tag[];
  message: string;
  /** beside the message: how it was resolved, or why it has no buttons */
  notes: Tag[];
  /** `why` = it is shown, greyed, with the reason beside it */
  revert: { title: string; why?: string } | null;
  buttons: { label: string; title: string; action: RowAction }[];
  dismiss: { label: string; title: string; on: boolean } | null;
}

export interface RowPage {
  /** the editor may write */
  edit: boolean;
  /** the row's clip plays at another speed */
  sped: boolean;
  /** an undo landed and these rows are from before it */
  recheck: boolean;
  /** where the row is now, in composition time */
  at: number | null;
  /** the question set being shown ("" = all) */
  qSet: string;
  words: ReadonlySet<string>;
}

const clock = (t: number | null | undefined): string => (t == null ? "–" : formatTimeHundredths(t).replace(/\.\d+$/, ""));
const CANT = "can't revert this entry — use undo";
const revertModel = (r: { ok: boolean; reason?: string }, title: string): NonNullable<RowModel["revert"]> =>
  r.ok ? { title } : { title: r.reason || CANT, why: r.reason || "use undo" };

function severity(i: LintRow): NonNullable<RowModel["sev"]> {
  if (i.resolved) return { glyph: "✓", color: "#8fc7ff", title: "resolved" };
  if (i.ignored) return { glyph: "✗", color: "#9aa3b2", title: "ignored" };
  if (i.severity === "error") return { glyph: "▲", color: "#ff5252", title: "error — a document defect" };
  switch (rowTier(i)) {
    case "fix": return { glyph: "▲", color: "#d9a94e", title: "fix — you will hear it" };
    case "check": return { glyph: "●", color: "#8fc7ff", title: "check — listen and decide" };
    case "info": return { glyph: "○", color: "#9aa3b2", title: "info — probably fine" };
  }
}

export function rowModel(i: LintRow, offer: RowOffer, p: RowPage): RowModel {
  const qs = questionsOf(i, p.qSet), conf = rowConf(i);
  const data: Record<string, string> = { rule: i.rule, key: probKey(i), tier: rowTier(i), state: i.resolved ? "done" : i.ignored ? "ignored" : "open" };
  if (i.compTime != null) data.t = i.compTime.toFixed(2);
  if (i.category) data.cat = i.category;
  if (i.srcStart != null && i.srcEnd != null) data.dur = (i.srcEnd - i.srcStart).toFixed(2);
  if (qs.length) data.q = qs.map((q) => `${q.set}/${q.id}`).join(" ");

  const why = reasons(i);
  if (why.length > 1) data.also = why.slice(1).map((r) => r.rule).join(" ");
  // a cut listed for several reasons has a tag for each, and what each says is on its hover
  const tags: Tag[] = why.map((r) => ({ cls: "", text: typeLabel(r, p.words), title: why.length > 1 ? r.said ?? r.message : r.sliverWhy }));
  if (conf === "low") tags.push({ cls: "lowconf", text: "⚠ low", title: `${i.confWhy || "word-label confidence low — tile anchors suspect"} · moved down a tier for it` });
  if (conf === "rescued") tags.push({ cls: "rescconf", text: "↺ resc", title: i.confWhy || "imprint-vouched — alignment checks failed but the acoustic match passes; review first" });
  if (qs.length)
    tags.push({ cls: "qbadge", text: "?", title: qs.map((q) => q.title + (q.ask ? ` — ${q.ask}` : "") + `\n${q.text}` + (q.note ? `\n${q.note}` : "")).join("\n\n") + "\n\n(record-only: answering edits nothing)" });

  const notes: Tag[] = [];
  if (i.resolved) notes.push({ cls: "tsdone", text: `✓ ${i.resolvedOp || "resolved"}${i.resolvedAt ? ` · ${i.resolvedAt.slice(0, 10)}` : ""}`, title: "an edit resolved this finding — click the row to jump and listen to the result" });
  if (p.edit && !i.resolved && p.sped) notes.push({ cls: "spedtag", text: "⏩ sped clip", title: SPED_WHY });

  let revert: RowModel["revert"] = null;
  if (p.edit && i.resolved && i.entryId && i.revert) {
    revert = revertModel(i.revert, "undo just this fix (a new forward edit — itself undoable with ⌘Z); the finding re-opens on relint");
    // what it would revert may be the very edit that just came back off
    if (!revert.why && p.recheck) revert = { title: "re-checking after undo — this row is from the previous lint", why: "re-checking…" };
  }
  const kind = why.some(isRedact) ? "redact" : isContinuer(i) ? "continuer" : i.rule === "tau-cut-sound" ? "seam" : "";
  return {
    cls: [i.compTime != null && "jump", kind, i.ignored && "ignoredrow", i.resolved && "resolvedrow", i.resolved && p.recheck && "provisional"].filter(Boolean).join(" "),
    data, sev: severity(i), time: { text: clock(p.at) }, tags, message: i.message ?? "", notes, revert,
    buttons: offer.actions.map((a) => ({ label: a.label, title: a.title + (a.of ? ` · for: ${typeLabel(a.of, p.words)}` : "") + (a === offer.main ? " · key f" : ""), action: a })),
    // a question row is answered, not ignored
    dismiss: !offer.dismiss || i.mark ? null
      : offer.dismiss === "ignore" ? { label: "Ignore", on: true, title: "dismiss this finding permanently (it survives re-lints; find it under Done) · key x" + (offer.main?.kind === "dismiss" ? " or f" : "") }
      : { label: "Unignore", on: false, title: "bring this finding back into the problems list" },
  };
}

const DID: Record<HistoryRow["kind"], NonNullable<RowModel["sev"]>> = {
  resolve: { glyph: "✓", color: "#8fc7ff", title: "edit resolved a finding" },
  manual: { glyph: "✎", color: "#9ad98f", title: "manual edit (action log)" },
  ignore: { glyph: "✗", color: "#d9a94e", title: "dismissed (ignore store)" },
};

/** `recorded` = the entry's wall-clock time in words: the list is in that order, but a row is reviewed
 *  by where it plays, so the time is on hover. */
export function historyRowModel(e: HistoryRow, p: { edit: boolean; recorded: string }): RowModel {
  const data: Record<string, string> = { kind: e.kind };
  if (e.compTime != null) data.t = e.compTime.toFixed(2);
  return {
    cls: e.compTime != null ? "jump" : "",
    title: e.compTime != null ? undefined : "no timeline position — this span no longer plays in the comp (cut or silenced), so there's nowhere to jump",
    data, sev: DID[e.kind],
    time: { text: clock(e.compTime), title: e.at ? `recorded ${p.recorded} · ${e.at}` : undefined },
    tags: [{ cls: "", text: e.op }, ...(e.batch && e.batch.of < 2 ? [madeByTag(e.batch.by)] : [])], message: e.message, notes: [],
    revert: p.edit && e.entryId && e.revert ? revertModel(e.revert, "undo just this action (a new forward edit — itself undoable with ⌘Z)") : null,
    buttons: [],
    dismiss: e.kind === "ignore" && e.rule && e.s0 != null && e.s1 != null ? { label: "Unignore", on: false, title: "bring this finding back into the problems list" } : null,
  };
}

const PASSED_OVER = "⌘Z passes over it, since it was not done in the editor. ↩ takes it back.";
const madeByTag = (by: string): Tag => ({ cls: "bytag", text: `› ${by}`, title: `done by \`descript ${by}\` from the command line. ${PASSED_OVER}` });

/** What one command did, or an undo of several edits, as one line; its rows show under it when it is open. `recorded`:
 *  the clock times of its first and last rows, in words. */
export function historyRunModel(l: RunLine, p: { edit: boolean; open: boolean; recorded: [first: string, last: string] }): RowModel {
  const { by, of } = l.batch, n = l.rows.length, back = /^[↩↪] /.test(by), [from, to] = l.plays ?? [], [first, last] = p.recorded;
  const kinds = new Map<string, number>();
  for (const e of l.rows) kinds.set(shortOp(e.op, by), (kinds.get(shortOp(e.op, by)) ?? 0) + 1);
  return {
    cls: `run${p.open ? " open" : ""}`, title: p.open ? "click to close" : `click for its ${n} edits, each with its own ↩`,
    data: { kind: "run", run: l.batch.id, open: String(p.open) },
    sev: { glyph: p.open ? "▾" : "▸", color: "#8fc7ff", title: back ? "an undo of several edits" : "one run of a command" },
    time: { text: from === undefined ? "–" : clock(from) === clock(to) ? clock(from) : `${clock(from)}–${clock(to)}`, title: `where its edits play, first to last\nrecorded ${first === last ? first : `${first} to ${last}`}` },
    tags: [{ cls: "bytag", text: `${back ? "" : "› "}${by} ×${of}`, title: back ? "several edits taken back, or made again, as one" : `done by \`descript ${by}\` from the command line. ${PASSED_OVER}` }],
    message: [...kinds].map(([op, k]) => (k > 1 ? `${op} ×${k}` : op)).join(" · "),
    notes: [
      ...(l.undone > 0 ? [{ cls: "bytag undone", text: `↩ ${l.undone}/${n}`, title: `${l.undone} of these ${n} are undone` }] : []),
      ...(of > n ? [{ cls: "bytag", text: `+${of - n}`, title: `${of - n} more, not on this composition: ↩ takes them back too` }] : []),
    ],
    revert: p.edit && l.undone < n ? revertModel(l.revert, `take back all of it that is still in effect, as one edit (its own line here, and undone by ⌘Z)`) : null, // all undone: the badge says so
    buttons: [], dismiss: null,
  };
}
/** An edit's name without the command's before it. */
const shortOp = (op: string, by: string): string => {
  const own = op.replace(/^(?:revert:)+/, ""), name = by.replace(/^[↩↪] /, "");
  return own.startsWith(`${name} `) ? own.slice(name.length + 1) : own;
};

/** The finding just handled, held greyed in its place until you move on, so the list does not close up
 *  under the cursor. `undo` offers the last edit back: the one that resolved it. */
export function tombstoneModel(i: LintRow, words: ReadonlySet<string>, p: { ignored: boolean; undo: boolean }): RowModel {
  return {
    cls: "tombstone current", data: {}, sev: null, time: { text: clock(i.compTime) },
    tags: [{ cls: "", text: typeLabel(i, words) }], message: i.message ?? "",
    notes: [{ cls: "tsdone", text: p.ignored ? "✗ ignored" : "✓ resolved" }],
    revert: !p.ignored && p.undo ? { title: "undo the last edit — brings this finding back" } : null,
    buttons: [], dismiss: null,
  };
}
