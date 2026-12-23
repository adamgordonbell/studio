/**
 * lib/episode/live-walk.ts — the parts of `descript live-walk` (scripts/live-walk.ts) that need no
 * project: which stages there are, what each command's output says, and what is taken out of the draft
 * and put back. Texts in, answers out; nothing here reads a file or starts a command.
 */
import { draftModel, parseAnchorTime, type DraftModelLine } from "../build/draft-model.js";
import { wordKeys } from "../word-key.js";
import { bareLines, labelledLines } from "./sources.js";

// ─── the stages ──────────────────────────────────────────────────────────────

interface StageRow {
  name: string;
  runs: string;
  asserts: string;
  /** the limit on all its commands together */
  minutes: number;
}

/** In order. Each has its commands in scripts/live-walk.ts, by name. */
export const STAGES = [
  { name: "create", runs: "create --from the source: the interview recordings", asserts: "a new project, not the source; its id and its sequence's name", minutes: 10 },
  { name: "add-media", runs: "add-media --from the source: the narration recording", asserts: "the narration is a sequence of the same project", minutes: 10 },
  { name: "data-toml", runs: "writes data.toml", asserts: "it loads, with one interview and the narration", minutes: 1 },
  { name: "spread", runs: "edit spread-crosstalk", asserts: "saved, or nothing to spread", minutes: 20 },
  { name: "dump", runs: "dump --sequence, each sequence", asserts: "the interview is all labelled lines, the narration all bare ones", minutes: 10 },
  { name: "fix-words", runs: "replace-sequence-transcript, then sync", asserts: "the corrected words are in narration.md, which is the sequence's text", minutes: 10 },
  { name: "label", runs: "label --no-imprint", asserts: "every track has its labels", minutes: 30 },
  { name: "build", runs: "build --draft", asserts: "saved, and the composition is in data.toml", minutes: 30 },
  { name: "in-step", runs: "pull --force, check, pull, apply (dry)", asserts: "check holds; the second pull and apply have nothing to do", minutes: 15 },
  { name: "cut-narration", runs: "apply --apply on a draft without its first and last narration paragraph; check", asserts: "saved, and check holds", minutes: 15 },
  { name: "add-narration", runs: "apply with the two paragraphs back, each given a {@t} if it fits several takes; check; pull", asserts: "they go in as new narration, check holds, pull has nothing to do", minutes: 20 },
  { name: "teardown", runs: "delete, after reading the project's title", asserts: "the title says sandbox; the project is deleted", minutes: 5 },
] as const satisfies readonly StageRow[];

export type StageName = (typeof STAGES)[number]["name"];
/** The stages of the walk itself: the teardown comes after any of them. */
export type WalkStage = Exclude<StageName, "teardown">;

/** The stages from one to another, both included. Throws on a name that is none, or an empty range. */
export function stagesBetween(from?: string, until?: string): WalkStage[] {
  const names = STAGES.map((s) => s.name).filter((n): n is WalkStage => n !== "teardown");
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

/** Does `descript check` hold? `labels`: it does, but for the tracks' labels, which say nothing of
 *  whether the files and the project agree. A link that was not checked does not hold. */
export function checkHolds({ code, out }: { code: number | null; out: string }): { holds: boolean; labels: boolean; broken: string[] } {
  const rows = [...out.matchAll(/^(ok {2}|FAIL|warn|skip) {2}(\S.*?) {2}/gm)].map(([, verdict, link]) => ({ verdict, link }));
  const broken = rows.filter((r) => r.verdict === "FAIL" || r.verdict === "skip").map((r) => r.link);
  if (code === 0) return { holds: true, labels: false, broken: [] };
  const labels = code === 1 && broken.length === 1 && broken[0] === "labels current";
  return { holds: labels, labels, broken };
}

/** The takes `descript apply` offers for each narration line that fits several: its line in the draft,
 *  and the times in seconds. `others`: lines it could not place for another reason. */
export function offeredTakes(stderr: string): { offers: { line: number; takes: number[] }[]; others: string[] } {
  const offers: { line: number; takes: number[] }[] = [], others: string[] = [];
  const list = stderr.split(/with no one take on the narration's tape:\n/)[1] ?? "";
  for (const [, line, why] of list.matchAll(/^\s*line (\d+): ".*"\n\s*(.+)$/gm)) {
    const times = /^fits more than one place \(([^)]*)\)/.exec(why)?.[1].match(/\d+(?::\d+)*\.\d+/g);
    if (times) offers.push({ line: Number(line), takes: times.map(parseAnchorTime) });
    else others.push(`line ${line}: ${why}`);
  }
  return { offers, others };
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
narration = true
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

const narrationLines = (draft: string): DraftModelLine[] => draftModel(draft).lines.filter((l) => bareLines(l) !== undefined && l.pieces.length > 0);

export function removeEnds(draft: string): Cut {
  const lines = narrationLines(draft);
  if (lines.length < 2) throw new Error(`the draft has ${lines.length} narration paragraph(s), and the walk takes out the first and the last`);
  const [a, b] = [lines[0], lines[lines.length - 1]].map((l) => {
    // whole lines, with a comment that opens or ends beside the paragraph
    const start = draft.lastIndexOf("\n", Math.min(l.range.start, ...l.comments.map((c) => c.start)) - 1) + 1;
    const rest = /^[^\n]*\n?(?:[ \t]*\n)*/.exec(draft.slice(Math.max(l.range.end, ...l.comments.map((c) => c.end))));
    const end = Math.max(l.range.end, ...l.comments.map((c) => c.end)) + (rest?.[0].length ?? 0);
    return { start, end, text: draft.slice(start, end) };
  });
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

/** The draft with a `{@t}` at the end of the paragraph that starts on `line` (from 1). */
export function pinTake(draft: string, line: number, seconds: number): string {
  const l = draftModel(draft).lines.find((x) => x.first === line);
  if (!l) throw new Error(`no paragraph starts on line ${line} of the draft`);
  if (l.anchor) throw new Error(`line ${line} of the draft has a {@t} already`);
  return `${draft.slice(0, l.range.end)} {@${seconds.toFixed(2)}}${draft.slice(l.range.end)}`;
}

// ─── what may be deleted ─────────────────────────────────────────────────────

/** Why this project is not the walk's to edit or delete; undefined when it is. */
export function notOurs(p: { id: string; title: string; source: string }): string | undefined {
  if (p.id.toLowerCase() === p.source.toLowerCase()) return "it is the source project";
  if (!p.title.includes("sandbox")) return `its title, ${JSON.stringify(p.title)}, does not say "sandbox"`;
  return undefined;
}
