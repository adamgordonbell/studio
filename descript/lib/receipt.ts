/**
 * receipt.ts — what a write says it did: the one form every write command prints, as lines or as JSON.
 *
 *   in      what the writes did (lib/fst/did.ts), and what the command knows of the save
 *   out     that, and what is left to do, each step as the command that does it
 *   owns    the undo command and when none is offered; what is owed after a change
 *   not     how it was saved or undone, nor the findings (their rows come in ready made)
 */
import { commandLine, EPISODE } from "./command-line.js";
import { saysOther, type ClipChange, type Did, type PlaceChange, type Span, type Stretch } from "./fst/did.js";
import { Refused } from "./refused.js";
import { formatTimeHundredths } from "./utils.js";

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
   *  And any other row whose problem only moved with the edit, always `not fixed`. `row`: its own row in History, where
   *  one write did several: `Receipt.undoOne` takes it */
  asked: { id: string; state: "fixed" | "not fixed" | "ignored" | "open again"; now?: RowSaid; row?: string }[];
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

/** What a command did (`applied`), or would do and has not. */
export interface Receipt extends Did {
  applied: boolean;
  project: { id: string; name?: string };
  /** Descript's revision before and after: what `--if-head` takes */
  head: { before: string; after: string };
  /** false: something changed and is not known to be saved */
  saved: boolean;
  /** how it was saved, by a command that can do either: by the editor server, which has the project open, or by itself */
  way?: "editor" | "direct";
  /** the History runs it left, oldest first */
  runs: string[];
  rows?: RowsAfter;
  /** why the rows could not be looked at again: whether a problem is fixed is not known */
  rowsUnread?: string;
  /** why it is not saved, or would not be */
  refused?: string[];
  /** what was asked for and is not done, each with the reason */
  notDone?: string[];
  /** what a command that works something out says of it, in the command's own form */
  table?: unknown;
  /** what is owed after it, in order */
  then: Step[];
  /** the command that takes back this write and nothing else */
  undo?: string;
  /** the command that takes back one row of a write that did several, with `<row>` for the `row` it gives that one */
  undoOne?: string;
  /** why no command does */
  noUndo?: string;
}

export const UNDONE = "an undo is taken back in the editor (redo, or its row in History)";

/** What is known of a command's writes when it ends. */
export interface Written extends Pick<Receipt, "project" | "head" | "saved" | "way" | "runs" | "rows" | "rowsUnread" | "notDone" | "table"> {
  did: Did;
  /** through the editor, whose undo it then is */
  open?: boolean;
  /** kinds of change its rows do not hold */
  left?: readonly string[];
  /** why nothing takes it back; without one, and without a run, nothing was recorded */
  noUndo?: string;
  /** what to do instead of `descript revert` */
  wayBack?: string;
  /** the command that takes back what is no edit of the project (an ignore) */
  undo?: string;
  then?: readonly Step[];
}

/** The receipt of what was written. An undo is offered only when it takes back all of it. */
export function receiptOf({ did, open = false, left = [], noUndo, wayBack, then = [], undo: given, notDone, ...of }: Written): Receipt {
  const undo = given ?? commandLine("revert", of.project.id, { flags: { ...(open ? { open: true } : {}), run: of.runs.map((r) => r.slice(0, 8)).join(",") } });
  const one = of.rows?.asked.some((a) => a.row !== undefined) ? { undoOne: commandLine("revert", of.project.id, { flags: { ...(open ? { open: true } : {}), row: "<row>" } }) } : {};
  const why = of.head.before === of.head.after ? undefined
    : noUndo ?? (!of.runs.length ? "not in History: nothing was recorded of it" : left.length ? `\`${undo}\` takes back only part of it (not ${left.join(", ")})` : undefined);
  return { applied: true, ...of, ...did, then: [...then], ...(why !== undefined ? { noUndo: [why, ...(wayBack ? [wayBack] : [])].join("; ") } : of.runs.length || given ? { undo, ...one } : {}), ...(notDone?.length ? { notDone } : {}) };
}

/** `--if-head <revision>`: a receipt's `after`, or the start of it. Refuses when the project is elsewhere. */
export function refuseUnlessHead(typed: string | undefined, now: string): void {
  if (typed !== undefined && typed !== now && (typed.length < 8 || !now.startsWith(typed))) throw new Refused(`--if-head ${typed}: the project is at ${now}. Nothing was written; look again`);
}

// ── what is owed ──────────────────────────────────────────────

/** The commands that carry a saved change into the episode's files. `episode`: its data.toml and the
 *  compositions with a draft; undefined when none is known to name the project. `carried`: what the
 *  command did of it itself. */
export function carrySteps(heard: readonly PlaceChange[], episode?: { dataToml: string; compositions: readonly string[] }, carried: { synced: boolean; pulled: readonly string[] } = { synced: false, pulled: [] }): Step[] {
  const file = episode?.dataToml ?? EPISODE;
  const steps: Step[] = [];
  if (!carried.synced && heard.some((h) => h.sequence !== undefined && (saysOther(h) || h.length[0] !== h.length[1]))) steps.push({ run: commandLine("sync", file), why: "the sequence's words changed: the transcript and the drafts cut from it do not say so yet" });
  for (const h of heard) {
    const { composition: c } = h;
    if (c === undefined || carried.pulled.includes(c) || (episode && !episode.compositions.includes(c))) continue;
    if (saysOther(h)) steps.push({ run: commandLine("pull", file, { flags: { composition: c } }), why: "its draft no longer says what it plays" });
  }
  return steps.length ? [...steps, { run: commandLine("check", file), why: "after the above: do the files and the project agree" }] : [];
}

// ── as lines ──────────────────────────────────────────────────

/** How many of a list are printed; the JSON has them all. */
const SHOWN = 8;
const few = (all: string[], what: string): string[] => (all.length <= SHOWN ? all : [...all.slice(0, SHOWN), `… and ${all.length - SHOWN} more ${what} (--json lists them)`]);
const short = (t: string): string => (t.length > 60 ? `${t.slice(0, 28)} … ${t.slice(-28)}` : t);
const t = formatTimeHundredths;
const span = ([a, b]: Span): string => `${t(a)}–${t(b)}`;
const stretch = (way: string, clock: string) => (x: Stretch): string => `    ${way} ${x.track ? `${x.track} ` : ""}${clock}${span(x.at)}${x.words ? ` “${short(x.words)}”` : ""}`;

function changeLines(h: PlaceChange): string[] {
  const [was, now] = h.length.map(t);
  const long = was === now ? now : `${was} → ${now}`;
  const clip = (c: ClipChange): string[] => [
    c.now ? `  ${c.clip} ${c.what}: ${c.now.map((n) => `${n.clip === c.clip ? "" : `${n.clip} `}${span(n.at)}, source ${span(n.source)}`).join("; ")}` : `  ${c.clip} gone: was ${c.was ? `${span(c.was.at)}, source ${span(c.was.source)}` : "?"}`,
    ...(c.lost ?? []).map(stretch("lost", "")), ...(c.gained ?? []).map(stretch("gained", "")),
  ];
  return [
    h.sequence !== undefined ? `sequence "${h.sequence}" ${long}` : `"${h.composition}" ${long}${h.length[0] === 0 ? " (new)" : h.length[1] === 0 ? " (gone)" : ""}`,
    ...few([...(h.lost ?? []).map(stretch("silent", "seq ")), ...(h.gained ?? []).map(stretch("heard again", "seq "))], "stretches"),
    ...few((h.clips ?? []).map((c) => clip(c).join("\n")), "clips").flatMap((l) => l.split("\n")),
    ...few((h.words ?? []).map((w) => `  ${[w.lost ? `lost “${short(w.lost)}”` : "", w.gained ? `gained “${short(w.gained)}”` : ""].filter(Boolean).join(", ")}`), "changes of its text"),
    ...(h.layers ?? []).map((l) => `  layer "${l.name}" at ${span(l.at)}`),
  ];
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
    `${r.applied ? "receipt" : "plan (nothing written)"} · ${r.project.name ? `"${r.project.name}" ` : ""}${r.project.id}`,
    ...head("head", [r.head.before === r.head.after ? `${r.head.after}${r.applied ? " (nothing changed)" : ""}` : `${r.head.before} → ${r.head.after}${r.saved ? "" : "  NOT known to be saved"}`]),
    ...head("way", r.way ? [{ editor: "through the editor, which has the project open", direct: "straight to Descript: the editor does not have it open" }[r.way]] : []),
    ...head("run", r.runs.length ? [r.runs.join(" ")] : []),
    ...head("heard", r.heard.length ? r.heard.flatMap(changeLines) : r.applied && r.head.before !== r.head.after && !r.also.length ? ["nothing plays differently"] : []),
    ...head("also", few(r.also, "changes")),
    ...head("refused", r.refused ?? []),
    ...head("not done", few(r.notDone ?? [], "reasons")),
    ...(rows ? head("rows", [
      ...rows.asked.map((a) => `${a.id} ${a.state}${a.row ? `  (row ${a.row})` : ""}${a.now ? `: still ${a.now.id === a.id ? "" : "there, as "}${rowLine(a.now)}` : ""}`),
      ...few(toRead(rows.new).map((n) => `NEW ${rowLine(n)}`), "new rows"),
      ...(toRead(rows.cleared).length ? [`also cleared: ${few(toRead(rows.cleared).map((c) => c.id), "rows").join(" ")}`] : []),
      `${toRead(rows.new).length ? "" : "no new row; "}${rows.open} open in this composition${infos(rows)}`,
    ]) : []),
    ...head("rows", r.rowsUnread === undefined ? [] : [`NOT rechecked: ${r.rowsUnread}`]),
    ...head("then", r.then.flatMap((s) => [s.run, `  ${s.why}`])),
    ...head("undo", r.undo ? [r.undo, ...(r.undoOne ? [`one of them alone, by its row above: ${r.undoOne}`] : [])] : r.noUndo ? [`none: ${r.noUndo}`] : []),
  ];
}
