/**
 * lib/episode/live-walk.ts — the parts of `descript live-walk` (scripts/live-walk-stages.ts) that need no
 * project: which stages there are, what each command's output says, and what is taken out of the draft
 * and put back. Texts in, answers out; nothing here reads a file or starts a command.
 */
import { draftModel, parseAnchorTime, type DraftModelLine } from "../build/draft-model.js";
import { HESITATIONS } from "../filler-detect.js";
import { getOrMake } from "../maps.js";
import { wordKeys } from "../word-key.js";
import { labelledLines } from "./sources.js";
import type { Follow } from "./walk-edits.js";

// ─── the stages ──────────────────────────────────────────────────────────────

interface StageRow {
  name: string;
  runs: string;
  asserts: string;
  /** the limit on all its commands together */
  minutes: number;
}

/** In order. Each has its commands in scripts/live-walk-stages.ts, by name. */
export const STAGES = [
  { name: "create", runs: "create --from the source: the interview recordings", asserts: "a new project, not the source; its id and its sequence's name", minutes: 10 },
  { name: "add-media", runs: "add-media --from the source: the narration recording", asserts: "the narration is a sequence of the same project", minutes: 10 },
  { name: "data-toml", runs: "writes data.toml", asserts: "it loads as two sequences, the second one unlabelled", minutes: 1 },
  { name: "spread", runs: "edit spread-crosstalk", asserts: "saved, or nothing to spread", minutes: 20 },
  { name: "dump", runs: "dump --sequence, each sequence", asserts: "the interview is all labelled lines, the narration all bare ones", minutes: 10 },
  { name: "fix-words", runs: "replace-sequence-transcript, then sync", asserts: "the corrected words are in narration.md, which is the sequence's text; and in transcript.md a merge, a split and a word beside the other speaker's short turn", minutes: 15 },
  { name: "label", runs: "label --no-imprint", asserts: "every track has its labels", minutes: 30 },
  { name: "build", runs: "build --draft", asserts: "saved, and the composition is in data.toml", minutes: 30 },
  { name: "in-step", runs: "check, pull, check, pull, apply (dry)", asserts: "the first check fails on as many words as the build said it plays otherwise than the draft, and names pull (or holds, when it said none); after the pull check holds, and the second pull and apply have nothing to do", minutes: 15 },
  { name: "cut-narration", runs: "apply --apply on a draft without its first and last narration paragraph; check", asserts: "saved with no clip moved, and check holds", minutes: 15 },
  { name: "add-narration", runs: "apply with the two paragraphs back; check; pull", asserts: "they go in as new lines with no clip moved, check holds, pull has nothing to do", minutes: 20 },
  { name: "headings", runs: "apply --apply on a draft with its first heading reworded, one added and one taken out; check; pull", asserts: "the plan lists those three headings and moves no clip, check holds, pull has nothing to do", minutes: 15 },
  { name: "pick-take", runs: "apply (dry) with a paragraph the narration says more than once; apply --apply with the {@t} of the last take named; check; pull", asserts: "the dry run names the place it chose and the others; then no clip is moved, check holds, and pull has nothing to do and leaves the {@t}. Skipped when nothing is said twice", minutes: 15 },
  { name: "pin-interview", runs: "apply (dry) with a new interview line that is said more than once; apply --apply with the {@t} of the first place named; check; pull; the same with its {@t} changed to the last", asserts: "the dry run names the place it chose and the others; no clip is moved, check holds, pull has nothing to do. Skipped when nothing is said twice", minutes: 30 },
  { name: "hand-cut", runs: "edit-comp --apply, removing the clip of one interview line; apply --apply on the draft as it was; pull; check; pull", asserts: "apply refuses and names the words cut, though it was given no flag; the pull takes them out of the draft and changes no other line but for a {@t}, check holds, the second pull has nothing to do. Skipped when no clip is one whole interview line", minutes: 20 },
  { name: "reorder", runs: "apply --apply on a draft whose first interview line is its last; check; pull; comp-pull", asserts: "check holds, pull has nothing to do. How many moves and clips there are is only told", minutes: 20 },
  { name: "typed-text", runs: "typing in the script, each saved as the app writes it: new words, a word corrected before and after it is aligned, words deleted, a line typed over its clip, two words made one, words given to the other speaker; after each check, and what it names", asserts: "check holds at once for what is not heard and leaves the draft as it was, and names pull, apply or sync for the rest; then it holds, the draft says what is heard, and pull and apply have nothing to do", minutes: 40 },
  { name: "fuzz", runs: "--fuzz: an edit drawn at random, of the draft or of the composition, then the command check names", asserts: "check holds, and the draft says what is heard; or the edit is refused with a reason, and nothing was changed", minutes: 15 },
  { name: "teardown", runs: "delete, after reading the project's title", asserts: "the title says sandbox; the project is deleted", minutes: 5 },
] as const satisfies readonly StageRow[];

export type StageName = (typeof STAGES)[number]["name"];
/** The stages of the walk itself: the teardown comes after any of them, and `--fuzz` has its own steps in place of the last ones. */
export type WalkStage = Exclude<StageName, "fuzz" | "teardown">;

/** The stages from one to another, both included. Throws on a name that is none, or an empty range. */
export function stagesBetween(from?: string, until?: string): WalkStage[] {
  const names = STAGES.map((s) => s.name).filter((n): n is WalkStage => n !== "fuzz" && n !== "teardown");
  const at = (name: string | undefined, none: number): number => {
    if (name === undefined) return none;
    const i = names.findIndex((n) => n === name);
    if (i < 0) throw new Error(`no stage "${name}" (there are: ${names.join(", ")})`);
    return i;
  };
  const [a, b] = [at(from, 0), at(until, names.length - 1)];
  if (a > b) throw new Error(`stage "${from}" comes after "${until}"`);
  return names.slice(a, b + 1);
}

// ─── what may be printed ─────────────────────────────────────────────────────

/** `text` without the lines that may hold a credential. */
export const withoutSecrets = (text: string): string => text.split("\n").filter((l) => !/jwt|token|bearer/i.test(l)).join("\n");

export const lastLines = (text: string, n: number): string => text.trimEnd().split("\n").slice(-n).join("\n");

// ─── what the commands say ───────────────────────────────────────────────────

const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";

/** What `create` made: the project's id, also when a later step of it failed and left the project
 *  there, and the name of its sequence. No id when nothing was made, or it was deleted again. */
export function createdProject(out: string): { id?: string; sequence?: string } {
  if (/^\s*Project deleted\.$/m.test(out)) return {};
  const id = new RegExp(`^(?:ID:|\\s*Created:) (${UUID})\\b`, "m").exec(out)?.[1];
  const sequence = /^\s*Combined ref: "(.+)" \([0-9a-f]+\)$/m.exec(out)?.[1];
  return { ...(id ? { id } : {}), ...(sequence ? { sequence } : {}) };
}

/** Does `descript check` hold? `labels`: the tracks' labels are all today's (a note of the check, which holds
 *  without them). A link that was not checked does not hold. */
export function checkHolds({ code, out }: { code: number | null; out: string }): { holds: boolean; labels: boolean; broken: string[] } {
  const rows = [...out.matchAll(/^(ok {2}|FAIL|warn|skip) {2}(\S.*?) {2}/gm)].map(([, verdict, link]) => ({ verdict, link }));
  const broken = rows.filter((r) => r.verdict === "FAIL" || r.verdict === "skip").map((r) => r.link);
  const labels = rows.some((r) => r.link === "labels current" && r.verdict.trim() === "ok");
  return { holds: code === 0, labels, broken: code === 0 ? [] : broken };
}

/** What `check` prints of a link that does not hold, with the row's lines; "" when it does. */
const brokenRow = (out: string, link: "sequence = transcript" | "composition = draft"): string => new RegExp(`^FAIL {2}${link} .*(?:\\n(?:\\s{8,}).*)*`, "m").exec(out)?.[0] ?? "";

/** Does `check` say that a composition's draft is to follow it, and the pull that makes it? So it does
 *  straight after a build, and after an edit of the composition (`fixFor`, cli/check-rows.ts). */
export const namesPull = (out: string): boolean => /`descript pull [^`]+` makes the draft follow it/.test(brokenRow(out, "composition = draft"));

/** The command `check` names to put an episode in step: the first in the row of the first link that does not hold,
 *  by the order the work flows, that is not only to look (`--dry-run`). */
export const commandNamed = (out: string): Follow | undefined =>
  /`descript (sync|pull|apply) (?![^`]*--dry-run)[^`]+`/.exec(brokenRow(out, "sequence = transcript") || brokenRow(out, "composition = draft"))?.[1] as Follow | undefined;

/** How many words a composition plays otherwise than its draft, as `build` says when it is done and `check`
 *  on the row of that link; 0 when neither names any. */
export const wordsOff = (out: string): number => Number(/^(?:⚠ \d+ line\(s\) of the draft are not what|FAIL {2}composition = draft ).*?, (\d+) word\(s\): /m.exec(out)?.[1] ?? 0);

/** The places `descript apply` names for each new line it had to guess the place of: its line in the
 *  draft, the time in seconds it would play, and all of them in time order. */
export function offeredTakes(out: string): { line: number; at: number; takes: number[] }[] {
  return [...out.matchAll(/^\s*⚠ line (\d+): ".*" is played from ([\d:.]+), .*\(also at ([^)]*)\)/gm)].map(([, line, at, others]) => {
    const [first, ...rest] = [at, ...(others.match(/\d+(?::\d+)*\.\d+/g) ?? [])].map(parseAnchorTime);
    return { line: Number(line), at: first, takes: [first, ...rest].sort((a, b) => a - b) };
  });
}

/** What an apply says it does to the clips. */
export interface AppliedPlan {
  /** words */
  deleted: number;
  /** stretches of the recording */
  restored: number;
  /** clips, each of these */
  moves: number;
  recut: number;
  removed: number;
  created: number;
}

/** The plan line of `descript apply`; undefined when it printed none. */
export function appliedPlan(out: string): AppliedPlan | undefined {
  const m = /^\s*(\d+) word\(s\) deleted · (\d+) restored span\(s\) · (\d+) move\(s\) · (\d+) clip\(s\) re-cut · (\d+) removed · (\d+) created$/m.exec(out);
  if (!m) return undefined;
  const [deleted, restored, moves, recut, removed, created] = m.slice(1).map(Number);
  return { deleted, restored, moves, recut, removed, created };
}

export const describePlan = (p: AppliedPlan): string =>
  `${p.deleted} words deleted, ${p.restored} restored spans, ${p.moves} moves, ${p.recut} re-cut, ${p.removed} removed, ${p.created} created`;

/** The headings an apply says it changes, in its own words, one a line. Empty when it lists none. */
export function headingChanges(out: string): string[] {
  const list = /^\s*\d+ heading\(s\) made the draft's:\n((?:\s*heading ".*\n)*)/m.exec(out)?.[1] ?? "";
  return list.split("\n").map((l) => l.trim()).filter(Boolean);
}

/** The words an apply that refuses says were cut from the composition since it was in step with the draft,
 *  each with its line of the draft. Empty for any other output. */
export function handCuts(out: string): { line: number; words: string }[] {
  const list = /^ {2}in the composition:\n((?: {3}.*\n)*)/m.exec(out)?.[1] ?? "";
  return [...list.matchAll(/^ {3}line (\d+): cut "(.*?)"(?:$|[;,])/gm)].map(([, line, words]) => ({ line: Number(line), words }));
}

/** A clip as `descript edit-comp --list` prints it: the id an edit names it by, and its words, of which a
 *  long one's are cut short (`whole` is false then). */
export interface ListedClip {
  clip: string;
  words: string;
  whole: boolean;
}

/** The clips that have words, in playing order. */
export function clipsListed(out: string): ListedClip[] {
  return [...out.matchAll(/^\s*#\s*\d+ {2}(\S+) +[\d:.]+ +\S+ +[\d.]+s {2}(?: {2}\[.*?\])? {2}(\S.*)$/gm)].map(([, clip, words]) =>
    words.endsWith("…") ? { clip, words: words.replace(/\s*\S*…$/, ""), whole: false } : { clip, words, whole: true });
}

/** How many clips `descript comp-pull` found in the composition. */
export function clipsPulled(out: string): number | undefined {
  const n = /^Pulled ".*" from ".*": \d+ words, \d+ lines, (\d+) clips$/m.exec(out)?.[1];
  return n === undefined ? undefined : Number(n);
}

// ─── the episode's files ─────────────────────────────────────────────────────

export const TRANSCRIPT = "transcript.md";
export const NARRATION = "narration.md";

export function dataToml({ projectId, interview, narration }: { projectId: string; interview: string; narration: string }): string {
  const q = (s: string) => JSON.stringify(s); // a TOML basic string
  return `[descript]
project_id = ${q(projectId)}

[[descript.sequence]]
name = ${q(interview)}
transcript = ${q(TRANSCRIPT)}

[[descript.sequence]]
name = ${q(narration)}
transcript = ${q(NARRATION)}
unlabelled = true
`;
}

/** How many lines have a speaker's label, and how many are bare. */
export function lineKinds(markdown: string): { labelled: number; bare: number } {
  const { lines } = draftModel(markdown);
  const labelled = lines.filter((l) => labelledLines(l) !== undefined).length;
  return { labelled, bare: lines.length - labelled };
}

export interface Fix {
  from: string;
  to: string;
}

/** The fixes whose words are in the text, and the text with them made. */
export function fixWords(text: string, fixes: readonly Fix[]): { text: string; made: Fix[] } {
  const made = fixes.filter((f) => text.includes(f.from));
  return { text: made.reduce((t, f) => t.replaceAll(f.from, f.to), text), made };
}

/**
 * Three edits of a dumped interview, each of words the draft does not have, so that no tape line of it
 * stops matching: two words made one, one made two, and a word changed next to a turn of a word or two
 * by the other speaker, which is where people talk at once. A kind the interview has no place for is not made.
 */
export function interviewEdits(transcript: string, draft: string): { text: string; made: (Fix & { kind: "merge" | "split" | "beside" })[] } {
  const turns = transcript.split("\n").map((line) => {
    const label = /^> ?([^:]{1,40}): */.exec(line);
    return { line, who: label?.[1], from: label?.[0].length ?? 0, words: label ? line.slice(label[0].length).trim().split(/\s+/) : [] };
  });
  const said = turns.filter((t) => t.who !== undefined);
  const plain = (w: string | undefined, least: number): w is string => w !== undefined && new RegExp(`^[a-z]{${least},}$`).test(w);
  const free = (words: string): boolean => timesSaid(transcript, words) === 1 && timesSaid(draft, words) === 0;
  const made: ReturnType<typeof interviewEdits>["made"] = [], used = new Set<(typeof said)[number]>();
  /** One edit a turn, of `from` where it stands between the words beside it. */
  const make = (kind: (typeof made)[number]["kind"], turn: (typeof said)[number], from: string, to: string): boolean => {
    const at = ` ${turn.line.slice(turn.from)} `.indexOf(` ${from} `);
    if (at < 0 || used.has(turn) || !free(from) || timesSaid(transcript, to) > 0) return false;
    turn.line = turn.line.slice(0, turn.from + at) + to + turn.line.slice(turn.from + at + from.length);
    used.add(turn);
    made.push({ kind, from, to });
    return true;
  };
  // the merge and the split in the middle of a long turn, away from the other speaker
  const inside = said.filter((t) => t.words.length >= 20).map((t) => ({ t, middle: t.words.slice(8, -8) }));
  said.some((t, i) => {
    const short = said[i + 1], last = t.words.at(-1)?.replace(/[.,?!]+$/, "");
    if (!short || short.who === t.who || short.words.length > 2 || said[i + 2]?.who !== t.who || !plain(last, 4)) return false;
    const end = t.words.at(-1)?.slice(last.length) ?? "";
    return make("beside", t, last + end, `${last}${last.at(-1)}${end}`);
  });
  inside.some(({ t, middle }) => middle.some((w, i) => plain(w, 4) && plain(middle[i + 1], 4) && make("merge", t, `${w} ${middle[i + 1]}`, w + middle[i + 1])));
  inside.some(({ t, middle }) => middle.some((w) => plain(w, 8) && make("split", t, w, `${w.slice(0, 4)} ${w.slice(4)}`)));
  return { text: turns.map((t) => t.line).join("\n"), made };
}

/** How often the words are said in the text, whatever its capitals, punctuation and line breaks. */
export const timesSaid = (text: string, words: string): number => ` ${wordKeys(text).join("  ")} `.split(` ${wordKeys(words).join("  ")} `).length - 1;

// ─── the draft's narration, out and back in ──────────────────────────────────

/** A paragraph taken out: its text with the blank lines after it, and where it goes back in the cut draft. */
interface Removed {
  at: number;
  text: string;
}

/** A draft without its first and its last narration paragraph, and the two. */
export interface Cut {
  draft: string;
  removed: [Removed, Removed];
}

const narrationLines = (draft: string): DraftModelLine[] => draftModel(draft).lines.filter((l) => labelledLines(l) === undefined && l.pieces.length > 0);

/** A line of the draft as whole lines of the file: with a comment that opens or ends beside it, and the
 *  blank lines after it. */
function wholeLines(draft: string, l: Pick<DraftModelLine, "range" | "comments">): { start: number; end: number; text: string } {
  const start = draft.lastIndexOf("\n", Math.min(l.range.start, ...l.comments.map((c) => c.start)) - 1) + 1;
  const last = Math.max(l.range.end, ...l.comments.map((c) => c.end));
  const end = last + (/^[^\n]*\n?(?:[ \t]*\n)*/.exec(draft.slice(last))?.[0].length ?? 0);
  return { start, end, text: draft.slice(start, end) };
}

export function removeEnds(draft: string): Cut {
  const lines = narrationLines(draft);
  if (lines.length < 2) throw new Error(`the draft has ${lines.length} narration paragraph(s), and the walk takes out the first and the last`);
  const [a, b] = [lines[0], lines[lines.length - 1]].map((l) => wholeLines(draft, l));
  const cut = draft.slice(0, a.start) + draft.slice(a.end, b.start) + draft.slice(b.end);
  const [was, is] = [lineKinds(draft), lineKinds(cut)];
  if (narrationLines(cut).length !== lines.length - 2 || is.labelled !== was.labelled) throw new Error("the first and last narration paragraphs do not come out on their own: put a blank line around each");
  return { draft: cut, removed: [{ at: a.start, text: a.text }, { at: b.start - a.text.length, text: b.text }] };
}

/** The cut draft with the two paragraphs back where they were. `draft` is the file as it is now. */
export function restoreEnds(draft: string, { draft: cut, removed: [first, last] }: Cut): string {
  if (draft !== cut) throw new Error("the draft was edited since the paragraphs were taken out of it");
  const putIn = (text: string, r: Removed): string => text.slice(0, r.at) + r.text + text.slice(r.at);
  return putIn(putIn(draft, last), first);
}

const lineAt = (draft: string, line: number): DraftModelLine => {
  const l = draftModel(draft).lines.find((x) => x.first === line);
  if (!l) throw new Error(`no paragraph starts on line ${line} of the draft`);
  return l;
};

/** The draft with a `{@t}` at the end of the paragraph that starts on `line` (from 1). */
export function pinTake(draft: string, line: number, seconds: number): string {
  const l = lineAt(draft, line);
  if (l.anchor) throw new Error(`line ${line} of the draft has a {@t} already`);
  return `${draft.slice(0, l.range.end)} {@${seconds.toFixed(2)}}${draft.slice(l.range.end)}`;
}

/** The time the `{@t}` on `line` names; undefined when it has none. */
export const pinOn = (draft: string, line: number): number | undefined => lineAt(draft, line).anchor?.seconds;

/** The draft with the `{@t}` on `line` naming another time. */
export function changePin(draft: string, line: number, seconds: number): string {
  const { anchor } = lineAt(draft, line);
  if (!anchor) throw new Error(`line ${line} of the draft has no {@t} to change`);
  return `${draft.slice(0, anchor.range.start)}{@${seconds.toFixed(2)}}${draft.slice(anchor.range.end)}`;
}

// ─── the draft's headings ────────────────────────────────────────────────────

const saidLines = (draft: string): DraftModelLine[] => draftModel(draft).lines.filter((l) => l.pieces.length > 0);

/** So many words are on the tape once, whatever line is before them. */
const PLAIN_WORDS = 8;

/** A draft with three edits of its headings, and the texts of the headings they are about. */
export interface HeadingEdits {
  draft: string;
  reworded: { from: string; to: string };
  /** `before`: the words it stands before */
  added: { text: string; before: string };
  removed: string;
}

/**
 * The first heading reworded, one added before the line nearest the middle that can take it, one other
 * taken out. A heading makes the build forget where the interview's speakers were, so one goes in or out
 * only where the next line of each speaker is found without that: a long one, or one with a `{@t}`.
 */
export function editHeadings(draft: string): HeadingEdits {
  const { headings } = draftModel(draft), lines = saidLines(draft);
  // a heading's place is how many lines come before it
  const places = headings.map((h) => lines.filter((l) => l.first < h.line).length);
  const plain = (from: number): boolean => {
    const next = places.find((p) => p > from) ?? lines.length;
    const heard = new Set<string>();
    return lines.slice(from, next).every((l) => {
      const who = labelledLines(l);
      if (who === undefined || heard.has(who)) return true;
      heard.add(who);
      return l.anchor !== undefined || l.pieces[0].words.length >= PLAIN_WORDS;
    });
  };
  if (headings.length < 2) throw new Error(`the draft has ${headings.length} heading(s), and the walk rewords the first and takes out another`);
  const out = headings.findIndex((_, i) => i > 0 && places[i] < lines.length && places.filter((p) => p === places[i]).length === 1 && plain(places[i]));
  if (out < 0) throw new Error("the draft has no heading but the first that stands alone before a line the walk can find without it");
  const middle = lines.length / 2;
  const [into] = lines.map((_, i) => i).filter((i) => i > 0 && !places.includes(i) && plain(i)).sort((a, b) => Math.abs(a - middle) - Math.abs(b - middle));
  if (into === undefined) throw new Error("the draft has no line without a heading that the walk could put one before");

  const [first] = headings, gone = headings[out], line = lines[into];
  const reworded = { from: first.text, to: `${first.text}, reworded` };
  const added = { text: "A heading of the live walk", before: line.pieces[0].words.slice(0, 6).map((w) => w.text).join(" ") };
  const cut = wholeLines(draft, { range: gone.range, comments: [] });
  const at = wholeLines(draft, line).start;
  const edits = [
    { start: first.range.start, end: first.range.end, text: reworded.to },
    { start: cut.start, end: cut.end, text: "" },
    { start: at, end: at, text: `## ${added.text}\n\n` },
  ].sort((a, b) => b.start - a.start);
  const edited = edits.reduce((text, e) => text.slice(0, e.start) + e.text + text.slice(e.end), draft);

  const want = headings.flatMap((h, i) => (i === 0 ? [reworded.to] : i === out ? [] : [h.text]));
  want.splice(places.filter((p, i) => i !== out && p <= into).length, 0, added.text);
  const words = (text: string): string => saidLines(text).map((l) => l.pieces.map((p) => p.text).join(" ")).join("\n");
  if (draftModel(edited).headings.map((h) => h.text).join("\n") !== want.join("\n") || words(edited) !== words(draft)) {
    throw new Error("the draft's headings cannot be edited on their own: put a blank line around each");
  }
  return { draft: edited, reworded, added, removed: gone.text };
}

// ─── words said more than once ───────────────────────────────────────────────

/** Words a transcript has more than once, as it has them the first time. */
export interface SaidAgain {
  words: string;
  /** as the transcript's label has it; undefined in a narration's */
  speaker?: string;
  times: number;
  /** the draft says them already */
  inDraft: boolean;
}

/** More words than are said in the minute after a line, where the build looks first and takes the first
 *  place it finds. */
const MINUTE = 250;
/** Two places nearer than this are one passage said over. */
const APART = 40;
/** no more places than apply names */
const PLACES = 4;

/**
 * A run of `least` to `most` words one speaker says two to four times, the longest there is: inside one
 * sentence, with no hesitation in it, and no time of it in the minute after a speaker's last line in the
 * draft, for there the build would take it without asking. One the draft does not say yet comes before
 * one it does. Undefined when there is none.
 */
export function saidAgain(transcript: string, draft: string, { least, most }: { least: number; most: number }): SaidAgain | undefined {
  const interview = lineKinds(transcript).labelled > 0;
  const pieces: { who: string; speaker?: string; words: { norm: string; text: string; start: number; end: number; at: number }[] }[] = [];
  let count = 0;
  for (const l of saidLines(transcript)) {
    for (const p of l.pieces) {
      pieces.push({ who: labelledLines(l) ?? "", ...(l.speaker === undefined ? {} : { speaker: l.speaker }), words: p.words.map((w) => ({ norm: w.norm, text: w.text, ...w.range, at: count++ })) });
    }
  }

  // where the speakers' last lines in the draft end, in words of the transcript
  const last = new Map(saidLines(draft).filter((l) => (labelledLines(l) !== undefined) === interview).map((l) => [labelledLines(l) ?? "", l.pieces[l.pieces.length - 1].words.slice(-6).map((w) => w.norm)]));
  const ends = pieces.flatMap(({ who, words }) => {
    const tail = last.get(who);
    return tail?.length ? words.filter((_, i) => tail.every((n, k) => words[i - tail.length + 1 + k]?.norm === n)).map((w) => w.at) : [];
  });
  const followsLast = (at: number): boolean => ends.some((e) => at > e - APART && at < e + MINUTE);

  let said: SaidAgain | undefined;
  for (let n = most; n >= least; n--) {
    const runs = new Map<string, { at: number; words: string; speaker?: string }[]>();
    for (const { who, speaker, words } of pieces) {
      for (let i = 0; i + n <= words.length; i++) {
        const run = words.slice(i, i + n);
        if (run.some((w, k) => HESITATIONS.has(w.norm) || (k < n - 1 && /[.?!…]["”’')]*$/.test(w.text)))) continue;
        getOrMake(runs, `${who}|${run.map((w) => w.norm).join(" ")}`, () => []).push({ at: run[0].at, words: transcript.slice(run[0].start, run[n - 1].end), ...(speaker === undefined ? {} : { speaker }) });
      }
    }
    for (const of of runs.values()) {
      if (of.length < 2 || of.length > PLACES || of.some((r, i) => followsLast(r.at) || (i > 0 && r.at - of[i - 1].at < APART))) continue;
      const { words, speaker } = of[0];
      const found: SaidAgain = { words: words.replace(/\s+/g, " "), ...(speaker === undefined ? {} : { speaker }), times: of.length, inDraft: timesSaid(draft, words) > 0 };
      if (!found.inDraft) return found;
      said ??= found;
    }
  }
  return said;
}

/** A draft with one line more, and the file line it is on (from 1). */
export interface Added {
  draft: string;
  line: number;
}

const putLine = (draft: string, at: number, text: string): Added => {
  const before = draft.slice(0, at).trimEnd(), after = draft.slice(at).trimStart();
  return { draft: `${before}\n\n${text}\n${after && `\n${after}`}`, line: before.split("\n").length + 2 };
};

/** The words as a bare paragraph at the end of the draft. */
export const addParagraph = (draft: string, words: string): Added => putLine(draft, draft.length, words);

/** The words as a line of `speaker`, after the last interview line of the draft. */
export function addInterviewLine(draft: string, speaker: string, words: string): Added {
  const last = saidLines(draft).filter((l) => labelledLines(l) !== undefined).at(-1);
  if (!last) throw new Error("the draft has no interview line");
  return putLine(draft, wholeLines(draft, last).end, `> ${speaker}: ${words}`);
}

/** The draft with its first interview line at the very end, and that line's words. */
export function firstToEnd(draft: string): { draft: string; words: string } {
  const lines = saidLines(draft), first = lines.find((l) => labelledLines(l) !== undefined);
  if (!first) throw new Error("the draft has no interview line");
  const { start, end, text } = wholeLines(draft, first);
  const moved = putLine(draft.slice(0, start) + draft.slice(end), draft.length, text.trimEnd()).draft;
  const words = (ls: readonly DraftModelLine[]): string => ls.map((l) => l.pieces.map((p) => p.text).join(" ")).join("\n");
  if (words(saidLines(moved)) !== words([...lines.filter((l) => l !== first), first])) throw new Error("the first interview line does not come out on its own: put a blank line around it");
  return { draft: moved, words: first.pieces.map((p) => p.text).join(" ... ") };
}

/** So many words tell a line from every other. */
const TELLING = 6;
const opening = (words: string): string => wordKeys(words).slice(0, TELLING).join(" ");

/** The shortest interview line that is one clip of its own. It has a line before it and one after with no
 *  heading between, so that no marker is on its clip, and the draft says its first words once. */
export function lineOfOneClip(draft: string, clips: readonly ListedClip[]): { clip: string; line: number; words: string } | undefined {
  const { headings } = draftModel(draft), lines = saidLines(draft), key = (text: string) => ` ${wordKeys(text).join(" ")} `;
  const found = lines.flatMap((l, i) => {
    const before = lines[i - 1] as DraftModelLine | undefined, after = lines[i + 1] as DraftModelLine | undefined;
    if (labelledLines(l) === undefined || !before || !after || l.pieces.length !== 1 || l.pieces[0].words.length < TELLING) return [];
    const words = l.pieces[0].text;
    if (headings.some((h) => h.line > before.first && h.line < after.first) || timesSaid(draft, opening(words)) !== 1) return [];
    const at = clips.flatMap((c, k) => (opening(c.words) === opening(words) && (c.whole ? key(c.words) === key(words) : key(words).startsWith(key(c.words))) ? [k] : []));
    if (at.length !== 1) return [];
    // a clip cut short may be only the start of the line: then the next one goes on with it
    const next = clips[at[0] + 1] as ListedClip | undefined;
    return next && key(words).includes(` ${opening(next.words)} `) ? [] : [{ clip: clips[at[0]].clip, line: l.first, words }];
  });
  return found.sort((a, b) => a.words.length - b.words.length)[0];
}

/** Does an apply that refused name this one cut, and no other? It is printed with the line's label, and a
 *  long one with its middle left out. */
export const namesCut = (out: string, words: string): boolean => {
  const cuts = handCuts(out);
  return cuts.length === 1 && ` ${wordKeys(cuts[0].words).join(" ")} `.includes(` ${opening(words)} `);
};

/** The draft without the paragraph that starts on `line`. */
export function withoutLine(draft: string, line: number): string {
  const { start, end } = wholeLines(draft, lineAt(draft, line));
  return draft.slice(0, start) + draft.slice(end);
}

// ─── what may be deleted ─────────────────────────────────────────────────────

/** Why this project is not the walk's to edit or delete; undefined when it is. */
export function notOurs(p: { id: string; title: string; source: string }): string | undefined {
  if (p.id.toLowerCase() === p.source.toLowerCase()) return "it is the source project";
  if (!p.title.includes("sandbox")) return `its title, ${JSON.stringify(p.title)}, does not say "sandbox"`;
  return undefined;
}
