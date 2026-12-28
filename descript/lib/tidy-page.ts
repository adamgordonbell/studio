/**
 * tidy-page.ts — the page `descript tidy --judge` writes, and the marks that come back from whoever read it.
 *
 *   in      the likes and rights that may be muted, the long pauses, the cuts where two thoughts run together
 *   out     the page; the marks file read, against what the page asked; which of the decisions were close
 *   owns    the words shown beside each, the hints, and what a part left out of the marks means: that it was not judged
 *   not     the edits (lib/tidy.ts), nor the rubrics (docs/filler-rubric.md, docs/pause-rubric.md)
 */
import { SENTENCE_END } from "./edit-points.js";
import type { ToMute } from "./filler-mutes.js";
import type { IdRow } from "./problem-loop.js";
import { pullComp } from "./comp-roundtrip/pull.js";
import type { Heard, HeardWord } from "./plays.js";
import type { ResolvedProject } from "./types.js";
import { wordsBeside } from "./pace.js";
import { formatTimeTenths } from "./utils.js";

export interface PauseItem { id: string; row: IdRow; at: number; to: number; leaves: number; context: string; hints: string[] }
/** `clip`: the one after the cut */
export interface SpaceItem { id: string; row: IdRow; at: number; clip: string; context: string; said: string }

const BEFORE = 12, AFTER = 8;

/** The words on each side of a place in the composition, the place marked, with "name:" wherever the speaker changes. */
export function besideGap(words: readonly HeardWord[], next: number, mark: string): string {
  const from = Math.max(0, next - BEFORE);
  const named = (list: readonly HeardWord[], first: number) => list.map((w, k) => `${(k === 0 && first === from) || (first + k > 0 && words[first + k - 1].speaker !== w.speaker) ? `${w.speaker}: ` : ""}${w.text}`).join(" ");
  return [named(words.slice(from, next), from), `**[${mark}]**`, named(words.slice(next, next + AFTER), next)].filter(Boolean).join(" ");
}

const QUOTE_END = /["”’][.,!?]?$/;
/** What stands at a pause, read off the words and the clips; "mid-thought" when nothing does. */
export function pauseHints(words: readonly HeardWord[], next: number, o: { heading?: string; cut: boolean }): string[] {
  const before = words[next - 1] as HeardWord | undefined, after = words[next] as HeardWord | undefined;
  const out = [
    ...(o.heading !== undefined ? [`the heading “${o.heading}” comes next`] : []),
    ...(before && QUOTE_END.test(before.text) ? ["a quote ends"] : []),
    ...(before && SENTENCE_END.test(before.text) ? ["sentence ends"] : []),
    ...(before && after && before.speaker !== after.speaker ? ["speaker changes"] : []),
  ];
  return [...(out.length ? out : ["mid-thought"]), ...(o.cut ? ["tape was cut out here"] : [])];
}

/** The headings of a composition, each at the time of the word after it. */
export function headingsOf(project: ResolvedProject, comp: string): { text: string; at: number }[] {
  const { map: { lines, words } } = pullComp(project, comp);
  return lines.flatMap((l, i) => {
    const next = "h" in l ? lines.slice(i + 1).find((x) => "w" in x) : undefined, at = next && "w" in next ? words[next.w[0]]?.c : undefined;
    return "h" in l && at !== undefined ? [{ text: l.h, at }] : [];
  });
}

type Clip = Heard["clips"][number];
/** The cuts: where two clips meet that do not go on from one another in the recording. */
const cutsOf = (clips: readonly Clip[]): { at: number; before: Clip; after: Clip }[] =>
  clips.slice(1).flatMap((after, i) => { const before = clips[i]; return after.start - before.end < 0.05 && (before.tau.audioSegment?.mediaRefId !== after.tau.audioSegment?.mediaRefId || Math.abs(after.source[0] - before.source[1]) > 0.02) ? [{ at: after.start, before, after }] : []; });
/** s — how near a cut is to what is said of it */
const BESIDE = 0.1;

/** The long pauses the lint lists, as the page asks of them. */
export function pausesToJudge(rows: readonly IdRow[], { words, clips }: Heard, headings: readonly { text: string; at: number }[]): PauseItem[] {
  const cuts = cutsOf(clips);
  return rows.filter((r) => r.rule === "tau-silence" && r.compTime != null).map((row) => {
    const at = row.compTime ?? 0, to = row.compTimeEnd ?? at, { next, after } = wordsBeside(words, { start: at, end: to });
    const heading = headings.find((h) => after && Math.abs(h.at - after.start) < 0.01)?.text;
    return {
      id: row.id, row, at, to, leaves: Math.max(0, to - at - (row.savedS ?? 0)), context: besideGap(words, next, "pause"),
      hints: pauseHints(words, next, { ...(heading === undefined ? {} : { heading }), cut: cuts.some((c) => c.at > at - BESIDE && c.at < to + BESIDE) }),
    };
  });
}

/** The cuts where two thoughts run together: one speaker's (`tau-run-on`), or two speakers' whose phrases touch at a cut of this
 *  composition. One `tau-tight-seam` that no cut is at plays as it was said. */
export function spacesToJudge(rows: readonly IdRow[], { words, clips }: Heard): SpaceItem[] {
  const cuts = cutsOf(clips), seen = new Set<string>();
  return rows.filter((r) => (r.rule === "tau-run-on" || r.rule === "tau-tight-seam") && r.compTime != null).flatMap((row) => {
    const from = row.compTime ?? 0, to = row.compTimeEnd ?? from, cut = cuts.find((c) => (row.rule === "tau-run-on" && row.tauId ? c.after.tau.id === row.tauId : c.at > from - BESIDE && c.at < to + BESIDE));
    if (!cut || seen.has(cut.after.tau.id)) return [];
    seen.add(cut.after.tau.id);
    const k = words.findIndex((w) => w.start >= cut.at - 0.01), same = cut.before.tau.audioSegment?.mediaRefId === cut.after.tau.audioSegment?.mediaRefId, gone = cut.after.source[0] - cut.before.source[1];
    const said = !same ? "from another recording" : gone > 0 ? `${sayLength(gone)} of tape cut out here` : `goes back ${sayLength(-gone)} on the tape`;
    return [{ id: row.id, row, at: cut.at, clip: cut.after.tau.id, context: besideGap(words, k < 0 ? words.length : k, "cut"), said: `${said}${row.rule === "tau-tight-seam" ? "; two speakers" : ""}` }];
  });
}
const sayLength = (s: number): string => (s < 60 ? `${s.toFixed(1)} s` : `${(s / 60).toFixed(1)} min`);

export interface Judged { mute: ToMute[]; pauses: PauseItem[]; spaces: SpaceItem[] }

/** The page: how to judge, the rubrics, then every candidate with its id, its words, and what is known of it. */
export function judgePage(o: Judged & { title: string; whole: string; fillerRubric: string; pauseRubric: string; standing: string[]; file: string; back: string }): string {
  const about = (m: ToMute) => [...(m.joined ? ["joined to the word before"] : []), ...(m.under ? ["under the other speaker"] : []), ...(m.keep ? [`keep? ${m.keep}`] : [])];
  const section = (name: string, lines: string[], rubric?: string) => (lines.length ? ["", `## ${name}`, "", ...(rubric ? [rubric.trim(), ""] : []), ...lines] : []);
  const marks = { page: o.file, mute: ["<id>"], keep: ["<id>"], space: ["<id>"], close: [{ id: "<id>", why: "<a few words>" }] };
  return [
    `# ${o.title}`, "",
    "**Read the whole cut before you judge any of this**, start to end, as a listener would hear it. What a pause or a “like” does depends on what the passage means: what was asked, what is about to be answered, whose words these are. The words below are there to find each place, not to judge it from.", "",
    `The whole cut: \`${o.whole}\``, "",
    ...o.standing.map((r) => `- ${r}`), "",
    "Your decisions are made as they stand; the editor listens to the result once, from start to end. So decide every one, and name in `close` the few you were in two minds about: they are listed with their times, to be checked by ear.", "",
    "Write a marks file:", "", "```json", JSON.stringify(marks, null, 2), "```", "",
    "- `mute`: the likes and rights to silence. The others stay.",
    "- `keep`: the long pauses to leave. **Every other pause on this page is shortened.**",
    "- `space`: the cuts where two thoughts run together that need room. The others stay.",
    "- `close`: any of the ids on this page, whichever way you decided, that could have gone the other way.",
    "- A part you leave out is not judged, and nothing is done about it. An empty list is an answer: none of them.",
    "- What you leave as it is, is remembered, and is not asked again.", "",
    o.back,
    ...section(`Likes and rights (${o.mute.length}): which to mute`, o.mute.map((m) => `- \`${m.id}\` ${formatTimeTenths(m.at)} ${m.context}${about(m).length ? ` — *${about(m).join("; ")}*` : ""}`), o.fillerRubric),
    ...section(`Long pauses (${o.pauses.length}): which to keep`, o.pauses.map((p) => `- \`${p.id}\` ${formatTimeTenths(p.at)} · ${(p.to - p.at).toFixed(1)} s → ${p.leaves.toFixed(1)} s · ${p.context} — *${p.hints.join(", ")}*`), o.pauseRubric),
    ...section(`Two thoughts run together (${o.spaces.length}): which need room`, o.spaces.map((s) => `- \`${s.id}\` ${formatTimeTenths(s.at)} · ${s.context} — *${s.said}*`)), "",
  ].join("\n");
}

/** What came back. A part that was not judged is not there. `read`: the ids on the page it was judged from. */
export interface Marks { mute?: string[]; keep?: string[]; space?: string[]; close: Map<string, string>; page?: string; read?: ReadonlySet<string> }

const PARTS = ["mute", "keep", "space", "close"] as const;
export function readMarks(raw: unknown, said: string): Marks {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(`${said} is not {"mute": [ids], "keep": [ids], "space": [ids]}`);
  const given = raw as Record<string, unknown>, odd = Object.keys(given).filter((k) => k !== "page" && !(PARTS as readonly string[]).includes(k));
  if (odd.length) throw new Error(`${said}: no part is called ${odd.map((k) => `"${k}"`).join(", ")} (${PARTS.join(", ")}, page)`);
  const list = (k: (typeof PARTS)[number]) => {
    const v = given[k];
    if (v === undefined) return undefined;
    if (!Array.isArray(v)) throw new Error(`${said}: "${k}" is not a list of ids`);
    return v.map((x: unknown): [string, string] => {
      const { id, why } = (typeof x === "object" && x !== null ? x : { id: x }) as { id?: unknown; why?: unknown };
      if (typeof id !== "string" || !id) throw new Error(`${said}: "${k}" is not a list of ids`);
      return [id, typeof why === "string" ? why : ""];
    });
  };
  if (given.page !== undefined && typeof given.page !== "string") throw new Error(`${said}: "page" is the file the ids are from`);
  const ids = (k: "mute" | "keep" | "space") => { const l = list(k); return l && { [k]: [...new Set(l.map(([id]) => id))] }; };
  const marks: Marks = { ...ids("mute"), ...ids("keep"), ...ids("space"), close: new Map(list("close")), ...(given.page === undefined ? {} : { page: given.page }) };
  if (!marks.mute && !marks.keep && !marks.space) throw new Error(`${said} judges nothing: it has none of "mute", "keep" and "space"`);
  return marks;
}
/** The ids a page asked about. */
export const idsOnPage = (page: string): Set<string> => new Set([...page.matchAll(/^- `([^`\s]+)` /gm)].map((m) => m[1]));

/** One decision that could have gone the other way: what was done, and why it is worth an ear. */
export interface Close { id: string; at: number; words: string; done: string; why: string }
/** Those the judge named, and those where what was done goes against what the page said of it. */
export function closeCalls(j: Judged, made: { muted: ReadonlySet<string>; shortened: ReadonlySet<string>; spaced: ReadonlySet<string> }, marks: Pick<Marks, "mute" | "keep" | "space" | "close">): Close[] {
  const out: Close[] = [];
  const add = (id: string, at: number, words: string, done: string, own?: string) => {
    const said = marks.close.get(id), why = [...(said === undefined ? [] : [said || "the judge called it close"]), ...(own === undefined ? [] : [own])];
    if (why.length) out.push({ id, at, words, done, why: why.join("; ") });
  };
  for (const m of marks.mute ? j.mute : []) {
    const gone = made.muted.has(m.id);
    add(m.id, m.at, m.sentence, gone ? "muted" : "left", gone ? m.keep ?? (m.joined ? "joined to the word before: the cut-off may be heard" : undefined) : undefined);
  }
  for (const p of marks.keep ? j.pauses : []) {
    const short = made.shortened.has(p.id), strong = p.hints.find((h) => h.startsWith("the heading") || h === "a quote ends");
    add(p.id, p.at, p.context.replace(/\*\*/g, ""), short ? `shortened from ${(p.to - p.at).toFixed(1)} s to ${p.leaves.toFixed(1)} s` : `kept, ${(p.to - p.at).toFixed(1)} s`, short ? strong : p.hints[0] === "mid-thought" ? "kept in the middle of a thought" : undefined);
  }
  for (const s of marks.space ? j.spaces : []) add(s.id, s.at, s.context.replace(/\*\*/g, ""), made.spaced.has(s.id) ? "given room" : "left close");
  return out.sort((a, b) => a.at - b.at);
}
